import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { EXPECTED, NOV20_WIZARD_ROWS, REFERENCES } from '../../src/saas/metaWizardCleanup.js';

/** Guards for the one-off cleanup of the 2 accounts left by the archived «Canales» wizard. */
const read = (p: string) => readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8');
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;

test('the cleanup only deletes wizard rows and accounts — never executions, conversations or anything else', () => {
  const src = read('src/saas/metaWizardCleanup.ts');
  assert.doesNotMatch(src, /\bexecutions\b/i);
  const writes = [...src.matchAll(/\b(DELETE FROM|UPDATE|INSERT INTO|TRUNCATE|DROP)\s+(\w+)/g)].map((m) => `${m[1]} ${m[2]}`);
  assert.deepEqual(writes.sort(), ['DELETE FROM inbox_channel_accounts', 'DELETE FROM inbox_channel_onboarding']);
});

test('the CLI is a dry run unless --apply is given', () => {
  const cli = read('src/scripts/saasMetaWizardCleanup.ts');
  assert.match(cli, /const apply = process\.argv\.includes\('--apply'\);/);
});

test('the exact counts are 2 accounts / 2 wizard rows, one wizard row per account, one tenant', () => {
  assert.deepEqual(EXPECTED, { accounts: 2, onboarding: 2 });
  assert.equal(NOV20_WIZARD_ROWS.accounts.length, 2);
  assert.equal(NOV20_WIZARD_ROWS.onboarding.length, 2);
  assert.deepEqual(NOV20_WIZARD_ROWS.onboarding.map((o) => o.accountId).sort(), NOV20_WIZARD_ROWS.accounts.map((a) => a.id).sort());
});

test('the read-only before/after SQL names exactly the module targets and every reference table', () => {
  const sql = read('scripts/saas/meta-wizard-cleanup-check.sql');
  assert.match(sql, /^BEGIN READ ONLY;$/m);
  assert.match(sql, /^ROLLBACK;$/m);
  assert.doesNotMatch(sql, /\b(DELETE|UPDATE|INSERT|TRUNCATE|DROP)\b/);
  const ids = new Set(sql.match(UUID));
  assert.deepEqual([...ids].sort(), [...NOV20_WIZARD_ROWS.accounts.map((a) => a.id), ...NOV20_WIZARD_ROWS.onboarding.map((o) => o.id)].sort());
  const tables = new Set([...sql.matchAll(/FROM (\w+) WHERE (\w+) IN \(SELECT id FROM t\)/g)].map((m) => `${m[1]}.${m[2]}`));
  tables.delete('inbox_channel_accounts.id');
  assert.deepEqual([...tables].sort(), REFERENCES.map((r) => `${r.table}.${r.column}`).sort());
});
