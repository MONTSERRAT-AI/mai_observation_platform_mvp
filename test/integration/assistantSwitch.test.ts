import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { resolve as resolvePath } from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, before, beforeEach, mock, test } from 'node:test';
import { query } from '../../src/db/client.js';
import { changeAssistantMode, buildAssistantSwitchView } from '../../src/assistant/switch.js';
import { engineClientIds, liveEngineAvailable, getAssistantMode } from '../../src/assistant/mode.js';
import { cleanupTenant, closeDb, seedMember, seedScenario, type Scenario } from './fixtures.js';

/**
 * saas-2.6 — the per-client switch (n8n / shadow / mai): every guard rail on the SERVER, the audit,
 * rollback, tenant isolation, and who can see it (MAI staff only), through the service and the real
 * route handlers.
 */

let CURRENT: { id: string; email: string } | null = null;
mock.module('../../web/lib/session.ts', {
  namedExports: { getServerSession: async () => (CURRENT ? { user: { id: CURRENT.id, email: CURRENT.email }, session: {} } : null) },
});
const reqFromWeb = createRequire(pathToFileURL(resolvePath(process.cwd(), 'web/lib/access.ts')));
const urlOf = (spec: string) => pathToFileURL(reqFromWeb.resolve(spec)).href;
mock.module(urlOf('next/navigation'), { namedExports: { redirect: () => { throw new Error('redirect'); }, notFound: () => { throw new Error('notFound'); } } });
mock.module(urlOf('next/headers'), { namedExports: { headers: async () => new Headers(), cookies: async () => ({ get: () => undefined, getAll: () => [] }) } });
mock.module(urlOf('next/cache'), { namedExports: { revalidatePath: () => {}, revalidateTag: () => {} } });
const asUser = (id: string | null) => { CURRENT = id ? { id, email: `${id.slice(0, 8)}@test.local` } : null; };

