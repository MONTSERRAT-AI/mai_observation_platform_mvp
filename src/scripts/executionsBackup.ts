import { createReadStream, createWriteStream } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip, createGzip } from 'node:zlib';
import { createHash } from 'node:crypto';
import pg from 'pg';
import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { checkEgress } from '../egress.js';
import {
  COLUMNS,
  DEFAULT_RESTORE_TABLE,
  DecryptStream,
  EncryptStream,
  FORMAT,
  HashCounter,
  KEY_ENV,
  type Manifest,
  environmentName,
  keyFingerprint,
  linesSql,
  ndjsonLines,
  objectFolder,
  parseKey,
  quoteIdent,
  readLines,
  restoreTableDdl,
  withTransportSecurity,
} from '../saas/executionsBackup.js';

/**
 * npm run executions:backup -- <command> [flags]       (saas-2.9 — design saas-1 §14.7)
 *
 *   backup                      DRY RUN: counts, size and destination; reads no row, writes nothing.
 *   backup --execute            Copies every `executions` row (one read-only snapshot), encrypts it in
 *                               the stream and stores <folder>/executions.ndjson.gz.enc + manifest.json
 *                               in R2 (default) or, with --out <dir>, in a local folder. The stored
 *                               object is downloaded again and its SHA-256 checked.
 *   verify  --from <folder>     Checks a copy end to end (checksum, key, authentication, row count).
 *   restore --from <folder> --target-url <postgres url> [--table executions_restored] [--execute]
 *                               DRY RUN = verify. With --execute: creates the table (must not exist),
 *                               inserts every row in ONE transaction, re-reads it and commits only if
 *                               it reproduces the backup's plaintext SHA-256 exactly. Never writes into
 *                               `executions` itself.
 *
 *   <folder> is an R2 folder ("private/executions-backup/production/2026…-<hex>") or a local one.
 *
 * VARIABLES: EXECUTIONS_BACKUP_KEY (64 hex, required to execute/verify/restore), DATABASE_URL (source),
 * R2_ACCOUNT_ID or R2_ENDPOINT, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET_NAME. Optional, for a
 * separate PRIVATE bucket: EXECUTIONS_BACKUP_BUCKET (+ EXECUTIONS_BACKUP_R2_ACCESS_KEY_ID /
 * EXECUTIONS_BACKUP_R2_SECRET_ACCESS_KEY if its keys are scoped to it). R2_BUCKET_NAME today is the
 * logo bucket, readable anonymously through its r2.dev URL: there the copy is protected by its
 * encryption and its unguessable 128-bit folder name, not by the bucket.
 *
 * PRINTS ONLY counts, sizes, dates, hashes, the key fingerprint and object names. Never a row, a
 * value of raw_data, a secret or a connection string.
 */

const DATA_FILE = 'executions.ndjson.gz.enc';
const MANIFEST_FILE = 'manifest.json';
const DEFAULT_PREFIX = `private/executions-backup/${environmentName()}`;

type Args = { cmd: string; flags: Map<string, string | true> };
function parseArgs(argv: string[]): Args {
  const [cmd = 'help', ...rest] = argv;
  const flags = new Map<string, string | true>();
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (!a.startsWith('--')) continue;
    const next = rest[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      flags.set(a.slice(2), next);
      i++;
    } else flags.set(a.slice(2), true);
  }
  return { cmd, flags };
}
const str = (a: Args, k: string): string | null => (typeof a.flags.get(k) === 'string' ? (a.flags.get(k) as string) : null);
const log = (msg: string) => process.stdout.write(msg + '\n');
const mb = (n: number) => `${(n / 1024 / 1024).toFixed(1)} MB`;

// ── storage ────────────────────────────────────────────────────────────────

interface Store {
  label: string;
  put(name: string, file: string, bytes: number): Promise<void>;
  putText(name: string, text: string): Promise<void>;
  get(name: string): Promise<Readable>;
  getText(name: string): Promise<string>;
}

