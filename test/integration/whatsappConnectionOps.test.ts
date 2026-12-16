import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { resolve as resolvePath } from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, before, beforeEach, mock, test } from 'node:test';
import { query } from '../../src/db/client.js';
import { decrypt } from '../../src/crypto.js';
import { evaluatePrerequisites } from '../../src/assistant/switch.js';
import { cleanupTenant, closeDb, seedMember, seedScenario, type Scenario } from './fixtures.js';

/**
 * saas-C2 — the MAI-staff operations on a stored WhatsApp connection, through the real route handlers
 * and the DB, with Meta faked at globalThis.fetch (as in whatsappConnection.test.ts):
 *  - C2-1 «Hilos de n8n»: only one of this client's n8n workflows; one connection per namespace;
 *    locked while the entry is moved to MAI; every change in the connection's history; staff only.
 *  - C2-2 «Desactivar»: a reason; refused on «mai» or with the entry moved; nothing deleted; the
 *    Dueño reads plain words; the switch cannot go to «mai»; «Reactivar» = a passing check run.
 *  - C2-4 «Entrada de mensajes»: move needs «mai» + ready + n8n threads + the app subscribed; one
 *    write on the own number; the route is recorded only after Meta shows it; a late Meta is
 *    recorded on the next click; restore after the watcher saw a change; return is never blocked.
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
const asUser = (id: string | null) => {
  CURRENT = id ? { id, email: `${id.slice(0, 8)}@test.local` } : null;
};

const R = {
  view: await import('../../web/app/api/whatsapp-connection/[clientId]/route.ts'),
  check: await import('../../web/app/api/whatsapp-connection/[clientId]/check/route.ts'),
  namespace: await import('../../web/app/api/whatsapp-connection/[clientId]/thread-namespace/route.ts'),
  deactivate: await import('../../web/app/api/whatsapp-connection/[clientId]/deactivate/route.ts'),
  entry: await import('../../web/app/api/whatsapp-connection/[clientId]/entry/route.ts'),
};

// ── fake Meta ─────────────────────────────────────────────────────────────────────────────────

const APP = '1308753707747423';
const TOKEN = 'EAAfakeSystemUserTokenForOperations0123456789QRSTU';
const WABA = '203040506070';
const PHONE = String(Math.floor(1e15 + Math.random() * 8e15));
const meta = {
  calls: [] as { method: string; path: string; body?: unknown }[],
  /** The number's override as Meta shows it (null = none), what the last write asked for, and how
   *  many reads still show the old value after a write (a slow Meta). */
  override: null as string | null,
  lagReads: 0,
  pending: undefined as string | null | undefined,
  subscribed: true,
  rejectWrite: false,
};
const N8N_APP_URL = 'https://n8n.example/webhook/whatsapp-trigger';
const MAI_ENTRY = 'https://mai-ops.example/api/inbox-channels/meta';
const realFetch = globalThis.fetch;
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const u = new URL(String(input instanceof Request ? input.url : input));
  if (u.hostname !== 'graph.facebook.com') return realFetch(input, init);
  const path = u.pathname.replace(/^\/v25\.0\//, '');
  const method = init?.method ?? 'GET';
  meta.calls.push({ method, path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
  if (path === 'debug_token') {
    return reply(200, { data: { is_valid: true, app_id: APP, type: 'SYSTEM_USER', expires_at: 0,
      scopes: ['whatsapp_business_management', 'whatsapp_business_messaging'],
      granular_scopes: [{ scope: 'whatsapp_business_management', target_ids: [WABA] }, { scope: 'whatsapp_business_messaging', target_ids: [WABA] }] } });
  }
  const auth = (init?.headers as Record<string, string> | undefined)?.Authorization;
  if (auth !== `Bearer ${TOKEN}`) return reply(401, { error: { code: 190 } });
  if (path === WABA) return reply(200, { id: WABA, name: 'Barbería de Prueba' });
  if (path === `${WABA}/phone_numbers`) return reply(200, { data: [{ id: PHONE }] });
  if (path === PHONE && method === 'POST') {
    const wc = (JSON.parse(String(init?.body)) as { webhook_configuration: { override_callback_uri: string } }).webhook_configuration;
    if (meta.rejectWrite) return reply(400, { error: { code: 100 } });
    meta.pending = wc.override_callback_uri || null;
    if (meta.lagReads === 0) { meta.override = meta.pending; meta.pending = undefined; }
    return reply(200, { success: true });
  }
  if (path === PHONE && method === 'GET') {
    if (u.searchParams.get('fields') === 'is_on_biz_app') return reply(200, { id: PHONE, is_on_biz_app: false });
    if (u.searchParams.get('fields') === 'webhook_configuration') {
      if (meta.pending !== undefined) {
        if (meta.lagReads > 0) meta.lagReads -= 1;
        else { meta.override = meta.pending; meta.pending = undefined; }
      }
      return reply(200, { id: PHONE, webhook_configuration: { application: N8N_APP_URL, ...(meta.override ? { phone_number: meta.override } : {}) } });
    }
    return reply(200, { id: PHONE, display_phone_number: '+57 300 765 4321', verified_name: 'Barbería de Prueba', quality_rating: 'GREEN', platform_type: 'CLOUD_API', status: 'CONNECTED' });
  }
  if (path === `${WABA}/subscribed_apps`) return reply(200, { data: meta.subscribed ? [{ whatsapp_business_api_data: { id: APP } }] : [] });
  if (path === `${WABA}/message_templates`) return reply(200, { data: [] });
  return reply(400, { error: { code: 100 } });
}) as typeof fetch;

const META_ENV = { META_APP_ID: APP, META_APP_SECRET: 'fake-secret-operations', META_WEBHOOK_VERIFY_TOKEN: 'fake-verify-ops', META_GRAPH_VERSION: 'v25.0' };
const setMetaEnv = (on: boolean) => {
  for (const [k, v] of Object.entries(META_ENV)) {
    if (on) process.env[k] = v; else delete process.env[k];
  }
};

// ── HTTP helpers ──────────────────────────────────────────────────────────────────────────────

function request(method: string, body?: unknown, opts: { crossSite?: boolean } = {}): Request {
  const headers: Record<string, string> = { 'sec-fetch-site': opts.crossSite ? 'cross-site' : 'same-origin' };
  if (opts.crossSite) headers.origin = 'https://evil.example';
  if (body !== undefined) headers['content-type'] = 'application/json';
  return new Request('http://127.0.0.1:3000/api/whatsapp-connection/x', { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
}
type Handler = (req: Request, ctx: { params: Promise<Record<string, string>> }) => Promise<Response>;
async function call(h: unknown, method: string, clientId: string, body?: unknown, opts?: { crossSite?: boolean }) {
  const res = await (h as Handler)(request(method, body, opts), { params: Promise.resolve({ clientId }) });
  const text = await res.text();
  return { status: res.status, text, body: text ? JSON.parse(text) : null };
}

let s: Scenario;
let other: Scenario;
const who: Record<string, string> = {};
let accountId = '';
const WF = 'QgFYtestWorkflow1';
const WF_OTHER_CLIENT = 'OtherClientWf0001';

before(async () => {
  setMetaEnv(true);
  s = await seedScenario({});
  other = await seedScenario({});
  who.agency = await seedMember(s.tenantId, { role: 'owner' });
  who.otherTenantAgency = await seedMember(other.tenantId, { role: 'owner' });
  who.owner = await seedMember(s.tenantId, { role: 'member', clientId: s.clientId, clientRole: 'owner' });
  // The client's n8n bot workflow (with two conversations) and another client's workflow.
  const n8n = (await query<{ id: string }>(
    `INSERT INTO n8n_connections (tenant_id, name, n8n_base_url, n8n_api_key_encrypted) VALUES ($1, 'n8n', 'https://n8n.local', 'x') RETURNING id`, [s.tenantId])).rows[0].id;
  await query(`INSERT INTO workflows (tenant_id, n8n_connection_id, n8n_workflow_id, name, client_id, last_synced_at) VALUES ($1,$2,$3,'Bot de la barbería',$4,now()), ($1,$2,$5,'Otro',$6,now())`,
    [s.tenantId, n8n, WF, s.clientId, WF_OTHER_CLIENT, s.otherClientId]);
  await query(`INSERT INTO conversations (tenant_id, n8n_workflow_id, conversation_ref) VALUES ($1,$2,'c-1'), ($1,$2,'c-2')`, [s.tenantId, WF]);
  // A stored connection (checks 1–5 passed).
  asUser(who.agency);
  const r = await call(R.check.POST, 'POST', s.clientId, { token: TOKEN, waba_id: WABA, phone_number_id: PHONE });
  assert.equal(r.body.passed, true, JSON.stringify(r.body));
  accountId = r.body.connection.id;
});

beforeEach(() => {
  meta.calls = [];
  setMetaEnv(true);
  asUser(who.agency);
});

after(async () => {
  globalThis.fetch = realFetch;
  setMetaEnv(false);
  await cleanupTenant(s.tenantId);
  await cleanupTenant(other.tenantId);
  await closeDb();
});

const row = async () => (await query<Record<string, unknown>>(`SELECT * FROM inbox_channel_accounts WHERE id=$1`, [accountId])).rows[0];
const history = async (source: string) =>
  (await query<{ code: string; ok: boolean | null; reason: string; detail: Record<string, unknown>; actor_user_id: string | null }>(
    `SELECT code, ok, reason, detail, actor_user_id FROM inbox_channel_connection_log WHERE account_id=$1 AND source=$2 ORDER BY created_at`, [accountId, source])).rows;

// ── C2-1: «Hilos de n8n» ──────────────────────────────────────────────────────────────────────

test('C2-1 only MAI staff: the Dueño, another tenant\'s agency, no session and a cross-site request are refused', async () => {
  asUser(who.owner);
  assert.equal((await call(R.namespace.POST, 'POST', s.clientId, { account_id: accountId, workflow_id: WF })).status, 404);
  asUser(who.otherTenantAgency);
  assert.equal((await call(R.namespace.POST, 'POST', s.clientId, { account_id: accountId, workflow_id: WF })).status, 404);
  asUser(null);
  assert.equal((await call(R.namespace.POST, 'POST', s.clientId, { account_id: accountId, workflow_id: WF })).status, 401);
  asUser(who.agency);
  assert.equal((await call(R.namespace.POST, 'POST', s.clientId, { account_id: accountId, workflow_id: WF }, { crossSite: true })).status, 403);
  assert.equal((await call(R.namespace.POST, 'POST', s.otherClientId, { account_id: accountId, workflow_id: WF })).status, 404, 'another client cannot reach this connection');
  assert.equal((await row()).thread_namespace, null);
  assert.equal((await history('namespace')).length, 0);
});

test('C2-1 refuses anything that is not one of this client\'s n8n workflows', async () => {
  for (const [workflow_id, code] of [['bad id!', 'invalid_input'], ['inbox-channel:x', 'invalid_input'], [42, 'invalid_input'], ['NoSuchWorkflow01', 'not_client_workflow'], [WF_OTHER_CLIENT, 'not_client_workflow']] as const) {
    const r = await call(R.namespace.POST, 'POST', s.clientId, { account_id: accountId, workflow_id });
    assert.deepEqual([r.status, r.body.code], [422, code], String(workflow_id));
  }
  assert.equal((await row()).thread_namespace, null);
  assert.equal(meta.calls.length, 0, 'nothing here talks to Meta');
});

test('C2-1 sets the namespace, says how many conversations continue, and records who and what in the history', async () => {
  const r = await call(R.namespace.POST, 'POST', s.clientId, { account_id: accountId, workflow_id: ` ${WF} ` });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.body.changed, true);
  assert.deepEqual(r.body.connection.threadNamespace, { workflowId: WF, workflowName: 'Bot de la barbería', conversations: 2 });
  assert.equal((await row()).thread_namespace, WF);
  const h = await history('namespace');
  assert.equal(h.length, 1);
  assert.equal(h[0].code, 'namespace_set');
  assert.equal(h[0].ok, true);
  assert.equal(h[0].actor_user_id, who.agency);
  assert.deepEqual(h[0].detail, { from: null, to: WF, conversations: 2 });
  assert.match(h[0].reason, /Bot de la barbería/);

  // The same value again changes nothing and writes nothing.
  const again = await call(R.namespace.POST, 'POST', s.clientId, { account_id: accountId, workflow_id: WF });
  assert.equal(again.body.changed, false);
  assert.equal((await history('namespace')).length, 1);

  // The staff view shows it, with the history entry; the Dueño's view never does.
  const staff = await call(R.view.GET, 'GET', s.clientId);
  assert.equal(staff.body.connections[0].threadNamespace.workflowId, WF);
  assert.ok(staff.body.connections[0].recent.some((e: { source: string }) => e.source === 'namespace'));
  asUser(who.owner);
  const owner = await call(R.view.GET, 'GET', s.clientId);
  assert.ok(!owner.text.includes(WF), 'the Dueño never sees the n8n workflow');
});

test('C2-1 one connection per namespace per client', async () => {
  const second = (await query<{ id: string }>(
    `INSERT INTO inbox_channel_accounts (tenant_id, client_id, kind, transport, label, state, origin, external_account_id, waba_id)
     VALUES ($1,$2,'whatsapp','meta','Otro número','configuring','manual',$3,$4) RETURNING id`,
    [s.tenantId, s.clientId, String(Math.floor(1e15 + Math.random() * 8e15)), WABA])).rows[0].id;
  try {
    const r = await call(R.namespace.POST, 'POST', s.clientId, { account_id: second, workflow_id: WF });
    assert.deepEqual([r.status, r.body.code], [422, 'namespace_taken']);
  } finally {
    await query(`DELETE FROM inbox_channel_accounts WHERE id=$1`, [second]);
  }
});

test('C2-1 is locked while the entry is moved to MAI, then clears back to the connection\'s own threads', async () => {
  await query(`UPDATE inbox_channel_accounts SET webhook_route='phone_override', webhook_override_set_at=now() WHERE id=$1`, [accountId]);
  try {
    const r = await call(R.namespace.POST, 'POST', s.clientId, { account_id: accountId, workflow_id: null });
    assert.deepEqual([r.status, r.body.code], [422, 'entry_moved']);
    assert.equal((await row()).thread_namespace, WF);
  } finally {
    await query(`UPDATE inbox_channel_accounts SET webhook_route='app', webhook_override_set_at=NULL WHERE id=$1`, [accountId]);
  }
  const cleared = await call(R.namespace.POST, 'POST', s.clientId, { account_id: accountId, workflow_id: '' });
  assert.equal(cleared.status, 200);
  assert.equal(cleared.body.connection.threadNamespace, null);
  assert.equal((await row()).thread_namespace, null);
  const h = await history('namespace');
  assert.deepEqual(h.map((x) => x.code), ['namespace_set', 'namespace_cleared']);
  assert.deepEqual(h[1].detail, { from: WF, to: null, conversations: 0 });
});

// ── C2-2: «Desactivar» without deleting ──────────────────────────────────────────────────────

const setMode = async (mode: string | null) => {
  if (mode === null) await query(`DELETE FROM client_assistant_settings WHERE tenant_id=$1 AND client_id=$2`, [s.tenantId, s.clientId]);
  else await query(`INSERT INTO client_assistant_settings (tenant_id, client_id, mode, updated_at) VALUES ($1,$2,$3,now())
    ON CONFLICT (client_id) DO UPDATE SET mode=EXCLUDED.mode`, [s.tenantId, s.clientId, mode]);
};

test('C2-2 only MAI staff, a reason is required, and nothing changes on a refusal', async () => {
  asUser(who.owner);
  assert.equal((await call(R.deactivate.POST, 'POST', s.clientId, { account_id: accountId, reason: 'x' })).status, 404);
  asUser(who.agency);
  assert.equal((await call(R.deactivate.POST, 'POST', s.clientId, { account_id: accountId, reason: 'x' }, { crossSite: true })).status, 403);
  const noReason = await call(R.deactivate.POST, 'POST', s.clientId, { account_id: accountId, reason: '  ' });
  assert.deepEqual([noReason.status, noReason.body.code], [422, 'reason_required']);
  assert.notEqual((await row()).state, 'disconnected');
});

test('C2-2 refused while the client is on «mai» and while the entry is moved to MAI', async () => {
  await setMode('mai');
  try {
    const r = await call(R.deactivate.POST, 'POST', s.clientId, { account_id: accountId, reason: 'prueba' });
    assert.deepEqual([r.status, r.body.code], [422, 'assistant_on_mai']);
  } finally {
    await setMode(null);
  }
  await query(`UPDATE inbox_channel_accounts SET webhook_route='phone_override', webhook_override_set_at=now() WHERE id=$1`, [accountId]);
  try {
    const r = await call(R.deactivate.POST, 'POST', s.clientId, { account_id: accountId, reason: 'prueba' });
    assert.deepEqual([r.status, r.body.code], [422, 'entry_moved']);
  } finally {
    await query(`UPDATE inbox_channel_accounts SET webhook_route='app', webhook_override_set_at=NULL WHERE id=$1`, [accountId]);
  }
  assert.notEqual((await row()).state, 'disconnected');
  assert.equal((await history('activation')).length, 0);
});

test('C2-2 deactivates without deleting: token, ids and namespace stay; history, Dueño words and the switch follow', async () => {
  await call(R.namespace.POST, 'POST', s.clientId, { account_id: accountId, workflow_id: WF });
  const r = await call(R.deactivate.POST, 'POST', s.clientId, { account_id: accountId, reason: 'Volver atrás del procedimiento 3' });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.body.changed, true);
  assert.equal(r.body.connection.status, 'disconnected');
  const after = await row();
  assert.equal(after.state, 'disconnected');
  assert.notEqual(after.disconnected_at, null);
  assert.equal(decrypt(String(after.access_token_encrypted)), TOKEN, 'the token is kept');
  assert.equal(after.external_account_id, PHONE);
  assert.equal(after.thread_namespace, WF, 'the namespace is kept');
  const h = await history('activation');
  assert.equal(h.length, 1);
  assert.deepEqual([h[0].code, h[0].ok, h[0].actor_user_id], ['deactivated', false, who.agency]);
  assert.equal(h[0].detail.reason, 'Volver atrás del procedimiento 3');
  assert.equal(meta.calls.length, 0, 'deactivating never talks to Meta');

  // Again: nothing more.
  assert.equal((await call(R.deactivate.POST, 'POST', s.clientId, { account_id: accountId, reason: 'otra vez' })).body.changed, false);
  assert.equal((await history('activation')).length, 1);

  // The switch cannot go to «mai» with it.
  const checks = await evaluatePrerequisites(s.tenantId, s.clientId, 'mai');
  assert.equal(checks.find((c) => c.key === 'connection_ready')?.ok, false);

  // The Dueño reads plain words, never the reason.
  asUser(who.owner);
  const owner = await call(R.view.GET, 'GET', s.clientId);
  assert.equal(owner.body.connections[0].phase, 'attention');
  assert.equal(owner.body.connections[0].attention.title, 'El equipo de MAI pausó la conexión de tu WhatsApp');
  assert.ok(!owner.text.includes('procedimiento 3'), 'the staff reason never reaches the Dueño');
});

test('C2-2 «Reactivar» is a passing check run with the stored token, recorded in the history', async () => {
  const r = await call(R.check.POST, 'POST', s.clientId, { account_id: accountId });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.body.passed, true);
  const after = await row();
  assert.equal(after.state, 'verification_pending');
  assert.equal(after.disconnected_at, null);
  const h = await history('activation');
  assert.deepEqual(h.map((x) => [x.code, x.ok]), [['deactivated', false], ['reactivated', true]]);
  assert.equal(h[1].actor_user_id, who.agency);
});

