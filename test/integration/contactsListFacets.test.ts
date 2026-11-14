import { strict as assert } from 'node:assert';
import { after, test } from 'node:test';
import { query } from '../../src/db/client.js';
import {
  listContacts,
  summarizeContacts,
} from '../../src/db/repositories/contacts.js';
import { cleanupTenant, closeDb, seedContact, seedScenario, seedWorkflow } from './fixtures.js';
import { getOrCreateConversation } from '../../src/db/repositories/handoff.js';
import { randomUUID } from 'node:crypto';

/**
 * The contacts-list facets + the summary strip, proven behaviorally against PostgreSQL.
 * (§5 retired the Owner + Tasks facets; the surviving facets are stage/origin/campaign/search,
 * and the summary counts by the derived customer_type.) The rule the phase committed to is:
 * server-side, tenant+client-scoped, bounded — never an N+1 and never a filter that can see
 * another client's rows; and the summary + the list always describe the SAME set.
 */

const tenants: string[] = [];
after(async () => {
  for (const t of tenants) await cleanupTenant(t);
  await closeDb();
});

test('summarizeContacts describes the same filtered set the list pages through', async () => {
  const s = await seedScenario({ enableCrm: true });
  tenants.push(s.tenantId);

  await seedContact(s.tenantId, s.clientId, { name: 'Ana New' }); // sin_visitas (default)
  const b = await seedContact(s.tenantId, s.clientId, { name: 'Beto Cliente' });
  const c = await seedContact(s.tenantId, s.clientId, { name: 'Caro Recurrente' });
  await seedContact(s.tenantId, s.otherClientId, { name: 'Foreign Person' });
  // §7: the summary counts by the DERIVED customer_type (set here directly for the assertion).
  await query(`UPDATE contacts SET customer_type = 'cliente' WHERE id = $1`, [b]);
  await query(`UPDATE contacts SET customer_type = 'recurrente' WHERE id = $1`, [c]);

  const summary = await summarizeContacts(s.tenantId, { clientId: s.clientId });
  assert.deepEqual(summary, {
    total: 3, // the other client's person is NOT counted
    sinVisitas: 1,
    cliente: 1,
    recurrente: 1,
    inactivo: 0,
  });

  // Applying a facet narrows the summary exactly like it narrows the list.
  const searched = await summarizeContacts(s.tenantId, { clientId: s.clientId, search: 'Caro' });
  const searchedList = await listContacts(s.tenantId, { clientId: s.clientId, search: 'Caro' });
  assert.equal(searched.total, searchedList.items.length);
  assert.equal(searched.total, 1);
  assert.equal(searched.recurrente, 1);
});

test('fail-closed: the facets never widen past the client (or leak to another tenant)', async () => {
  const s = await seedScenario({ enableCrm: true });
  const other = await seedScenario({ enableCrm: true });
  tenants.push(s.tenantId, other.tenantId);

  await seedContact(s.tenantId, s.clientId, { name: 'Inside' });
  await seedContact(s.tenantId, s.otherClientId, { name: 'Sibling Client' });
  await seedContact(other.tenantId, other.clientId, { name: 'Other Tenant' });

  // Every facet combination stays inside tenant + client. (§5 retired the owner + tasks facets.)
  for (const opts of [
    { clientId: s.clientId },
    { clientId: s.clientId, stage: 'new' as const },
    { clientId: s.clientId, search: 'Inside' },
  ]) {
    const { items } = await listContacts(s.tenantId, opts);
    assert.ok(
      items.every((c) => c.client_id === s.clientId && c.tenant_id === s.tenantId),
      `facet ${JSON.stringify(opts)} stayed inside the client`,
    );
  }
});

test('§4: the list hides test data by default (contact named "TEST" / test-ad origin); includeTest shows it', async () => {
  const s = await seedScenario({ enableCrm: true, enableCampaigns: true });
  tenants.push(s.tenantId);
  const normal = await seedContact(s.tenantId, s.clientId, { name: 'Normal' });
  const namedTest = await seedContact(s.tenantId, s.clientId, { name: 'test' }); // case-insensitive signal
  const adContact = await seedContact(s.tenantId, s.clientId, { name: 'Real Name', channelUserId: 'wa:adtest' });

  // Give adContact a TEST-ad origin (external_id "TEST-…" → ads.is_test generated true).
  const wfRef = `wf-${randomUUID().slice(0, 8)}`;
  await seedWorkflow(s.tenantId, s.clientId, wfRef);
  const convRow = await getOrCreateConversation(s.tenantId, wfRef, `co-${randomUUID()}`);
  await query(`UPDATE conversations SET contact_id = $2 WHERE id = $1`, [convRow.id, adContact]);
  const conv = convRow.id;
  const msg = (await query<{ id: string }>(
    `INSERT INTO handoff_messages (tenant_id, conversation_id, sender, status, text, content_type, occurred_at, created_at)
       VALUES ($1,$2,'user','received','m','text', now(), now()) RETURNING id`,
    [s.tenantId, conv],
  )).rows[0].id;
  const ad = (await query<{ id: string }>(
    `INSERT INTO ads (tenant_id, client_id, platform, source_type, external_id) VALUES ($1,$2,'meta','ad',$3) RETURNING id`,
    [s.tenantId, s.clientId, `TEST-sect4-${Date.now()}`],
  )).rows[0].id;
  const touch = (await query<{ id: string }>(
    `INSERT INTO attribution_touches (tenant_id, client_id, contact_id, conversation_id, message_id, ad_id, occurred_at)
       VALUES ($1,$2,$3,$4,$5,$6, now()) RETURNING id`,
    [s.tenantId, s.clientId, adContact, conv, msg, ad],
  )).rows[0].id;
  await query(`UPDATE contacts SET origin_kind='meta_ad', first_touch_id=$1 WHERE id=$2`, [touch, adContact]);

  const def = await listContacts(s.tenantId, { clientId: s.clientId });
  assert.deepEqual(def.items.map((c) => c.id).sort(), [normal].sort(), 'only the non-test contact by default');

  const all = await listContacts(s.tenantId, { clientId: s.clientId, includeTest: true });
  assert.deepEqual(all.items.map((c) => c.id).sort(), [normal, namedTest, adContact].sort(), 'includeTest shows the test rows');
});