function r2Config(env = process.env) {
  const endpoint = env.R2_ENDPOINT?.trim() || (env.R2_ACCOUNT_ID ? `https://${env.R2_ACCOUNT_ID.trim()}.r2.cloudflarestorage.com` : '');
  const bucket = env.EXECUTIONS_BACKUP_BUCKET?.trim() || env.R2_BUCKET_NAME?.trim() || '';
  // A separate (private) bucket may come with its own scoped keys.
  const accessKeyId = env.EXECUTIONS_BACKUP_R2_ACCESS_KEY_ID?.trim() || env.R2_ACCESS_KEY_ID?.trim() || '';
  const secretAccessKey = env.EXECUTIONS_BACKUP_R2_SECRET_ACCESS_KEY?.trim() || env.R2_SECRET_ACCESS_KEY?.trim() || '';
  const missing = [
    !endpoint && 'R2_ACCOUNT_ID (or R2_ENDPOINT)',
    !accessKeyId && 'R2_ACCESS_KEY_ID',
    !secretAccessKey && 'R2_SECRET_ACCESS_KEY',
    !bucket && 'R2_BUCKET_NAME (or EXECUTIONS_BACKUP_BUCKET)',
  ].filter(Boolean) as string[];
  return { endpoint, bucket, accessKeyId, secretAccessKey, missing };
}

function r2Store(folder: string): Store {
  const { endpoint, bucket, accessKeyId, secretAccessKey, missing } = r2Config();
  if (missing.length) throw new Error(`R2 is not configured: missing ${missing.join(', ')}`);
  // Staging kill switch (src/egress.ts): a staging copy never writes to R2 — use --out there.
  if (!checkEgress(endpoint, 'executions_backup', { method: 'PUT' })) throw new Error('R2 writes are blocked in this environment (staging): use --out <dir>');
  const s3 = new S3Client({
    region: 'auto',
    endpoint,
    forcePathStyle: true,
    credentials: { accessKeyId, secretAccessKey },
  });
  const key = (name: string) => `${folder}/${name}`;
  return {
    label: `r2://${bucket}/${folder}`,
    async put(name, file, bytes) {
      await s3.send(new PutObjectCommand({ Bucket: bucket, Key: key(name), Body: createReadStream(file), ContentLength: bytes, ContentType: 'application/octet-stream' }));
    },
    async putText(name, text) {
      await s3.send(new PutObjectCommand({ Bucket: bucket, Key: key(name), Body: text, ContentType: 'application/json' }));
    },
    async get(name) {
      const r = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key(name) }));
      return r.Body as Readable;
    },
    async getText(name) {
      const r = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key(name) }));
      return await r.Body!.transformToString('utf8');
    },
  };
}

function localStore(dir: string): Store {
  return {
    label: dir,
    async put(name, file) {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await pipeline(createReadStream(file), createWriteStream(join(dir, name), { mode: 0o600 }));
    },
    async putText(name, text) {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await writeFile(join(dir, name), text, { mode: 0o600 });
    },
    async get(name) {
      return createReadStream(join(dir, name));
    },
    async getText(name) {
      return readFile(join(dir, name), 'utf8');
    },
  };
}