// ── C2-4: «Entrada de mensajes» ──────────────────────────────────────────────────────────────

const ENTRY_ENV_KEYS = ['MAI_PUBLIC_URL', 'MAI_ENV', 'RAILWAY_ENVIRONMENT_NAME', 'MAI_ENGINE_TEST_CLIENT_IDS', 'STAGING_META_PHONE_ALLOW'] as const;
async function withEntryEnv(fn: () => Promise<void>) {
  const saved = Object.fromEntries(ENTRY_ENV_KEYS.map((k) => [k, process.env[k]]));
  // Staging with MAI's test client = this client (so «mai» has an engine), the number allowed to talk to Meta.
  Object.assign(process.env, { MAI_PUBLIC_URL: 'https://mai-ops.example', MAI_ENV: 'staging', RAILWAY_ENVIRONMENT_NAME: 'staging', MAI_ENGINE_TEST_CLIENT_IDS: s.clientId, STAGING_META_PHONE_ALLOW: PHONE });
  meta.override = null; meta.lagReads = 0; meta.pending = undefined; meta.subscribed = true; meta.rejectWrite = false;
  try { await fn(); } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
}
const entry = (action: string) => call(R.entry.POST, 'POST', s.clientId, { account_id: accountId, action });
const writes = () => meta.calls.filter((c) => c.method === 'POST');

