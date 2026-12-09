import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { query } from '../../src/db/client.js';
import { COLUMNS } from '../../src/saas/executionsBackup.js';
import { cleanupTenant, closeDb } from './fixtures.js';

/**
 * saas-2.9 — the executions backup, end to end through the real CLI (a subprocess, as the operator
 * runs it): dry run writes nothing; backup → local folder; verify; restore into a NEW table of the
 * same database (CI has one database) and the restored rows equal the source rows exactly —
 * microseconds, NULLs, unicode, newlines inside raw_data. The CLI's output never contains row data.
 */

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const MARKER = `CUSTOMER-SECRET-${randomUUID()}`; // inside raw_data; must never be printed
const KEY = randomBytes(32).toString('hex');
const TABLE = `executions_restored_${randomBytes(4).toString('hex')}`;
let tenantId: string;
let work: string;

function cli(args: string[], env: Record<string, string | undefined> = {}) {
  const r = spawnSync(process.execPath, ['--import', 'tsx', 'src/scripts/executionsBackup.ts', ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, DATABASE_URL: process.env.TEST_DATABASE_URL, EXECUTIONS_BACKUP_KEY: KEY, MAI_ENV: '', RAILWAY_ENVIRONMENT_NAME: '', ...env },
  });
  const out = `${r.stdout}\n${r.stderr}`;
  assert.ok(!out.includes(MARKER), 'the CLI printed row data');
  assert.ok(!out.includes(KEY), 'the CLI printed the key');
  return { status: r.status, out };
}

before(async () => {
  tenantId = randomUUID();
  work = mkdtempSync(join(tmpdir(), 'mai-exb-test-'));
  await query(`INSERT INTO tenants (id, name) VALUES ($1, 'backup test')`, [tenantId]);
  const conn = (
    await query<{ id: string }>(
      `INSERT INTO n8n_connections (tenant_id, name, n8n_base_url, n8n_api_key_encrypted) VALUES ($1, 'c', 'https://n8n.invalid', 'x') RETURNING id`,
      [tenantId],
    )
  ).rows[0].id;
  // 450 rows = three keyset batches; awkward content on purpose.
  await query(
    `INSERT INTO executions (tenant_id, n8n_connection_id, n8n_execution_id, n8n_workflow_id, workflow_name, status, mode, started_at, stopped_at, duration_ms, raw_data)
     SELECT $1, $2, 'ex-' || g, 'QgFYQ30VWaup56zH', CASE WHEN g % 7 = 0 THEN NULL ELSE 'Gallery – «bot»' END, 'success', NULL,
            timestamptz '2024-10-15 10:00:00.123456+00' + g * interval '1 minute 1.000001 second',
            CASE WHEN g % 5 = 0 THEN NULL ELSE timestamptz '2024-10-15 10:00:09.999999+00' + g * interval '1 minute' END,
            g * 3,
            CASE WHEN g % 11 = 0 THEN NULL ELSE jsonb_build_object(
              'resultData', jsonb_build_object('runData', jsonb_build_object('agendar_cita', jsonb_build_array(jsonb_build_object(
                'data', jsonb_build_object('text', 'línea 1' || E'\n' || 'ñandú 🙂 "comillas" \\ ' || $3 || ' #' || g),
                'n', g, 'f', 1.5, 'b', true, 'z', NULL))))) END
       FROM generate_series(1, 450) g`,
    [tenantId, conn, MARKER],
  );
});
after(async () => {
  await query(`DROP TABLE IF EXISTS "${TABLE}"`).catch(() => undefined);
  if (tenantId) await cleanupTenant(tenantId);
  rmSync(work, { recursive: true, force: true });
  await closeDb();
});

test('dry run: counts and destination only, writes nothing', () => {
  const r = cli(['backup', '--out', work]);
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /executions: \d+ rows/);
  assert.match(r.out, /key EXECUTIONS_BACKUP_KEY: ok \(fingerprint [0-9a-f]{8}\)/);
  assert.match(r.out, /DRY RUN/);
  assert.deepEqual(readdirSync(work), []);
});

