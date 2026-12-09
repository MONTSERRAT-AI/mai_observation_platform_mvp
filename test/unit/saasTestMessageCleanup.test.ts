import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { DEC7_TEST_MESSAGE, EXPECTED } from '../../src/saas/testMessageCleanup.js';

/** saas-2.5 — guards for the one-off cleanup of the 2026-12-07 test message. */
const read = (p: string) => readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8');

test('the cleanup never touches n8n executions, contacts or other tables', () => {
  const src = read('src/saas/testMessageCleanup.ts');
  assert.doesNotMatch(src, /executions/i);
  const writes = [...src.matchAll(/\b(DELETE FROM|UPDATE|INSERT INTO)\s+(\w+)/g)].map((m) => `${m[1]} ${m[2]}`);
  assert.deepEqual(writes.sort(), ['DELETE FROM contact_identities', 'DELETE FROM handoff_messages', 'UPDATE conversations']);
});

test('the CLI is a dry run unless --apply is given', () => {
  const cli = read('src/scripts/saasTestMessageCleanup.ts');
  assert.match(cli, /const apply = process\.argv\.includes\('--apply'\);/);
});

test('the exact counts are 2 / 1 / 1', () => {
  assert.deepEqual(EXPECTED, { messages: 2, identities: 1, conversations: 1 });
  assert.equal(DEC7_TEST_MESSAGE.messageIds.length, 2);
});

test('the read-only before/after SQL names exactly the module targets', () => {
  const sql = read('scripts/saas/test-message-cleanup-check.sql');
  assert.match(sql, /^BEGIN READ ONLY;$/m);
  assert.match(sql, /^ROLLBACK;$/m);
  assert.doesNotMatch(sql, /\b(DELETE|UPDATE|INSERT)\b/);
  const ids = new Set(sql.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g));
  assert.deepEqual([...ids].sort(), [DEC7_TEST_MESSAGE.tenantId, DEC7_TEST_MESSAGE.conversationId, DEC7_TEST_MESSAGE.identityId, ...DEC7_TEST_MESSAGE.messageIds].sort());
});