test('C2-4 only MAI staff; move refuses until the connection can send, the switch is on «mai» and the n8n threads are set', async () => {
  await withEntryEnv(async () => {
    asUser(who.owner);
    assert.equal((await entry('move')).status, 404);
    asUser(who.agency);
    assert.equal((await call(R.entry.POST, 'POST', s.clientId, { account_id: accountId, action: 'move' }, { crossSite: true })).status, 403);
    assert.deepEqual((await entry('jump')).body.code, 'invalid_input');

    // Checks passed, test send not confirmed.
    await query(`UPDATE inbox_channel_accounts SET send_verified_at=NULL WHERE id=$1`, [accountId]);
    assert.equal((await entry('move')).body.code, 'not_ready');
    await query(`UPDATE inbox_channel_accounts SET send_verified_at=now() WHERE id=$1`, [accountId]);
    // Still on n8n.
    assert.equal((await entry('move')).body.code, 'assistant_not_mai');
    await setMode('mai');
    // The client has conversations in its n8n workflow: the threads must be set first.
    await query(`UPDATE inbox_channel_accounts SET thread_namespace=NULL WHERE id=$1`, [accountId]);
    assert.equal((await entry('move')).body.code, 'namespace_missing');
    await query(`UPDATE inbox_channel_accounts SET thread_namespace=$2 WHERE id=$1`, [accountId, WF]);
    // The app is not subscribed to the account: Meta would deliver nothing.
    meta.subscribed = false;
    assert.equal((await entry('move')).body.code, 'app_unsubscribed');
    meta.subscribed = true;
    // A foreign override is never overwritten by «Mover».
    meta.override = 'https://other.example/hook';
    assert.equal((await entry('move')).body.code, 'override_elsewhere');
    meta.override = null;
    assert.equal(writes().length, 0, 'no refusal ever writes to Meta');
    assert.equal((await row()).webhook_route, 'app');
    assert.equal((await history('entry')).length, 0);
  });
});

