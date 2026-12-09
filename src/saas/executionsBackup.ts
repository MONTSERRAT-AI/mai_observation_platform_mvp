import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual, type DecipherGCM } from 'node:crypto';
import { Transform, type TransformCallback } from 'node:stream';
import type { ClientBase } from 'pg';

/**
 * saas-2.9 — encrypted copy of the replay material (design saas-1 §14.1, §14.7).
 *
 * WHAT: every row of `executions` (raw_data holds the n8n run, tool calls included), read inside ONE
 * read-only REPEATABLE READ snapshot, as NDJSON. Each line is Postgres' own `to_jsonb(row)::text`
 * with the session in UTC, so timestamps keep their microseconds and raw_data its exact JSON; the
 * restore feeds the same text back through jsonb_populate_recordset (no JavaScript Date or
 * re-serialization in between).
 *
 * FORMAT v1 (one object):  MAGIC (8 bytes) | IV (12) | AES-256-GCM( gzip(NDJSON) ) | TAG (16)
 *   key   = EXECUTIONS_BACKUP_KEY, 64 hex chars (32 bytes), never stored next to the copy
 *   AAD   = MAGIC
 * The plaintext never touches disk: rows → gzip → cipher → sink, in one stream.
 *
 * CHECKSUMS (in manifest.json, which holds no customer data):
 *   plaintext_sha256  — over the NDJSON bytes. The restore re-reads the restored table with the same
 *                       projection and must reproduce it: that is the round-trip proof.
 *   ciphertext_sha256 — over the stored object. Checked before decrypting.
 *   GCM tag           — tamper check of the whole ciphertext.
 *
 * NOTHING HERE LOGS DATA: callers print counts, sizes, dates, hashes and object keys only.
 */

export const FORMAT = 'mai-executions-backup/v1';
export const MAGIC = Buffer.from('MAIEXB1\n', 'utf8');
export const IV_BYTES = 12;
export const TAG_BYTES = 16;
export const KEY_ENV = 'EXECUTIONS_BACKUP_KEY';
export const DEFAULT_RESTORE_TABLE = 'executions_restored';
export const BATCH_ROWS = 200;

/** The columns copied, in this order (all of them; pinned by test/integration/executionsBackup). */
export const COLUMNS = [
  'id',
  'tenant_id',
  'n8n_connection_id',
  'n8n_execution_id',
  'n8n_workflow_id',
  'workflow_name',
  'status',
  'mode',
  'started_at',
  'stopped_at',
  'duration_ms',
  'raw_data',
  'ingested_at',
] as const;

/** DDL for the restore target: same columns and types, NO foreign keys (standalone replay copy). */
export function restoreTableDdl(table: string): string {
  return `CREATE TABLE ${quoteIdent(table)} (
    id uuid PRIMARY KEY,
    tenant_id uuid NOT NULL,
    n8n_connection_id uuid NOT NULL,
    n8n_execution_id text NOT NULL,
    n8n_workflow_id text NOT NULL,
    workflow_name text,
    status text NOT NULL,
    mode text,
    started_at timestamptz NOT NULL,
    stopped_at timestamptz,
    duration_ms integer,
    raw_data jsonb,
    ingested_at timestamptz NOT NULL
  )`;
}

export function quoteIdent(name: string): string {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(name)) throw new Error(`invalid table name (use lowercase letters, digits, _)`);
  return `"${name}"`;
}

/** Parse the key from the environment. Errors never include the value. */
export function parseKey(raw: string | undefined): Buffer {
  const v = (raw ?? '').trim();
  if (!/^[0-9a-fA-F]{64}$/.test(v)) throw new Error(`${KEY_ENV} must be 64 hex characters (32 bytes)`);
  return Buffer.from(v, 'hex');
}

/** Lets the operator check the right key is loaded without revealing it (8 hex chars). */
export function keyFingerprint(key: Buffer): string {
  return createHash('sha256').update('mai-executions-backup:').update(key).digest('hex').slice(0, 8);
}

/** The projection both the backup and the restore check read: one NDJSON line per row, by id. */
export function linesSql(table: string): string {
  return `SELECT to_jsonb(x)::text AS line, x.id::text AS id
            FROM (SELECT ${COLUMNS.join(', ')} FROM ${quoteIdent(table)}) x
           WHERE ($1::uuid IS NULL OR x.id > $1::uuid)
           ORDER BY x.id
           LIMIT ${BATCH_ROWS}`;
}

/**
 * Yield the table as NDJSON lines (keyset batches; the caller holds the snapshot). The caller has
 * run `SET TIME ZONE 'UTC'` so every line is reproducible.
 */
export async function* readLines(c: ClientBase, table: string): AsyncGenerator<string> {
  let after: string | null = null;
  for (;;) {
    const r: { rows: { line: string; id: string }[] } = await c.query(linesSql(table), [after]);
    for (const row of r.rows) yield row.line + '\n';
    if (r.rows.length < BATCH_ROWS) return;
    after = r.rows[r.rows.length - 1].id;
  }
}

/** SHA-256 + byte/line count of whatever flows through (pass-through). */
export class HashCounter extends Transform {
  readonly hash = createHash('sha256');
  bytes = 0;
  lines = 0;
  _transform(chunk: Buffer, _enc: BufferEncoding, cb: TransformCallback): void {
    this.hash.update(chunk);
    this.bytes += chunk.length;
    for (const b of chunk) if (b === 0x0a) this.lines += 1;
    cb(null, chunk);
  }
  digestHex(): string {
    return this.hash.digest('hex');
  }
}

