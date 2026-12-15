import './utcProcess.js';
import { strict as assert } from 'node:assert';
import { after, test } from 'node:test';
import { query } from '../../src/db/client.js';
import { GALLERY_V1_PAYLOAD } from '../../src/agentProfile/galleryV1.js';
import { TEST_CLIENT_V2_PAYLOAD } from '../../src/agentProfile/testClientV1.js';
import { assemblePrompt } from '../../src/agentProfile/assemble.js';
import { loadBusinessSnapshot } from '../../src/agentProfile/businessData.js';
import { getPublishedProfile, listProfileVersions, publishDraft, saveDraft } from '../../src/agentProfile/versions.js';
import { applyEngineTestClient, EngineTestClientRefused, planEngineTestClient, SCRIPT_ACTOR } from '../../src/saas/engineTestClient.js';
import { cleanupTenant, closeDb } from './fixtures.js';
import { setupTools } from './toolsContractHarness.js';

/**
 * saas-3.4c — `npm run saas:engine-test-client` (src/saas/engineTestClient.ts): MAI's test client
 * gets its own fictional services, two test barbers and its published configuration, idempotently;
 * nothing else changes, and it refuses outside staging, for a client not in
 * MAI_ENGINE_TEST_CLIENT_IDS, with several sites, or over somebody else's configuration.
 */

const tenants: string[] = [];
after(async () => {
  for (const t of tenants) await cleanupTenant(t);
  await closeDb();
});

async function setup() {
  const c = await setupTools();
  tenants.push(c.s.tenantId);
  const env = { MAI_ENV: 'staging', MAI_ENGINE_TEST_CLIENT_IDS: c.s.clientId };
  return { c, env };
}

const counts = async (tenantId: string) => (await query<{ services: number; staff: number; links: number; site_services: number }>(
  `SELECT (SELECT count(*)::int FROM services WHERE tenant_id = $1) AS services,
          (SELECT count(*)::int FROM staff WHERE tenant_id = $1) AS staff,
          (SELECT count(*)::int FROM staff_services WHERE tenant_id = $1) AS links,
          (SELECT count(*)::int FROM site_services WHERE tenant_id = $1) AS site_services`, [tenantId])).rows[0];

test('plan → apply → a second apply changes nothing; existing staff and the other client are untouched', async () => {
  const { c, env } = await setup();
  const before = await counts(c.s.tenantId);
  const staffBefore = (await query(`SELECT id, name, working_hours, active FROM staff WHERE tenant_id = $1 ORDER BY id`, [c.s.tenantId])).rows;

  const plan = await planEngineTestClient(c.s.tenantId, c.s.clientId, env);
  assert.deepEqual(plan.servicesToCreate, ['Corte clásico', 'Arreglo de barba', 'Corte + barba']);
  assert.deepEqual(plan.staffToCreate, ['Tomás', 'Andrés']);
  assert.equal(plan.staffServiceLinksToCreate, 6);
  assert.equal(plan.publish, 'publish');
  assert.deepEqual(await counts(c.s.tenantId), before, 'the plan writes nothing');

  const r = await applyEngineTestClient(c.s.tenantId, c.s.clientId, env);
  assert.equal(r.versionNo, 1);
  assert.deepEqual(r.after, { ...r.after, servicesToCreate: [], servicesToOffer: [], staffToCreate: [], staffServiceLinksToCreate: 0, publish: 'unchanged' });
  const mid = await counts(c.s.tenantId);
  assert.deepEqual(mid, { services: before.services + 3, staff: before.staff + 2, links: before.links + 6, site_services: before.site_services + 3 });
  for (const s of staffBefore) {
    const now = (await query(`SELECT id, name, working_hours, active FROM staff WHERE id = $1`, [s.id])).rows[0];
    assert.deepEqual(now, s);
  }
  const svc = (await query<{ client_id: string; duration_min: number; price: string }>(`SELECT client_id, duration_min, price FROM services WHERE tenant_id = $1 AND name = 'Corte clásico'`, [c.s.tenantId])).rows;
  assert.deepEqual(svc.map((x) => [x.client_id, x.duration_min, Number(x.price)]), [[c.s.clientId, 45, 35000]]);

  const versions = await listProfileVersions(c.s.tenantId, c.s.clientId);
  const pub = versions.find((v) => v.status === 'published');
  assert.equal(pub?.published_by_name, SCRIPT_ACTOR.name);
  assert.deepEqual(pub?.payload, TEST_CLIENT_V2_PAYLOAD);
  assert.deepEqual([pub?.core_version, pub?.pack_version], ['core@2', 'barberia@2'], 'saas-3.6: the test client is on core@2');

  const again = await applyEngineTestClient(c.s.tenantId, c.s.clientId, env);
  assert.equal(again.versionNo, null);
  assert.deepEqual(await counts(c.s.tenantId), mid);
  assert.equal((await listProfileVersions(c.s.tenantId, c.s.clientId)).length, 1);
  assert.equal((await listProfileVersions(c.s.tenantId, c.s.otherClientId)).length, 0);

  // The engine reads it: its prompt, from the database, is the test client's.
  const profile = await getPublishedProfile(c.s.tenantId, c.s.clientId);
  const business = await loadBusinessSnapshot({ tenantId: c.s.tenantId, clientId: c.s.clientId, now: new Date() });
  assert.ok(profile && business);
  const out = assemblePrompt({ profile, business, turn: { context: { version: 1, mode: 'bot', conversation_id: 'c', through_message_id: 'm', history_is_authorization: false, messages: [], truncated: false }, currentText: 'hola', conversationId: 'c', messageId: 'm', now: new Date() } });
  assert.match(out.system, /Eres Mai,/);
  assert.doesNotMatch(out.system, /Gallery|Nick/);
});