test('C2-4 «Mover entrada a MAI»: one write on the own number, recorded only after Meta shows it', async () => {
  await withEntryEnv(async () => {
    const r = await entry('move');
    assert.equal(r.status, 200, r.text);
    assert.equal(r.body.changed, true);
    assert.equal(r.body.connection.webhookRoute, 'phone_override');
    assert.ok(r.body.connection.overrideSetAt);
    assert.deepEqual(writes().map((c) => [c.path, c.body]), [[PHONE, { webhook_configuration: { override_callback_uri: MAI_ENTRY, verify_token: META_ENV.META_WEBHOOK_VERIFY_TOKEN } }]]);
    assert.ok(!meta.calls.some((c) => /subscriptions$/.test(c.path) || (c.method === 'POST' && /subscribed_apps$/.test(c.path))), 'never the account or app level');
    const after = await row();
    assert.equal(after.webhook_route, 'phone_override');
    assert.notEqual(after.webhook_override_set_at, null);
    const h = await history('entry');
    assert.equal(h.length, 1);
    assert.deepEqual([h[0].code, h[0].ok, h[0].actor_user_id], ['moved', true, who.agency]);
    assert.deepEqual(h[0].detail, { action: 'move', before: 'none', after: 'own', account: 'none', recorded: 'app' });
    assert.ok(!JSON.stringify(h).includes('mai-ops.example'), 'never a URL in the history');
    // Moved: the n8n threads and the connection cannot be changed or turned off from under it.
    assert.equal((await call(R.namespace.POST, 'POST', s.clientId, { account_id: accountId, workflow_id: null })).body.code, 'entry_moved');
    // «Mover» again is refused: it is already recorded.
    assert.equal((await entry('move')).body.code, 'already_moved');
  });
});