/** A local folder if it exists on disk, otherwise an R2 folder. */
async function openFolder(from: string): Promise<Store> {
  const isLocal = await stat(from).then((s) => s.isDirectory()).catch(() => false);
  return isLocal ? localStore(from) : r2Store(from.replace(/^r2:\/\/[^/]+\//, ''));
}

async function sha256Of(stream: Readable): Promise<{ hex: string; bytes: number }> {
  const h = createHash('sha256');
  let bytes = 0;
  for await (const chunk of stream) {
    h.update(chunk as Buffer);
    bytes += (chunk as Buffer).length;
  }
  return { hex: h.digest('hex'), bytes };
}

// ── source ─────────────────────────────────────────────────────────────────

async function openSnapshot(url: string): Promise<pg.Client> {
  const c = new pg.Client({ connectionString: withTransportSecurity(url), application_name: 'mai-executions-backup' });
  await c.connect();
  await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  await c.query(`SET LOCAL TIME ZONE 'UTC'`);
  return c;
}

async function sourceStats(c: pg.Client) {
  const r = await c.query<{ rows: string; first_day: string | null; last_day: string | null; bytes: string }>(
    `SELECT count(*)::text AS rows, min(started_at)::date::text AS first_day, max(started_at)::date::text AS last_day,
            pg_total_relation_size('executions')::text AS bytes
       FROM executions`,
  );
  const x = r.rows[0];
  return { rows: Number(x.rows), firstDay: x.first_day, lastDay: x.last_day, tableBytes: Number(x.bytes) };
}

// ── commands ───────────────────────────────────────────────────────────────

async function backup(a: Args): Promise<void> {
  const execute = a.flags.has('execute');
  const out = str(a, 'out');
  const prefix = str(a, 'prefix') ?? DEFAULT_PREFIX;
  const sourceUrl = process.env.DATABASE_URL;
  if (!sourceUrl) throw new Error('DATABASE_URL is not set (the source database)');

  let key: Buffer | null = null;
  let keyProblem: string | null = null;
  try {
    key = parseKey(process.env[KEY_ENV]);
  } catch (e) {
    keyProblem = (e as Error).message;
  }

  const c = await openSnapshot(sourceUrl);
  try {
    const st = await sourceStats(c);
    const folder = objectFolder(prefix, new Date());
    log(`executions: ${st.rows} rows, ${st.firstDay ?? '—'} → ${st.lastDay ?? '—'}, table ${mb(st.tableBytes)} (environment: ${environmentName()})`);
    log(`key ${KEY_ENV}: ${key ? `ok (fingerprint ${keyFingerprint(key)})` : keyProblem}`);
    if (out) log(`destination: local folder ${join(out, folder.split('/').pop()!)}`);
    else {
      const cfg = r2Config();
      log(`destination: R2 ${cfg.missing.length ? `NOT CONFIGURED (missing ${cfg.missing.join(', ')})` : `bucket ${cfg.bucket}, folder ${folder}/`}`);
    }
    if (!execute) {
      log('DRY RUN — nothing read beyond the counts above, nothing written. Add --execute to copy.');
      return;
    }
    if (!key) throw new Error(keyProblem!);
    const store = out ? localStore(join(out, folder.split('/').pop()!)) : r2Store(folder);

    const work = await mkdtemp(join(tmpdir(), 'mai-exb-'));
    await chmod(work, 0o700);
    const encFile = join(work, DATA_FILE);
    try {
      const plain = new HashCounter();
      const cipher = new HashCounter();
      // rows → (hash plaintext) → gzip → AES-256-GCM → (hash ciphertext) → encrypted temp file
      await pipeline(Readable.from(readLines(c, 'executions')), plain, createGzip({ level: 6 }), new EncryptStream(key), cipher, createWriteStream(encFile, { mode: 0o600 }));
      if (plain.lines !== st.rows) throw new Error(`row count changed during the copy (${plain.lines} vs ${st.rows})`);
      const manifest: Manifest = {
        format: FORMAT,
        created_at: new Date().toISOString(),
        environment: environmentName(),
        table: 'executions',
        columns: COLUMNS,
        rows: plain.lines,
        first_day: st.firstDay,
        last_day: st.lastDay,
        plaintext_sha256: plain.digestHex(),
        plaintext_bytes: plain.bytes,
        ciphertext_sha256: cipher.digestHex(),
        ciphertext_bytes: cipher.bytes,
        key_fingerprint: keyFingerprint(key),
        object: `${folder}/${DATA_FILE}`,
      };
      await store.put(DATA_FILE, encFile, cipher.bytes);
      await store.putText(MANIFEST_FILE, JSON.stringify(manifest, null, 2) + '\n');
      // Read back what was stored and check it byte for byte.
      const stored = await sha256Of(await store.get(DATA_FILE));
      if (stored.hex !== manifest.ciphertext_sha256 || stored.bytes !== manifest.ciphertext_bytes) throw new Error('the stored copy does not match what was written');
      log(`stored: ${store.label}/`);
      log(`rows ${manifest.rows} · plaintext ${mb(manifest.plaintext_bytes)} sha256 ${manifest.plaintext_sha256}`);
      log(`encrypted ${mb(manifest.ciphertext_bytes)} sha256 ${manifest.ciphertext_sha256} (read back: identical)`);
      log(`restore: npm run executions:backup -- restore --from ${out ? join(out, folder.split('/').pop()!) : folder} --target-url "$SCRATCH_DATABASE_URL" --execute`);
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  } finally {
    await c.query('ROLLBACK').catch(() => undefined);
    await c.end();
  }
}

/** Decrypt + gunzip the stored copy; calls onLine for each NDJSON line; throws on any mismatch. */
async function readCopy(store: Store, manifest: Manifest, key: Buffer, onLine?: (line: string) => Promise<void>) {
  const cipher = new HashCounter();
  const plain = new HashCounter();
  const sink = async function (source: AsyncIterable<Buffer>) {
    if (!onLine) {
      for await (const _ of source) void _;
      return;
    }
    for await (const line of ndjsonLines(source)) await onLine(line);
  };
  await pipeline(await store.get(DATA_FILE), cipher, new DecryptStream(key), createGunzip(), plain, sink);
  if (cipher.digestHex() !== manifest.ciphertext_sha256) throw new Error('encrypted file checksum does not match the manifest');
  if (plain.digestHex() !== manifest.plaintext_sha256) throw new Error('content checksum does not match the manifest');
  if (plain.lines !== manifest.rows) throw new Error(`row count ${plain.lines} does not match the manifest (${manifest.rows})`);
}

async function loadManifest(store: Store, key: Buffer): Promise<Manifest> {
  const m = JSON.parse(await store.getText(MANIFEST_FILE)) as Manifest;
  if (m.format !== FORMAT) throw new Error(`unknown backup format: ${String(m.format)}`);
  if (m.key_fingerprint !== keyFingerprint(key)) throw new Error(`${KEY_ENV} is not the key this copy was made with (fingerprint ${keyFingerprint(key)}, copy ${m.key_fingerprint})`);
  return m;
}

async function verify(a: Args): Promise<Manifest> {
  const from = str(a, 'from');
  if (!from) throw new Error('--from <folder> is required');
  const key = parseKey(process.env[KEY_ENV]);
  const store = await openFolder(from);
  const m = await loadManifest(store, key);
  await readCopy(store, m, key);
  log(`verified ${store.label}: ${m.rows} rows (${m.first_day} → ${m.last_day}, from ${m.environment} at ${m.created_at})`);
  log(`encrypted sha256 ${m.ciphertext_sha256} ✓ · authentication ✓ · content sha256 ${m.plaintext_sha256} ✓`);
  return m;
}

async function restore(a: Args): Promise<void> {
  const m = await verify(a);
  const table = str(a, 'table') ?? DEFAULT_RESTORE_TABLE;
  if (table === 'executions') throw new Error('restore never writes into `executions`; choose another --table');
  quoteIdent(table);
  const targetUrl = str(a, 'target-url');
  if (!a.flags.has('execute')) {
    log(`DRY RUN — would restore ${m.rows} rows into table ${table}${targetUrl ? '' : ' (pass --target-url)'}. Add --execute.`);
    return;
  }
  if (!targetUrl) throw new Error('--target-url is required to restore');
  const key = parseKey(process.env[KEY_ENV]);
  const store = await openFolder(str(a, 'from')!);
  const t = new pg.Client({ connectionString: withTransportSecurity(targetUrl), application_name: 'mai-executions-restore' });
  await t.connect();
  try {
    await t.query('BEGIN');
    await t.query(`SET LOCAL TIME ZONE 'UTC'`);
    const exists = await t.query(`SELECT 1 FROM pg_class WHERE relname = $1 AND relkind IN ('r','p','v','m')`, [table]);
    if (exists.rowCount) throw new Error(`table ${table} already exists in the target — restore only into a new table`);
    await t.query(restoreTableDdl(table));
    let batch: string[] = [];
    let inserted = 0;
    const flush = async () => {
      if (!batch.length) return;
      // Postgres parses its own text back: microseconds and raw_data stay exact.
      const r = await t.query(`INSERT INTO ${quoteIdent(table)} SELECT * FROM jsonb_populate_recordset(NULL::${quoteIdent(table)}, $1::jsonb)`, [`[${batch.join(',')}]`]);
      inserted += r.rowCount ?? 0;
      batch = [];
    };
    await readCopy(store, m, key, async (line) => {
      batch.push(line);
      if (batch.length >= 200) await flush();
    });
    await flush();
    // The proof: the restored table, read with the backup's own projection, reproduces the backup.
    const check = new HashCounter();
    await pipeline(Readable.from(readLines(t, table)), check, async function (src: AsyncIterable<Buffer>) {
      for await (const _ of src) void _;
    });
    const sha = check.digestHex();
    if (inserted !== m.rows || check.lines !== m.rows || sha !== m.plaintext_sha256) {
      throw new Error(`restored table does not reproduce the backup (rows ${check.lines}/${m.rows}, sha256 ${sha === m.plaintext_sha256 ? 'equal' : 'DIFFERENT'})`);
    }
    await t.query('COMMIT');
    log(`restored ${inserted} rows into ${table}; re-read sha256 ${sha} = backup ✓`);
  } catch (err) {
    await t.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    await t.end();
  }
}

async function main(): Promise<void> {
  const a = parseArgs(process.argv.slice(2));
  if (a.cmd === 'backup') return backup(a);
  if (a.cmd === 'verify') return void (await verify(a));
  if (a.cmd === 'restore') return restore(a);
  log('usage: executions:backup -- backup [--execute] [--out <dir>] | verify --from <folder> | restore --from <folder> --target-url <url> [--table t] [--execute]');
}

main().catch((err: unknown) => {
  // Messages are ours (no data, no connection string); pg errors are reduced to their code.
  const e = err as { message?: string; code?: string };
  process.stderr.write(`executions:backup failed: ${e.code && !e.message?.startsWith('executions') ? `database error ${e.code}` : e.message ?? 'unknown error'}\n`);
  process.exit(1);
});
