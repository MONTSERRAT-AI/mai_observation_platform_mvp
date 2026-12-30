import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { GUARDS, STEPS, envRefusal } from '../../src/saas/coexTestCleanup.js';
import { coexTestCleanupSql, toPsql } from '../../src/scripts/coexTestCleanupSql.js';
import { parseArgs } from '../../src/scripts/saasCoexTestCleanup.js';

const read = (p: string) => readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8');

test('the committed SELECT check is exactly what the generator prints (regenerate: npx tsx src/scripts/coexTestCleanupSql.ts > scripts/saas/coex-test-cleanup-check.sql)', () => {
  assert.equal(read('scripts/saas/coex-test-cleanup-check.sql'), coexTestCleanupSql());
});

test('the SELECT check is read-only and names every step and every guard', () => {
  const sql = coexTestCleanupSql();
  assert.match(sql, /^BEGIN READ ONLY;$/m);
  assert.match(sql, /^ROLLBACK;\s*$/m);
  assert.doesNotMatch(sql.replace(/^--.*$/gm, ''), /\b(DELETE|UPDATE|INSERT|DROP|ALTER|TRUNCATE|COMMIT)\b/i);
  assert.doesNotMatch(sql, /\$\d/, 'every $n placeholder became a psql variable');
  for (const s of STEPS) assert.ok(sql.includes(`'${s.table}' AS table_name`), s.table);
  for (const g of GUARDS) assert.ok(sql.includes(`'${g.key}' AS guard`), g.key);
});

test('toPsql: $1 → tenant from the kept client, $2 → client, $3 → account, never $10-like collisions', () => {
  assert.equal(toPsql('a = $2::uuid AND b = $3::uuid'), `a = :'client'::uuid AND b = :'account'::uuid`);
  assert.match(toPsql('$1::uuid'), /FROM clients cl WHERE cl\.id = :'client'::uuid\)::uuid$/);
});

test('steps and fragments are fixed SQL: each table once, no deletes without a WHERE, no account-wide deletes', () => {
  const tables = STEPS.map((s) => s.table);
  assert.equal(new Set(tables).size, tables.length);
  assert.equal(tables.at(-1), 'inbox_channel_accounts', 'the connection goes last');
  for (const s of STEPS) assert.match(s.where, /\$[123]/, `${s.table} is scoped to the line`);
  assert.ok(!tables.includes('clients') && !tables.includes('tenant_members'), 'the client and its people stay');
});

test('envRefusal: only MAI_ENV=staging, never a Railway production environment', () => {
  assert.equal(envRefusal({ MAI_ENV: 'staging' } as NodeJS.ProcessEnv), null);
  assert.match(envRefusal({} as NodeJS.ProcessEnv) ?? '', /MAI_ENV/);
  assert.match(envRefusal({ MAI_ENV: 'production' } as NodeJS.ProcessEnv) ?? '', /MAI_ENV/);
  assert.match(envRefusal({ MAI_ENV: 'dev' } as NodeJS.ProcessEnv) ?? '', /MAI_ENV/);
  assert.match(envRefusal({ MAI_ENV: 'staging', RAILWAY_ENVIRONMENT_NAME: 'production' } as NodeJS.ProcessEnv) ?? '', /production/);
});

test('parseArgs: both ids required, dry-run unless --apply', () => {
  assert.equal(parseArgs([]), null);
  assert.equal(parseArgs(['--client', 'a']), null);
  assert.deepEqual(parseArgs(['--client', 'a', '--account', 'b']), { clientId: 'a', accountId: 'b', apply: false });
  assert.deepEqual(parseArgs(['--account', 'b', '--client', 'a', '--apply']), { clientId: 'a', accountId: 'b', apply: true });
});