test('C2-4 «Restaurar entrada» after the watcher saw the override removed; then «Devolver» works even back on n8n', async () => {
  await withEntryEnv(async () => {
    // Someone removed the override in Meta; the watcher recorded it.
    meta.override = null;
    await query(`INSERT INTO entry_watch_state (scope, subject_ref, tenant_id, client_id, account_id, status, reason, checked_at)
      VALUES ('phone_override',$1,$2,$3,$4,'changed','override_removed',now())`, [PHONE, s.tenantId, s.clientId, accountId]);
    const view = await call(R.view.GET, 'GET', s.clientId);
    assert.deepEqual([view.body.connections[0].entryWatch.status, view.body.connections[0].entryWatch.reason], ['changed', 'override_removed']);

    const restored = await entry('restore');
    assert.equal(restored.status, 200, restored.text);
    assert.equal(meta.override, MAI_ENTRY);
    assert.equal((await row()).webhook_route, 'phone_override');

    // The way back is never blocked: not by the switch, not by the namespace.
    await setMode(null);
    meta.calls = [];
    const back = await entry('return');
    assert.equal(back.status, 200, back.text);
    assert.equal(back.body.connection.webhookRoute, 'app');
    assert.deepEqual(writes().map((c) => c.body), [{ webhook_configuration: { override_callback_uri: '' } }]);
    assert.equal(meta.override, null);
    const after = await row();
    assert.deepEqual([after.webhook_route, after.webhook_override_set_at, after.thread_namespace], ['app', null, WF]);
    assert.deepEqual((await history('entry')).map((x) => x.code), ['moved', 'restored', 'returned']);
    // Nothing to restore any more.
    assert.equal((await entry('restore')).body.code, 'not_moved');
  });
});