test('backup → verify → restore: the restored table equals the source, row for row', async () => {
  const b = cli(['backup', '--out', work, '--execute']);
  assert.equal(b.status, 0, b.out);
  const [folderName] = readdirSync(work);
  const folder = join(work, folderName);
  assert.deepEqual(readdirSync(folder).sort(), ['executions.ndjson.gz.enc', 'manifest.json']);
  const manifest = JSON.parse(readFileSync(join(folder, 'manifest.json'), 'utf8'));
  const total = manifest.rows as number;
  assert.ok(total >= 450);
  assert.deepEqual(manifest.columns, COLUMNS);
  assert.ok(!readFileSync(join(folder, 'executions.ndjson.gz.enc')).includes(Buffer.from(MARKER)), 'stored encrypted');
  assert.ok(!JSON.stringify(manifest).includes(MARKER));

  const v = cli(['verify', '--from', folder]);
  assert.equal(v.status, 0, v.out);
  assert.match(v.out, /authentication ✓/);

  const dry = cli(['restore', '--from', folder, '--target-url', process.env.TEST_DATABASE_URL!, '--table', TABLE]);
  assert.equal(dry.status, 0, dry.out);
  assert.match(dry.out, /DRY RUN/);
  assert.equal((await query(`SELECT 1 FROM pg_class WHERE relname = $1`, [TABLE])).rowCount, 0, 'dry run created nothing');

  const r = cli(['restore', '--from', folder, '--target-url', process.env.TEST_DATABASE_URL!, '--table', TABLE, '--execute']);
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, new RegExp(`restored ${total} rows into ${TABLE}; re-read sha256 ${manifest.plaintext_sha256} = backup ✓`));

  // Independent of the CLI: every column of every row is identical (EXCEPT both ways = no difference).
  const cols = COLUMNS.join(', ');
  const diff = await query<{ n: string }>(
    `SELECT count(*)::text AS n FROM ((SELECT ${cols} FROM executions WHERE tenant_id = $1 EXCEPT ALL SELECT ${cols} FROM "${TABLE}" WHERE tenant_id = $1)
                                       UNION ALL (SELECT ${cols} FROM "${TABLE}" WHERE tenant_id = $1 EXCEPT ALL SELECT ${cols} FROM executions WHERE tenant_id = $1)) d`,
    [tenantId],
  );
  // (Scoped to this test's tenant: other suites may add rows to the shared table meanwhile.)
  assert.equal(Number((await query<{ n: string }>(`SELECT count(*)::text AS n FROM "${TABLE}" WHERE tenant_id = $1`, [tenantId])).rows[0].n), 450);
  assert.equal(diff.rows[0].n, '0');

  // Restoring again into the same table is refused (never overwrites), and `executions` is never a target.
  const again = cli(['restore', '--from', folder, '--target-url', process.env.TEST_DATABASE_URL!, '--table', TABLE, '--execute']);
  assert.notEqual(again.status, 0);
  assert.match(again.out, /already exists/);
  const live = cli(['restore', '--from', folder, '--target-url', process.env.TEST_DATABASE_URL!, '--table', 'executions', '--execute']);
  assert.notEqual(live.status, 0);
  assert.match(live.out, /never writes into `executions`/);
});

test('a wrong key or an altered copy is refused before anything is restored', () => {
  const [folderName] = readdirSync(work);
  const folder = join(work, folderName);
  const wrong = cli(['verify', '--from', folder], { EXECUTIONS_BACKUP_KEY: randomBytes(32).toString('hex') });
  assert.notEqual(wrong.status, 0);
  assert.match(wrong.out, /not the key this copy was made with/);

  const file = join(folder, 'executions.ndjson.gz.enc');
  const bytes = readFileSync(file);
  bytes[bytes.length - 100] ^= 0x01;
  writeFileSync(file, bytes);
  const altered = cli(['restore', '--from', folder, '--target-url', process.env.TEST_DATABASE_URL!, '--table', `${TABLE}_x`, '--execute']);
  assert.notEqual(altered.status, 0);
  assert.match(altered.out, /failed authentication|checksum/);
});

test('in staging the copy never goes to R2', () => {
  const r = cli(['backup', '--execute'], {
    MAI_ENV: 'staging',
    R2_ACCOUNT_ID: 'acct',
    R2_ACCESS_KEY_ID: 'k',
    R2_SECRET_ACCESS_KEY: 's',
    R2_BUCKET_NAME: 'b',
  });
  assert.notEqual(r.status, 0);
  assert.match(r.out, /blocked in this environment \(staging\): use --out/);
});