/** Encrypting transform: writes MAGIC|IV first, then ciphertext, then the 16-byte tag. */
export class EncryptStream extends Transform {
  private readonly cipher;
  private started = false;
  private readonly iv: Buffer;
  constructor(key: Buffer, iv: Buffer = randomBytes(IV_BYTES)) {
    super();
    this.iv = iv;
    this.cipher = createCipheriv('aes-256-gcm', key, iv);
    this.cipher.setAAD(MAGIC);
  }
  private header(): void {
    if (!this.started) {
      this.started = true;
      this.push(Buffer.concat([MAGIC, this.iv]));
    }
  }
  _transform(chunk: Buffer, _enc: BufferEncoding, cb: TransformCallback): void {
    this.header();
    cb(null, this.cipher.update(chunk));
  }
  _flush(cb: TransformCallback): void {
    this.header();
    const tail = this.cipher.final();
    if (tail.length) this.push(tail);
    this.push(this.cipher.getAuthTag());
    cb();
  }
}

/**
 * Decrypting transform. Holds back the last 16 bytes (the tag) and verifies it at the end: until the
 * stream finishes without error, NOTHING it emitted may be trusted (the restore therefore verifies a
 * full pass before inserting anything).
 */
export class DecryptStream extends Transform {
  private head = Buffer.alloc(0);
  private decipher: DecipherGCM | null = null;
  private tail = Buffer.alloc(0);
  constructor(private readonly key: Buffer) {
    super();
  }
  _transform(chunk: Buffer, _enc: BufferEncoding, cb: TransformCallback): void {
    try {
      let buf = chunk;
      if (!this.decipher) {
        this.head = Buffer.concat([this.head, buf]);
        if (this.head.length < MAGIC.length + IV_BYTES) return cb();
        if (!timingSafeEqual(this.head.subarray(0, MAGIC.length), MAGIC)) throw new Error('not a MAI executions backup (bad header)');
        const iv = this.head.subarray(MAGIC.length, MAGIC.length + IV_BYTES);
        this.decipher = createDecipheriv('aes-256-gcm', this.key, iv) as DecipherGCM;
        this.decipher.setAAD(MAGIC);
        buf = this.head.subarray(MAGIC.length + IV_BYTES);
      }
      const all = Buffer.concat([this.tail, buf]);
      const keep = Math.min(TAG_BYTES, all.length);
      this.tail = all.subarray(all.length - keep);
      const body = all.subarray(0, all.length - keep);
      cb(null, body.length ? this.decipher.update(body) : undefined);
    } catch (err) {
      cb(err as Error);
    }
  }
  _flush(cb: TransformCallback): void {
    try {
      if (!this.decipher || this.tail.length !== TAG_BYTES) throw new Error('backup is truncated');
      this.decipher.setAuthTag(this.tail);
      const rest = this.decipher.final(); // throws if the key is wrong or a byte changed
      cb(null, rest.length ? rest : undefined);
    } catch (err) {
      cb(err instanceof Error && /auth|unable to authenticate/i.test(err.message) ? new Error('backup failed authentication (wrong key or altered file)') : (err as Error));
    }
  }
}

export interface Manifest {
  format: typeof FORMAT;
  created_at: string;
  environment: string;
  table: 'executions';
  columns: readonly string[];
  rows: number;
  /** Day range of started_at (UTC dates only). */
  first_day: string | null;
  last_day: string | null;
  plaintext_sha256: string;
  plaintext_bytes: number;
  ciphertext_sha256: string;
  ciphertext_bytes: number;
  key_fingerprint: string;
  object: string;
}

/** A random, unguessable object folder: <prefix>/<UTC stamp>-<128-bit hex>/ */
export function objectFolder(prefix: string, now: Date, rand: Buffer = randomBytes(16)): string {
  const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  return `${prefix.replace(/\/+$/, '')}/${stamp}-${rand.toString('hex')}`;
}

export function environmentName(env: NodeJS.ProcessEnv = process.env): string {
  return (env.RAILWAY_ENVIRONMENT_NAME || env.MAI_ENV || 'local').trim().toLowerCase();
}

/**
 * node-pg speaks PLAINTEXT unless the URL asks for TLS, and Railway's public proxy accepts that. A
 * connection to anything but loopback or Railway's private network gets `sslmode=require` (encrypted;
 * the proxy's certificate is self-signed, so libpq semantics: no chain verification). An explicit
 * sslmode in the URL is kept.
 */
export function withTransportSecurity(url: string): string {
  const u = new URL(url);
  const host = u.hostname.toLowerCase();
  const privateHost = host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]' || host.endsWith('.railway.internal');
  if (privateHost || u.searchParams.has('sslmode')) return url;
  u.searchParams.set('sslmode', 'require');
  u.searchParams.set('uselibpqcompat', 'true');
  return u.toString();
}

/**
 * Split a byte stream into NDJSON lines. Decodes with ONE StringDecoder across chunks: a multi-byte
 * character (ñ, emoji) cut by a chunk boundary is joined, never replaced. (Found by the staging
 * round trip: per-chunk decoding changed the text, and the restore's checksum refused it.)
 */
export async function* ndjsonLines(source: AsyncIterable<Buffer>): AsyncGenerator<string> {
  const { StringDecoder } = await import('node:string_decoder');
  const decoder = new StringDecoder('utf8');
  let pending = '';
  for await (const chunk of source) {
    pending += decoder.write(chunk);
    let i: number;
    while ((i = pending.indexOf('\n')) >= 0) {
      yield pending.slice(0, i);
      pending = pending.slice(i + 1);
    }
  }
  pending += decoder.end();
  if (pending.length) throw new Error('backup ends in the middle of a row');
}