test('C2-4 «Restaurar entrada» with the override intact: writes MAI\'s address again, reads it back, one history row', async () => {
  await withEntryEnv(async () => {
    await setMode('mai');
    assert.equal((await entry('move')).status, 200);
    meta.calls = [];
    // The watcher says ok and Meta shows MAI's own override: «Restaurar» still writes and confirms.
    const r = await entry('restore');
    assert.equal(r.status, 200, r.text);
    assert.equal(r.body.changed, true);
    assert.deepEqual(writes().map((c) => [c.path, c.body]), [[PHONE, { webhook_configuration: { override_callback_uri: MAI_ENTRY, verify_token: META_ENV.META_WEBHOOK_VERIFY_TOKEN } }]]);
    assert.ok(meta.calls.findIndex((c) => c.method === 'GET') < meta.calls.findIndex((c) => c.method === 'POST'), 'reads Meta before writing');
    assert.ok(meta.calls.slice(meta.calls.findIndex((c) => c.method === 'POST') + 1).some((c) => c.method === 'GET' && c.path === PHONE), 'reads it back after writing');
    assert.equal(meta.override, MAI_ENTRY);
    assert.equal((await row()).webhook_route, 'phone_override');
    const last = (await history('entry')).at(-1)!;
    assert.deepEqual([last.code, last.ok, last.actor_user_id], ['restored', true, who.agency]);
    assert.deepEqual(last.detail, { action: 'restore', before: 'own', after: 'own', account: 'none', recorded: 'phone_override' });
    assert.match(last.reason, /Ya apuntaba a MAI/);
    assert.ok(!JSON.stringify(last).includes('mai-ops.example'), 'never a URL in the history');
    // Back to the app route for the next test (fake Meta only).
    assert.equal((await entry('return')).status, 200);
  });
});

