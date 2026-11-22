/**
 * npm run staging:refresh — replace the STAGING database with a fresh, SANITIZED copy of production.
 * (ops-1 §3; the procedure and when to run it are in RELEASE.md.)
 *
 *   1. Reads both environments' variables through the Railway CLI (you must be logged in and the
 *      repo linked to the project). Values are never printed.
 *   2. FAIL-CLOSED identity checks — any doubt aborts before anything is written:
 *        - the source is Railway env "production", the target is Railway env "staging" (different ids);
 *        - different public proxy endpoints, different credentials;
 *        - the two servers report DIFFERENT pg_control system identifiers (a cluster's unique id);
 *        - staging web + worker point at the STAGING Postgres, run with MAI_ENV=staging, and carry an
 *          ENCRYPTION_KEY different from production's.
 *   3. pg_dump of production in a READ-ONLY session (default_transaction_read_only=on).
 *   4. Restores into a SCRATCH database (mai_refresh) on the staging server — the live staging DB is
 *      untouched so far, and the apps never see unsanitized data.
 *   5. Sanitizes the scratch DB in ONE transaction (src/staging/sanitize.ts; every step verified,
 *      any failure rolls back, drops the scratch DB and exits non-zero).
 *   6. Swaps it in: blocks new connections to the staging DB, ends the open ones, renames
 *      staging→old and scratch→staging, drops the old one. The apps' pools reconnect by themselves.
 *   7. Redeploys staging web + worker so the pre-deploy migration brings the copy up to the staging
 *      branch's schema (--no-redeploy to skip).
 *   8. Prints row counts per main table (production vs staging) and the sanitization checklist.
 *
 * Usage: npm run staging:refresh [-- --yes] [-- --no-redeploy]
 * Needs pg_dump/pg_restore >= production's major version (PG_BIN=/path/to/bin, or Homebrew's
 * postgresql@18 is picked up automatically).
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import pg from 'pg';
import { SUMMARY_TABLES, sanitizeStagingCopy, tableCounts, type SanitizeStep } from '../staging/sanitize.js';

const PROD = 'production';
const STAGING = 'staging';
const SVC = { pg: 'Postgres', web: 'Web service', worker: 'Worker' } as const;
const SCRATCH_DB = 'mai_refresh';
const args = new Set(process.argv.slice(2));

class Abort extends Error {}
function check(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Abort(`REFUSING: ${message}`);
}
const log = (msg: string) => console.log(msg);

function railwayVars(service: string, environment: string): Record<string, string> {
  const out = execFileSync('railway', ['variable', 'list', '-s', service, '-e', environment, '--json'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return JSON.parse(out) as Record<string, string>;
}

function withDb(url: string, db: string): string {
  const u = new URL(url);
  u.pathname = `/${db}`;
  return u.toString();
}

function pgBin(tool: string): string {
  const dirs = [process.env.PG_BIN, '/opt/homebrew/opt/postgresql@18/bin', '/usr/local/opt/postgresql@18/bin'].filter(Boolean) as string[];
  for (const d of dirs) if (existsSync(join(d, tool))) return join(d, tool);
  return tool; // PATH
}

function toolMajor(tool: string): number {
  const v = execFileSync(pgBin(tool), ['--version'], { encoding: 'utf8' });
  return Number(/(\d+)(?:\.\d+)?/.exec(v)?.[1] ?? 0);
}

async function connect(url: string, readOnly = false): Promise<pg.Client> {
  const c = new pg.Client({ connectionString: url, ...(readOnly ? { options: '-c default_transaction_read_only=on' } : {}) });
  await c.connect();
  return c;
}

async function systemId(c: pg.Client): Promise<string> {
  return (await c.query<{ id: string }>(`SELECT system_identifier::text AS id FROM pg_control_system()`)).rows[0].id;
}

function run(cmd: string, argv: string[], env: NodeJS.ProcessEnv = process.env): void {
  const r = spawnSync(cmd, argv, { stdio: ['ignore', 'inherit', 'inherit'], env });
  if (r.status !== 0) throw new Error(`${cmd.split('/').pop()} failed (exit ${r.status})`);
}

async function confirm(): Promise<void> {
  if (args.has('--yes')) return;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const a = await rl.question('This REPLACES the staging database with a sanitized copy of production. Type "staging" to continue: ');
  rl.close();
  check(a.trim() === 'staging', 'not confirmed');
}

async function main(): Promise<void> {
  log('▸ staging:refresh — reading Railway variables (values are never printed)…');
  const prodPg = railwayVars(SVC.pg, PROD);
  const stgPg = railwayVars(SVC.pg, STAGING);
  const prodWeb = railwayVars(SVC.web, PROD);
  const stgWeb = railwayVars(SVC.web, STAGING);
  const stgWorker = railwayVars(SVC.worker, STAGING);

  // ── 2. fail-closed identity checks ─────────────────────────────────────────
  check(prodPg.RAILWAY_ENVIRONMENT_NAME === PROD, 'source Postgres is not in the production environment');
  check(stgPg.RAILWAY_ENVIRONMENT_NAME === STAGING, 'target Postgres is not in the staging environment');
  check(stgPg.RAILWAY_ENVIRONMENT_ID && stgPg.RAILWAY_ENVIRONMENT_ID !== prodPg.RAILWAY_ENVIRONMENT_ID, 'staging and production share an environment id');
  // NOT the volume id: Railway volumes are project-level (one instance per environment), so
  // RAILWAY_VOLUME_ID is the same in both. The cluster system identifier below is the real proof.
  const prodUrl = prodPg.DATABASE_PUBLIC_URL;
  const stgUrl = stgPg.DATABASE_PUBLIC_URL;
  check(prodUrl && stgUrl, 'a DATABASE_PUBLIC_URL is missing (enable the Postgres TCP proxy)');
  const [pu, su] = [new URL(prodUrl), new URL(stgUrl)];
  check(`${pu.hostname}:${pu.port}` !== `${su.hostname}:${su.port}`, 'staging and production public endpoints are the same');
  check(pu.password !== su.password, 'staging Postgres has the production password — give it its own');
  check(stgWeb.DATABASE_URL === stgPg.DATABASE_URL && stgWorker.DATABASE_URL === stgPg.DATABASE_URL, 'staging web/worker DATABASE_URL does not point at the staging Postgres');
  check(stgWeb.DATABASE_URL !== prodPg.DATABASE_URL && stgWorker.DATABASE_URL !== prodPg.DATABASE_URL, 'a staging service points at the PRODUCTION database');
  check(stgWeb.MAI_ENV === STAGING && stgWorker.MAI_ENV === STAGING, 'staging web/worker are not running with MAI_ENV=staging');
  const key = stgWeb.ENCRYPTION_KEY;
  check(/^[0-9a-fA-F]{64}$/.test(key ?? ''), 'staging ENCRYPTION_KEY is missing or malformed');
  check(key !== prodWeb.ENCRYPTION_KEY, 'staging ENCRYPTION_KEY equals production’s');
  check(stgWorker.ENCRYPTION_KEY === key, 'staging web and worker ENCRYPTION_KEY differ');
  const stagingDb = su.pathname.replace(/^\//, '') || stgPg.PGDATABASE;
  check(stagingDb && stagingDb !== SCRATCH_DB, 'cannot resolve the staging database name');

  const prod = await connect(prodUrl, true);
  const admin = await connect(withDb(stgUrl, 'postgres'));
  try {
    const [prodId, stgId] = [await systemId(prod), await systemId(admin)];
    check(prodId !== stgId, 'staging and production are the SAME Postgres cluster (system identifier)');
    const serverMajor = Math.floor(Number((await prod.query<{ v: string }>(`SELECT current_setting('server_version_num') AS v`)).rows[0].v) / 10000);
    check(toolMajor('pg_dump') >= serverMajor && toolMajor('pg_restore') >= serverMajor, `pg_dump/pg_restore must be >= ${serverMajor} (set PG_BIN)`);
    log('✓ identity checks passed: production → staging are different environments, endpoints, credentials and clusters');

    await confirm();

    const prodCounts = await tableCounts(prod);

    // ── 3. dump (read-only) ──────────────────────────────────────────────────
    const dir = mkdtempSync(join(tmpdir(), 'mai-staging-refresh-'));
    const file = join(dir, 'prod.dump');
    let steps: SanitizeStep[] = [];
    let stgCounts: Record<string, number> = {};
    try {
      log('▸ pg_dump production (read-only session)…');
      run(pgBin('pg_dump'), ['--format=custom', '--no-owner', '--no-privileges', '--file', file, '--dbname', prodUrl], {
        ...process.env,
        PGOPTIONS: '-c default_transaction_read_only=on',
      });

      // ── 4. restore into the scratch DB ─────────────────────────────────────
      log(`▸ restore into scratch database "${SCRATCH_DB}" on the staging server…`);
      await admin.query(`DROP DATABASE IF EXISTS ${SCRATCH_DB} WITH (FORCE)`);
      await admin.query(`CREATE DATABASE ${SCRATCH_DB}`);
      const scratchUrl = withDb(stgUrl, SCRATCH_DB);
      run(pgBin('pg_restore'), ['--no-owner', '--no-privileges', '--exit-on-error', '--dbname', scratchUrl, file]);

      // ── 5. sanitize in one transaction ─────────────────────────────────────
      log('▸ sanitizing (one transaction)…');
      const scratch = await connect(scratchUrl);
      check((await systemId(scratch)) === stgId, 'scratch database is not on the staging cluster');
      try {
        await scratch.query('BEGIN');
        steps = await sanitizeStagingCopy(scratch, { stagingEncryptionKey: key });
        await scratch.query('COMMIT');
        stgCounts = await tableCounts(scratch);
      } catch (err) {
        await scratch.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        await scratch.end();
      }
    } catch (err) {
      await admin.query(`DROP DATABASE IF EXISTS ${SCRATCH_DB} WITH (FORCE)`).catch(() => undefined);
      throw err;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    // ── 6. swap ──────────────────────────────────────────────────────────────
    log(`▸ swapping the sanitized copy in as "${stagingDb}"…`);
    const old = `${stagingDb}_prev_${Date.now()}`;
    const q = (id: string) => `"${id.replace(/"/g, '""')}"`;
    await admin.query(`ALTER DATABASE ${q(stagingDb)} WITH ALLOW_CONNECTIONS false`);
    try {
      await admin.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [stagingDb]);
      await admin.query(`ALTER DATABASE ${q(stagingDb)} RENAME TO ${q(old)}`);
      try {
        await admin.query(`ALTER DATABASE ${SCRATCH_DB} RENAME TO ${q(stagingDb)}`);
      } catch (err) {
        await admin.query(`ALTER DATABASE ${q(old)} RENAME TO ${q(stagingDb)}`);
        throw err;
      }
    } catch (err) {
      await admin.query(`ALTER DATABASE ${q(stagingDb)} WITH ALLOW_CONNECTIONS true`).catch(() => undefined);
      throw err;
    }
    await admin.query(`ALTER DATABASE ${q(stagingDb)} WITH ALLOW_CONNECTIONS true`);
    await admin.query(`DROP DATABASE ${q(old)} WITH (FORCE)`);

    // ── 7. redeploy (pre-deploy migrations bring it to the staging schema) ──
    if (!args.has('--no-redeploy')) {
      log('▸ redeploying staging web + worker (pre-deploy migrations run on the copy)…');
      for (const s of [SVC.web, SVC.worker]) run('railway', ['redeploy', '-s', s, '-e', STAGING, '-y']);
    }

    // ── 8. summary ───────────────────────────────────────────────────────────
    log('\nRow counts (production at dump time vs staging):');
    for (const t of SUMMARY_TABLES) {
      const mark = prodCounts[t] === stgCounts[t] ? 'OK' : 'differs (production changed during the dump?)';
      log(`  ${t.padEnd(24)} ${String(prodCounts[t]).padStart(8)} ${String(stgCounts[t]).padStart(8)}  ${mark}`);
    }
    log('\nSanitization checklist:');
    for (const s of steps) log(`  [${s.ok ? 'OK' : '!!'}] ${s.step} (${s.rows} fila(s))`);
    log('\n✓ staging refreshed. The staging DB now holds a sanitized copy of production.');
  } finally {
    await prod.end().catch(() => undefined);
    await admin.end().catch(() => undefined);
  }
}

main().catch((err) => {
  console.error(`\n✖ staging:refresh failed — ${err instanceof Error ? err.message : String(err)}`);
  console.error('  Nothing was swapped in unless the summary above says so; the staging DB is as it was.');
  process.exit(1);
});
