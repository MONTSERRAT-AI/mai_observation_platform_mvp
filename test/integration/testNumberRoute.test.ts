import { strict as assert } from 'node:assert';
import { after, before, test } from 'node:test';
import { query } from '../../src/db/client.js';
import { recordTestNumberRoute, TEST_ACCOUNT_ID, TEST_PHONE } from '../../src/saas/testNumberOverride.js';
import { cleanupTenant, closeDb, seedScenario, type Scenario } from './fixtures.js';

/**
 * saas-2.7 — scripts/saas/test-number-override.sh records the route in the database when it applies
 * or removes the override, so the entry watcher compares Meta with what MAI believes. The real
 * UPDATE, against the database: apply → 'phone_override' + date; remove → 'app' + NULL; only the
 * fixed connection with the fixed number changes.
 */

let s: Scenario;
let otherId: string;
const PHONE_OTHER = '1079400000000001';

before(async () => {
  s = await seedScenario({});
  await query(
    `INSERT INTO inbox_channel_accounts (id, tenant_id, client_id, kind, transport, label, state, origin, external_account_id, webhook_route)
     VALUES ($1, $2, $3, 'whatsapp', 'meta', 'Prueba', 'verification_pending', 'manual', $4, 'app')`,
    [TEST_ACCOUNT_ID, s.tenantId, s.clientId, TEST_PHONE]);
  otherId = (await query<{ id: string }>(
    `INSERT INTO inbox_channel_accounts (tenant_id, client_id, kind, transport, label, state, origin, external_account_id, webhook_route)
     VALUES ($1, $2, 'whatsapp', 'meta', 'Otra', 'verification_pending', 'manual', $3, 'app') RETURNING id`,
    [s.tenantId, s.clientId, PHONE_OTHER])).rows[0].id;
});

after(async () => {
  await cleanupTenant(s.tenantId);
  await closeDb();
});

const row = async (id: string) =>
  (await query<{ webhook_route: string; webhook_override_set_at: Date | null }>(`SELECT webhook_route, webhook_override_set_at FROM inbox_channel_accounts WHERE id = $1`, [id])).rows[0];

test('apply records phone_override with its date; remove records app and clears it; nothing else changes', async () => {
  const db = { query: (sql: string, params: unknown[]) => query(sql, params) };
  assert.equal(await recordTestNumberRoute(db, 'apply'), 1);
  let r = await row(TEST_ACCOUNT_ID);
  assert.equal(r.webhook_route, 'phone_override');
  assert.ok(r.webhook_override_set_at && Date.now() - r.webhook_override_set_at.getTime() < 60_000);
  assert.deepEqual(await row(otherId), { webhook_route: 'app', webhook_override_set_at: null }, 'another connection is untouched');

  assert.equal(await recordTestNumberRoute(db, 'remove'), 1);
  r = await row(TEST_ACCOUNT_ID);
  assert.deepEqual(r, { webhook_route: 'app', webhook_override_set_at: null });

  // The fixed id with another number (a different staging copy) matches nothing.
  await query(`UPDATE inbox_channel_accounts SET external_account_id = $2 WHERE id = $1`, [TEST_ACCOUNT_ID, '1079400000000002']);
  assert.equal(await recordTestNumberRoute(db, 'apply'), 0);
  assert.equal((await row(TEST_ACCOUNT_ID)).webhook_route, 'app');
});