test('C2-4 a slow Meta: nothing recorded until it shows the override; the next click records it without writing again', async () => {
  await withEntryEnv(async () => {
    await setMode('mai');
    meta.lagReads = 10;
    const slow = await entry('move');
    assert.deepEqual([slow.status, slow.body.code], [422, 'not_confirmed']);
    assert.equal((await row()).webhook_route, 'app', 'not recorded while Meta does not show it');
    const failed = (await history('entry')).at(-1)!;
    assert.deepEqual([failed.code, failed.ok], ['not_confirmed', false]);

    // Meta catches up.
    meta.lagReads = 0;
    meta.calls = [];
    const again = await entry('move');
    assert.equal(again.status, 200, again.text);
    assert.equal(writes().length, 0, 'Meta already showed it: no second write');
    assert.equal((await row()).webhook_route, 'phone_override');
    assert.match((await history('entry')).at(-1)!.reason, /ya lo mostraba/);

    // Meta refusing the write: logged, nothing recorded.
    meta.rejectWrite = true;
    const refused = await entry('return');
    assert.deepEqual([refused.status, refused.body.code], [422, 'meta_rejected']);
    assert.equal((await row()).webhook_route, 'phone_override');
    assert.equal((await history('entry')).at(-1)!.code, 'meta_rejected');
    meta.rejectWrite = false;
    // A foreign override is reported, never removed by «Devolver».
    meta.override = 'https://other.example/hook';
    assert.equal((await entry('return')).body.code, 'override_elsewhere');
    meta.override = MAI_ENTRY;
    assert.equal((await entry('return')).status, 200);
    await setMode(null);
  });
});