const R = {
  mode: await import('../../web/app/api/whatsapp-connection/[clientId]/assistant-mode/route.ts'),
  view: await import('../../web/app/api/whatsapp-connection/[clientId]/route.ts'),
};
type Handler = (req: Request, ctx: { params: Promise<Record<string, string>> }) => Promise<Response>;
async function call(h: unknown, method: string, clientId: string, body?: unknown, opts: { crossSite?: boolean } = {}) {
  const headers: Record<string, string> = { 'sec-fetch-site': opts.crossSite ? 'cross-site' : 'same-origin' };
  if (opts.crossSite) headers.origin = 'https://evil.example';
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await (h as Handler)(new Request('http://127.0.0.1:3000/api/whatsapp-connection/x/assistant-mode', { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), { params: Promise.resolve({ clientId }) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

const ENV_KEYS = ['MAI_ENV', 'RAILWAY_ENVIRONMENT_NAME', 'MAI_ENGINE_TEST_CLIENT_IDS', 'MAI_ENGINE_SHADOW_CLIENT_IDS', 'MAI_ENGINE_LIVE_CLIENT_IDS', 'META_APP_ID', 'META_APP_SECRET', 'META_WEBHOOK_VERIFY_TOKEN', 'META_GRAPH_VERSION'] as const;
const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
const META_ENV = { META_APP_ID: '1308753707747423', META_APP_SECRET: 'fake-secret', META_WEBHOOK_VERIFY_TOKEN: 'fake-verify', META_GRAPH_VERSION: 'v25.0' };
function production() { process.env.MAI_ENV = 'production'; process.env.RAILWAY_ENVIRONMENT_NAME = 'production'; }
function staging(testClients: string[] = []) {
  process.env.MAI_ENV = 'staging'; process.env.RAILWAY_ENVIRONMENT_NAME = 'staging';
  process.env.MAI_ENGINE_TEST_CLIENT_IDS = testClients.join(',');
}

let s: Scenario;
let other: Scenario;
const who: Record<string, string> = {};

before(async () => {
  Object.assign(process.env, META_ENV); // so the Dueño CAN open the connection page — and still not the switch
  s = await seedScenario({});
  other = await seedScenario({});
  who.agency = await seedMember(s.tenantId, { role: 'owner' });
  who.otherTenantAgency = await seedMember(other.tenantId, { role: 'owner' });
  who.owner = await seedMember(s.tenantId, { role: 'member', clientId: s.clientId, clientRole: 'owner' });
  who.ownerB = await seedMember(s.tenantId, { role: 'member', clientId: s.otherClientId, clientRole: 'owner' });
  who.setter = await seedMember(s.tenantId, { role: 'member', clientId: s.clientId, clientRole: 'setter' });
});
beforeEach(async () => {
  production();
  delete process.env.MAI_ENGINE_TEST_CLIENT_IDS;
  delete process.env.MAI_ENGINE_SHADOW_CLIENT_IDS;
  delete process.env.MAI_ENGINE_LIVE_CLIENT_IDS;
  for (const t of [s.tenantId, other.tenantId]) {
    await query(`DELETE FROM client_assistant_settings WHERE tenant_id=$1`, [t]);
    await query(`DELETE FROM inbox_channel_accounts WHERE tenant_id=$1`, [t]);
  }
});
after(async () => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  await cleanupTenant(s.tenantId);
  await cleanupTenant(other.tenantId);
  await closeDb();
});

async function connection(clientId: string, state: 'ready' | 'checked' | 'attention', tenantId = s.tenantId) {
  await query(
    `INSERT INTO inbox_channel_accounts (tenant_id, client_id, kind, transport, label, state, external_account_id, origin, send_verified_at)
     VALUES ($1,$2,'whatsapp','meta','Prueba',$3,$4,'manual',$5)`,
    [tenantId, clientId, state === 'attention' ? 'attention' : 'verification_pending', `${Math.floor(1e11 + Math.random() * 8e11)}`,
      state === 'ready' ? new Date() : null]);
}
const change = (to: unknown, reason: unknown = 'motivo de prueba', clientId = s.clientId, tenantId = s.tenantId, actor = who.agency) =>
  changeAssistantMode({ tenantId, clientId, actorUserId: actor, to, reason });
const audit = async (clientId = s.clientId) =>
  (await query<{ from_mode: string; to_mode: string; outcome: string; refusal_code: string | null; reason: string | null; checks: Array<{ key: string; ok: boolean }>; actor_user_id: string | null; actor_name: string | null; environment: string }>(
    `SELECT * FROM client_assistant_settings_audit WHERE client_id=$1 ORDER BY created_at DESC, id DESC`, [clientId])).rows;
const auditCount = async () => (await query<{ n: number }>(`SELECT count(*)::int n FROM client_assistant_settings_audit WHERE tenant_id = ANY($1)`, [[s.tenantId, other.tenantId]])).rows[0].n;

// ── default ─────────────────────────────────────────────────────────────────────────────────────

test('every client starts on n8n with no row and no history', async () => {
  assert.equal(await getAssistantMode(s.tenantId, s.clientId), 'n8n');
  assert.equal((await query(`SELECT 1 FROM client_assistant_settings WHERE client_id=$1`, [s.clientId])).rowCount, 0);
  const v = await buildAssistantSwitchView(s.tenantId, s.clientId, 'Barbería');
  assert.equal(v.mode, 'n8n');
  assert.equal(v.changedAt, null);
  assert.equal(v.environment, 'production');
  assert.deepEqual(v.options.map((o) => [o.mode, o.allowed]), [['n8n', true], ['shadow', false], ['mai', false]]);
});

// ── guard rails ─────────────────────────────────────────────────────────────────────────────────

test('shadow (saas-S) needs the client on the shadow list — not a connection: refused when not listed (audited), applied when listed', async () => {
  staging([]);
  const before = (await audit()).length;
  const refused = await change('shadow');
  assert.ok(!refused.ok && refused.code === 'refused');
  assert.equal(refused.refusal, 'engine_shadow');
  assert.match(refused.error, /MAI_ENGINE_SHADOW_CLIENT_IDS/);
  assert.equal(await getAssistantMode(s.tenantId, s.clientId), 'n8n');
  process.env.MAI_ENGINE_SHADOW_CLIENT_IDS = s.clientId;
  const applied = await change('shadow'); // no WhatsApp connection: shadow never sends
  assert.ok(applied.ok && applied.changed, JSON.stringify(applied));
  assert.equal(await getAssistantMode(s.tenantId, s.clientId), 'shadow');
  const rows = await audit();
  assert.equal(rows.length, before + 2);
  assert.deepEqual(rows.slice(0, 2).map((r) => [r.from_mode, r.to_mode, r.outcome, r.refusal_code]), [['n8n', 'shadow', 'applied', null], ['n8n', 'shadow', 'refused', 'engine_shadow']]);
  assert.deepEqual(rows[0].checks.map((c) => [c.key, c.ok]), [['engine_shadow', true]]);
  assert.ok((await change('n8n', null)).ok);
  delete process.env.MAI_ENGINE_SHADOW_CLIENT_IDS;
});

test('an inconsistent environment refuses mai even with a ready connection and a test client', async () => {
  production();
  process.env.MAI_ENV = 'stagin';
  process.env.MAI_ENGINE_TEST_CLIENT_IDS = s.clientId;
  await connection(s.clientId, 'ready');
  const r = await change('mai');
  assert.ok(!r.ok && r.code === 'refused');
  assert.equal(r.refusal, 'engine');
  assert.match(r.error, /producción/);
  assert.equal(await getAssistantMode(s.tenantId, s.clientId), 'n8n');
  const [row] = await audit();
  assert.deepEqual([row.outcome, row.refusal_code, row.environment], ['refused', 'engine', 'production']);
  assert.deepEqual(row.checks.map((c) => [c.key, c.ok]), [['connection_ready', true], ['engine', false]]);
  // A misconfigured server (MAI_ENV missing or misspelled) counts as production too.
  for (const env of [{}, { MAI_ENV: 'stagin' }, { MAI_ENV: 'staging', RAILWAY_ENVIRONMENT_NAME: 'production' }]) {
    const res = await changeAssistantMode({ tenantId: s.tenantId, clientId: s.clientId, actorUserId: who.agency, to: 'mai', reason: 'x' }, { ...env, MAI_ENGINE_TEST_CLIENT_IDS: s.clientId });
    assert.ok(!res.ok && res.code === 'refused' && res.refusal === 'engine', JSON.stringify(env));
  }
});

test('production without a list: independent, audited switches for every ready business, including a new one', async () => {
  const ids = async () => (await engineClientIds()).filter(id => [s.clientId, s.otherClientId].includes(id)).sort();
  const noConnection = await change('mai');
  assert.ok(!noConnection.ok && noConnection.code === 'refused' && noConnection.refusal === 'connection_ready');
  await connection(s.clientId, 'ready');
  assert.deepEqual(await ids(), [], 'readiness does not activate anyone');
  const view = await buildAssistantSwitchView(s.tenantId, s.clientId, 'Prueba');
  assert.equal(view.options.find(o => o.mode === 'mai')?.allowed, true);
  const ok = await change('mai');
  assert.ok(ok.ok && ok.changed);
  assert.deepEqual(await ids(), [s.clientId]);
  assert.equal(await getAssistantMode(s.tenantId, s.otherClientId), 'n8n');
  const [row] = await audit();
  assert.deepEqual([row.to_mode, row.outcome, row.environment], ['mai', 'applied', 'production']);
  assert.deepEqual(row.checks.map((c) => [c.key, c.ok]), [['connection_ready', true], ['engine', true]]);
  process.env.MAI_ENGINE_LIVE_CLIENT_IDS = s.clientId;
  await connection(s.otherClientId, 'checked');
  const checked = await change('mai', 'prueba', s.otherClientId);
  assert.ok(!checked.ok && checked.code === 'refused' && checked.refusal === 'connection_ready');
  await query('UPDATE inbox_channel_accounts SET send_verified_at=now() WHERE client_id=$1', [s.otherClientId]);
  assert.ok((await change('mai', 'prueba', s.otherClientId)).ok);
  assert.deepEqual(await ids(), [s.clientId, s.otherClientId].sort());
  assert.equal(await liveEngineAvailable(other.tenantId, s.clientId), false);
  assert.deepEqual(await engineClientIds({ MAI_ENV: 'staging', RAILWAY_ENVIRONMENT_NAME: 'staging' }), []);
  assert.ok((await change('n8n', null)).ok);
  assert.deepEqual(await ids(), [s.otherClientId]);
  await query("UPDATE inbox_channel_accounts SET state='attention' WHERE client_id=$1", [s.otherClientId]);
  assert.equal(await liveEngineAvailable(s.tenantId, s.otherClientId), false);
  assert.deepEqual(await ids(), []);
  assert.ok((await change('n8n', null, s.otherClientId)).ok);
});

test('staging: mai needs the test client AND a connection «lista para enviar» or «conectada»', async () => {
  staging([s.clientId]);
  const none = await change('mai');
  assert.ok(!none.ok && none.code === 'refused' && none.refusal === 'connection_ready');
  await connection(s.clientId, 'checked'); // checks passed, test send not confirmed
  const checked = await change('mai');
  assert.ok(!checked.ok && checked.code === 'refused' && checked.refusal === 'connection_ready');
  // Another client with a ready connection, not listed as MAI's test client.
  await connection(s.otherClientId, 'ready');
  const notTest = await change('mai', 'x', s.otherClientId);
  assert.ok(!notTest.ok && notTest.code === 'refused' && notTest.refusal === 'engine');
  assert.match(notTest.error, /cliente de prueba/);
  // The test client with a ready connection: applied.
  await connection(s.clientId, 'ready');
  const ok = await change('mai', 'probar el puente');
  assert.ok(ok.ok && ok.changed);
  assert.equal(await getAssistantMode(s.tenantId, s.clientId), 'mai');
  const [row] = await audit();
  assert.deepEqual([row.from_mode, row.to_mode, row.outcome, row.refusal_code, row.reason, row.actor_user_id, row.environment],
    ['n8n', 'mai', 'applied', null, 'probar el puente', who.agency, 'staging']);
  assert.ok(row.actor_name);
  const settings = (await query<{ updated_by: string }>(`SELECT updated_by FROM client_assistant_settings WHERE client_id=$1`, [s.clientId])).rows[0];
  assert.equal(settings.updated_by, who.agency);
});

test('back to n8n is always allowed: no reason needed, even with the connection broken and the engine gone', async () => {
  staging([s.clientId]);
  await connection(s.clientId, 'ready');
  assert.ok((await change('mai')).ok);
  await query(`UPDATE inbox_channel_accounts SET state='attention', send_verified_at=NULL WHERE client_id=$1`, [s.clientId]);
  production();
  process.env.MAI_ENV = 'stagin'; // even a broken configuration must allow rollback
  const back = await change('n8n', null);
  assert.ok(back.ok && back.changed);
  assert.deepEqual(back.checks, []);
  assert.equal(await getAssistantMode(s.tenantId, s.clientId), 'n8n');
  const [row] = await audit();
  assert.deepEqual([row.from_mode, row.to_mode, row.outcome, row.reason, row.environment], ['mai', 'n8n', 'applied', null, 'production']);
});

test('input that is not a change attempt is rejected without an audit row; the same mode writes nothing', async () => {
  const before = await auditCount();
  assert.deepEqual(await change('bot'), { ok: false, code: 'invalid_mode', error: 'Modo no válido.' });
  const noReason = await change('mai', '   ');
  assert.ok(!noReason.ok && noReason.code === 'reason_required');
  const long = await change('mai', 'x'.repeat(501));
  assert.ok(!long.ok && long.code === 'reason_too_long');
  assert.deepEqual(await change('n8n', null), { ok: true, changed: false, mode: 'n8n' });
  assert.equal(await auditCount(), before);
});

// ── audit ───────────────────────────────────────────────────────────────────────────────────────

test('the audit is insert-only, and still follows a deleted client or user', async () => {
  await change('n8n', null); // nothing
  assert.ok(!(await change('shadow')).ok); // one refused row
  await assert.rejects(query(`UPDATE client_assistant_settings_audit SET reason='edit' WHERE client_id=$1`, [s.clientId]), /insert-only/);
  await assert.rejects(query(`DELETE FROM client_assistant_settings_audit WHERE client_id=$1`, [s.clientId]), /insert-only/);
  // A user who made a change is deleted → «who» keeps their name.
  const temp = await seedMember(s.tenantId, { role: 'admin' });
  staging([s.clientId]);
  await connection(s.clientId, 'ready');
  assert.ok((await change('mai', 'temporal', s.clientId, s.tenantId, temp)).ok);
  const name = (await audit())[0].actor_name;
  await query(`DELETE FROM tenant_members WHERE user_id=$1`, [temp]);
  await query(`DELETE FROM "user" WHERE id=$1`, [temp]);
  const [row] = await audit();
  assert.equal(row.actor_user_id, null);
  assert.equal(row.actor_name, name);
  // A deleted tenant takes its audit with it (foreign-key cascade is allowed).
  const t = await seedScenario({});
  const u = await seedMember(t.tenantId, { role: 'owner' });
  assert.ok(!(await change('shadow', 'x', t.clientId, t.tenantId, u)).ok);
  await cleanupTenant(t.tenantId);
  assert.equal((await query(`SELECT 1 FROM client_assistant_settings_audit WHERE tenant_id=$1`, [t.tenantId])).rowCount, 0);
});

// ── isolation ───────────────────────────────────────────────────────────────────────────────────

test('tenant isolation: a client is only reachable inside its own tenant', async () => {
  staging([s.clientId, other.clientId]);
  await connection(s.clientId, 'ready');
  const before = await auditCount();
  const foreign = await change('mai', 'x', s.clientId, other.tenantId, who.otherTenantAgency);
  assert.deepEqual(foreign, { ok: false, code: 'not_found', error: 'Cliente no encontrado.' });
  assert.equal(await auditCount(), before);
  assert.ok((await change('mai')).ok);
  assert.equal(await getAssistantMode(other.tenantId, s.clientId), 'n8n', 'another tenant never reads this switch');
  assert.equal(await getAssistantMode(s.tenantId, s.otherClientId), 'n8n', 'the sibling client is untouched');
  // The default client never gets a switch.
  const dflt = await change('n8n', null, s.defaultClientId);
  assert.ok(!dflt.ok && dflt.code === 'not_found');
});

// ── routes: MAI staff only ──────────────────────────────────────────────────────────────────────

test('routes: only MAI staff see or change the switch; the Dueño and everyone else get 404', async () => {
  for (const u of ['owner', 'setter', 'ownerB', 'otherTenantAgency']) {
    asUser(who[u]);
    assert.equal((await call(R.mode.GET, 'GET', s.clientId)).status, 404, `${u} GET`);
    assert.equal((await call(R.mode.POST, 'POST', s.clientId, { to: 'n8n' })).status, 404, `${u} POST`);
  }
  // The Dueño does open the connection page (Meta is configured here) — and its payload has no switch.
  asUser(who.owner);
  const ownerView = await call(R.view.GET, 'GET', s.clientId);
  assert.equal(ownerView.status, 200);
  assert.doesNotMatch(JSON.stringify(ownerView.body), /assistant|n8n|shadow/i);
  asUser(null);
  assert.equal((await call(R.mode.GET, 'GET', s.clientId)).status, 401);
  asUser(who.agency);
  assert.equal((await call(R.mode.POST, 'POST', s.clientId, { to: 'n8n' }, { crossSite: true })).status, 403);
});

test('routes: staff see the card, a refused change is 409 with its reason and lands in the history', async () => {
  asUser(who.agency);
  const view = await call(R.mode.GET, 'GET', s.clientId);
  assert.equal(view.status, 200);
  assert.equal(view.body.assistant.mode, 'n8n');
  const refused = await call(R.mode.POST, 'POST', s.clientId, { to: 'mai', reason: 'quiero probar' });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.refusal, 'connection_ready');
  assert.equal(refused.body.assistant.mode, 'n8n');
  assert.equal(refused.body.assistant.audit[0].outcome, 'refused');
  assert.equal(refused.body.assistant.audit[0].reason, 'quiero probar');
  assert.equal((await call(R.mode.POST, 'POST', s.clientId, { to: 'mai' })).status, 422); // no reason
  staging([s.clientId]);
  await connection(s.clientId, 'ready');
  const applied = await call(R.mode.POST, 'POST', s.clientId, { to: 'mai', reason: 'quiero probar' });
  assert.equal(applied.status, 200);
  assert.equal(applied.body.assistant.mode, 'mai');
  assert.ok(applied.body.assistant.changedBy);
  const back = await call(R.mode.POST, 'POST', s.clientId, { to: 'n8n' });
  assert.equal(back.status, 200);
  assert.equal(back.body.assistant.mode, 'n8n');
});