test('refuses — and writes nothing — outside staging, for a client not listed, with two sites, or over another person\'s configuration', async () => {
  const { c, env } = await setup();
  const before = await counts(c.s.tenantId);
  const refused = (p: Promise<unknown>, re: RegExp) => assert.rejects(p, (e: unknown) => e instanceof EngineTestClientRefused && re.test(e.message));

  await refused(applyEngineTestClient(c.s.tenantId, c.s.clientId, { MAI_ENGINE_TEST_CLIENT_IDS: c.s.clientId }), /staging/);
  await refused(applyEngineTestClient(c.s.tenantId, c.s.clientId, { ...env, RAILWAY_ENVIRONMENT_NAME: 'production' }), /staging/);
  await refused(applyEngineTestClient(c.s.tenantId, c.s.clientId, { MAI_ENV: 'staging', MAI_ENGINE_TEST_CLIENT_IDS: c.s.otherClientId }), /MAI_ENGINE_TEST_CLIENT_IDS/);
  await refused(applyEngineTestClient(c.s.tenantId, c.s.defaultClientId, { MAI_ENV: 'staging', MAI_ENGINE_TEST_CLIENT_IDS: c.s.defaultClientId }), /por defecto/);
  assert.deepEqual(await counts(c.s.tenantId), before);

  // Somebody else published a configuration: never replaced.
  await saveDraft({ tenantId: c.s.tenantId, clientId: c.s.clientId, payload: GALLERY_V1_PAYLOAD, actor: { userId: null, name: 'someone' } });
  await publishDraft({ tenantId: c.s.tenantId, clientId: c.s.clientId, actor: { userId: null, name: 'someone' } });
  await refused(applyEngineTestClient(c.s.tenantId, c.s.clientId, env), /otra persona/);
  assert.deepEqual(await counts(c.s.tenantId), before);

  // Two active sites: core@1 cannot serve it.
  const { c: c2, env: env2 } = await setup();
  await query(`INSERT INTO sites (tenant_id, client_id, slug, name, timezone, opening_hours) VALUES ($1, $2, $3, 'Second', 'America/Bogota', '{}'::jsonb)`,
    [c2.s.tenantId, c2.s.clientId, `second-${c2.s.tenantId.slice(0, 8)}`]);
  await refused(applyEngineTestClient(c2.s.tenantId, c2.s.clientId, env2), /2 sedes activas/);
});
