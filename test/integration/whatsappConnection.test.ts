import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { resolve as resolvePath } from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, before, beforeEach, mock, test } from 'node:test';
import { query } from '../../src/db/client.js';
import { decrypt } from '../../src/crypto.js';
import { createAccessRole } from '../../src/db/repositories/accessRoles.js';
import { runConnectionHealthOnce } from '../../src/connections/health.js';
import { BUSINESS_GRANTABLE_KEYS } from '../../web/lib/permissions/catalog.js';
import { cleanupTenant, closeDb, seedMember, seedScenario, type Scenario } from './fixtures.js';

/**
 * saas-2.4 — the manual WhatsApp connection end to end, through the real route handlers and the DB,
 * with Meta faked at globalThis.fetch (the connection's only network door falls back to it here):
 *  - roles: MAI staff (agency) see everything and use the form; the client's Dueño sees the status
 *    view only (no ids, no token hint) and gets 404 on every staff route; Recepción, Profesional, a
 *    custom role holding every business key, and another client's Dueño get 404 everywhere; no
 *    session 401; cross-site 403;
 *  - tenant isolation: another tenant's agency, and another client's connection id, get nothing;
 *  - no base Meta variables → «no configurado», 503, and no call to Meta;
 *  - checks 1–5 → stored encrypted (versioned), «comprobada, falta envío»; a failed run stores no
 *    token; one number = one client (decided before calling Meta);
 *  - test send → never a conversation or Inbox message; «¿Te llegó?» → «lista para enviar»;
 *  - health: token revoked / number disconnected → «requiere atención»; quality red → notice.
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
  send: await import('../../web/app/api/whatsapp-connection/[clientId]/test-send/route.ts'),
  confirm: await import('../../web/app/api/whatsapp-connection/[clientId]/test-send/confirm/route.ts'),
};

// ── fake Meta ─────────────────────────────────────────────────────────────────────────────────

const APP = '1308753707747423';
const TOKEN = 'EAAfakeSystemUserTokenForIntegration0123456789QRST';
const WABA = '102030405060';
const PHONE = String(Math.floor(1e15 + Math.random() * 8e15));
const meta = {
  calls: [] as { method: string; path: string }[],
  valid: true,
  numberStatus: 'CONNECTED',
  quality: 'GREEN',
  subscribed: true,
  expiresAt: 0,
};
const realFetch = globalThis.fetch;
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const u = new URL(String(input instanceof Request ? input.url : input));
  if (u.hostname !== 'graph.facebook.com') return realFetch(input, init);
  const path = u.pathname.replace(/^\/v25\.0\//, '');
  const method = init?.method ?? 'GET';
  meta.calls.push({ method, path });
  if (path === 'debug_token') {
    return reply(200, { data: { is_valid: meta.valid, app_id: APP, type: 'SYSTEM_USER', expires_at: meta.expiresAt,
      scopes: ['whatsapp_business_management', 'whatsapp_business_messaging'],
      granular_scopes: [{ scope: 'whatsapp_business_management', target_ids: [WABA] }, { scope: 'whatsapp_business_messaging', target_ids: [WABA] }] } });
  }
  const auth = (init?.headers as Record<string, string> | undefined)?.Authorization;
  if (auth !== `Bearer ${TOKEN}`) return reply(401, { error: { code: 190 } });
  if (path === WABA) return reply(200, { id: WABA, name: 'Barbería de Prueba' });
  if (path === `${WABA}/phone_numbers`) return reply(200, { data: [{ id: PHONE }] });
  if (path === PHONE) {
    if (u.searchParams.get('fields') === 'is_on_biz_app') return reply(200, { id: PHONE, is_on_biz_app: false });
    return reply(200, { id: PHONE, display_phone_number: '+57 300 123 4567', verified_name: 'Barbería de Prueba', quality_rating: meta.quality, platform_type: 'CLOUD_API', status: meta.numberStatus });
  }
  if (path === `${WABA}/subscribed_apps`) {
    if (method === 'POST') { meta.subscribed = true; return reply(200, { success: true }); }
    return reply(200, { data: meta.subscribed ? [{ whatsapp_business_api_data: { id: APP } }] : [] });
  }
  if (path === `${WABA}/message_templates`) return reply(200, { data: [{ name: 'hello_world', language: 'en_US', status: 'APPROVED', components: [{ type: 'BODY', text: 'Hello World' }] }] });
  if (path === `${PHONE}/messages`) return reply(200, { messages: [{ id: 'wamid.INTEGRATION' }] });
  return reply(400, { error: { code: 100 } });
}) as typeof fetch;

const META_ENV = { META_APP_ID: APP, META_APP_SECRET: 'fake-secret-integration', META_WEBHOOK_VERIFY_TOKEN: 'fake-verify', META_GRAPH_VERSION: 'v25.0' };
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
const paste = (over: Record<string, unknown> = {}) => ({ token: TOKEN, waba_id: WABA, phone_number_id: PHONE, ...over });

before(async () => {
  setMetaEnv(true);
  s = await seedScenario({ enableScheduling: true });
  other = await seedScenario({});
  who.agency = await seedMember(s.tenantId, { role: 'owner' });
  who.agencyAdmin = await seedMember(s.tenantId, { role: 'admin' });
  who.otherTenantAgency = await seedMember(other.tenantId, { role: 'owner' });
  who.owner = await seedMember(s.tenantId, { role: 'member', clientId: s.clientId, clientRole: 'owner' });
  who.ownerB = await seedMember(s.tenantId, { role: 'member', clientId: s.otherClientId, clientRole: 'owner' });
  who.setter = await seedMember(s.tenantId, { role: 'member', clientId: s.clientId, clientRole: 'setter' });
  const staff = randomUUID();
  await query(`INSERT INTO "user" (id, name, email, "emailVerified") VALUES ($1,'S',$2,true)`, [staff, `${staff.slice(0, 8)}@test.local`]);
  await query(`INSERT INTO tenant_members (tenant_id, user_id, role, member_client_id, client_role, scheduling_site_id, scheduling_staff_id) VALUES ($1,$2,'member',$3,'staff',$4,$5)`,
    [s.tenantId, staff, s.clientId, s.siteId, s.staffA]);
  who.staff = staff;
  const everything = await createAccessRole({ tenantId: s.tenantId, clientId: s.clientId, name: 'Todo', description: 'todo', permissions: [...BUSINESS_GRANTABLE_KEYS], actorUserId: who.agency, actorEmail: null, auditChanges: {} });
  assert.ok(everything.ok);
  const custom = randomUUID();
  await query(`INSERT INTO "user" (id, name, email, "emailVerified") VALUES ($1,'C',$2,true)`, [custom, `${custom.slice(0, 8)}@test.local`]);
  await query(`INSERT INTO tenant_members (tenant_id, user_id, role, member_client_id, client_role, access_role_id) VALUES ($1,$2,'member',$3,'custom',$4)`,
    [s.tenantId, custom, s.clientId, everything.ok ? everything.id : null]);
  who.customAll = custom;
});

beforeEach(() => {
  meta.calls = [];
  meta.valid = true;
  meta.numberStatus = 'CONNECTED';
  meta.quality = 'GREEN';
  meta.subscribed = true;
  meta.expiresAt = 0;
  setMetaEnv(true);
});

after(async () => {
  globalThis.fetch = realFetch;
  setMetaEnv(false);
  await cleanupTenant(s.tenantId);
  await cleanupTenant(other.tenantId);
  await closeDb();
});

const accountRow = async () =>
  (await query<Record<string, unknown>>(`SELECT * FROM inbox_channel_accounts WHERE tenant_id=$1 AND external_account_id=$2`, [s.tenantId, PHONE])).rows[0];

// ── roles ─────────────────────────────────────────────────────────────────────────────────────

test('roles: Recepción, Profesional, a custom role with every key, and another client\'s Dueño cannot open anything', async () => {
  const routes: Array<[unknown, string, unknown?]> = [
    [R.view.GET, 'GET'], [R.check.POST, 'POST', paste()], [R.send.POST, 'POST', { account_id: randomUUID(), to: '573001112233', kind: 'text' }],
    [R.confirm.POST, 'POST', { account_id: randomUUID(), log_id: randomUUID(), received: true }],
  ];
  for (const [h, method, body] of routes) {
    for (const u of ['setter', 'staff', 'customAll', 'ownerB', 'otherTenantAgency']) {
      asUser(who[u]);
      assert.equal((await call(h, method, s.clientId, body)).status, 404, `${u} ${method}`);
    }
    asUser(null);
    assert.equal((await call(h, method, s.clientId, body)).status, 401);
  }
  asUser(who.agency);
  assert.equal((await call(R.check.POST, 'POST', s.clientId, paste(), { crossSite: true })).status, 403);
  asUser(who.agency);
  assert.equal((await call(R.view.GET, 'GET', s.defaultClientId)).status, 404, 'never the default client');
  assert.equal(meta.calls.length, 0, 'no refused request reached Meta');
});

test('roles: the client\'s Dueño sees the status view and is refused the form, the checks and the test send', async () => {
  asUser(who.owner);
  const v = await call(R.view.GET, 'GET', s.clientId);
  assert.equal(v.status, 200);
  assert.equal(v.body.viewer, 'owner');
  assert.equal(v.body.signupAvailable, false);
  assert.equal((await call(R.check.POST, 'POST', s.clientId, paste())).status, 404);
  assert.equal((await call(R.send.POST, 'POST', s.clientId, { account_id: randomUUID(), to: '573001112233', kind: 'text' })).status, 404);
  assert.equal(meta.calls.length, 0);
});

test('not configured: without the base Meta variables the page says so and nothing calls Meta', async () => {
  setMetaEnv(false);
  asUser(who.agency);
  const v = await call(R.view.GET, 'GET', s.clientId);
  assert.equal(v.body.configured, false);
  assert.deepEqual(v.body.missingVariables, ['META_APP_ID', 'META_APP_SECRET', 'META_WEBHOOK_VERIFY_TOKEN', 'META_GRAPH_VERSION']);
  const c = await call(R.check.POST, 'POST', s.clientId, paste());
  assert.equal(c.status, 503);
  assert.match(c.body.error, /no está configurada/);
  // The Dueño gets the page's 404 (production today: Gallery is connected through n8n, and the page
  // would tell it otherwise). MAI staff above still see «no configurado».
  asUser(who.owner);
  assert.equal((await call(R.view.GET, 'GET', s.clientId)).status, 404, 'no page for the Dueño without Meta');
  assert.deepEqual(await runConnectionHealthOnce(), { token: 0, number: 0, coexistence: 0 });
  assert.equal(meta.calls.length, 0);
});

// ── the flow ──────────────────────────────────────────────────────────────────────────────────

test('a failed run stores nothing (no row, no token)', async () => {
  meta.valid = false;
  asUser(who.agency);
  const r = await call(R.check.POST, 'POST', s.clientId, paste());
  assert.equal(r.status, 200);
  assert.equal(r.body.passed, false);
  assert.equal(r.body.results[0].code, 'token_invalid');
  assert.equal(r.body.connection, null);
  assert.equal(await accountRow(), undefined);
  assert.ok(!r.text.includes(TOKEN));
});

test('checks 1–5 → stored encrypted and versioned, «comprobada, falta envío»; the views never carry the token', async () => {
  meta.subscribed = false;
  asUser(who.agencyAdmin);
  const first = await call(R.check.POST, 'POST', s.clientId, paste());
  assert.equal(first.body.passed, false);
  assert.equal(first.body.results[3].action, 'subscribe');
  assert.equal(await accountRow(), undefined, 'not stored while check 4 is red');
  const r = await call(R.check.POST, 'POST', s.clientId, paste({ subscribe: true }));
  assert.equal(r.status, 200);
  assert.equal(r.body.passed, true);
  assert.deepEqual(meta.calls.filter((c) => c.method === 'POST'), [{ method: 'POST', path: `${WABA}/subscribed_apps` }]);

  const row = await accountRow();
  assert.equal(row.client_id, s.clientId);
  assert.equal(row.origin, 'manual');
  assert.equal(row.state, 'verification_pending');
  assert.equal(row.send_verified_at, null);
  assert.equal(row.app_id, APP);
  assert.equal(row.token_hint, TOKEN.slice(-4));
  assert.equal(row.token_key_version, 1);
  assert.match(String(row.access_token_encrypted), /^k1:/);
  assert.equal(decrypt(String(row.access_token_encrypted)), TOKEN);
  assert.equal(row.webhook_route, 'app');
  assert.equal(row.connection_type, 'api_only');
  const runs = await query(`SELECT step, ok FROM inbox_channel_connection_log WHERE account_id=$1 AND source='check' ORDER BY created_at, step`, [row.id]);
  assert.equal(runs.rows.length, 5);

  asUser(who.agency);
  const staffView = await call(R.view.GET, 'GET', s.clientId);
  assert.equal(staffView.body.viewer, 'staff');
  const c = staffView.body.connections[0];
  assert.equal(c.status, 'checked_send_pending');
  assert.equal(c.statusLabel, 'Comprobada, falta envío');
  assert.equal(c.tokenHint, `…${TOKEN.slice(-4)}`);
  assert.equal(c.phoneNumberId, PHONE);
  assert.ok(!staffView.text.includes(TOKEN));
  assert.ok(!staffView.text.includes(String(row.access_token_encrypted)));

  asUser(who.owner);
  const ownerView = await call(R.view.GET, 'GET', s.clientId);
  const o = ownerView.body.connections[0];
  assert.equal(o.phase, 'setting_up', 'the Dueño never sees an internal state');
  assert.equal(o.displayPhone, '+57 300 123 4567');
  assert.equal(o.quality.label, 'Buena');
  for (const k of ['status', 'statusLabel', 'healthIssue', 'tokenHint', 'wabaId', 'phoneNumberId', 'appId', 'lastRun', 'recent', 'tokenExpiresAt']) assert.ok(!(k in o), `owner view leaks ${k}`);
  assert.ok(!ownerView.text.includes(TOKEN.slice(-4)));

  asUser(who.ownerB);
  assert.equal((await call(R.view.GET, 'GET', s.otherClientId)).body.connections.length, 0, 'another client sees none of it');
});

test('one number, one client: another client cannot take it, and Meta is not called', async () => {
  asUser(who.agency);
  const r = await call(R.check.POST, 'POST', s.otherClientId, paste());
  assert.equal(r.status, 409);
  assert.match(r.body.error, /otro negocio/);
  assert.equal(meta.calls.length, 0);
});

test('test send: never a conversation or an Inbox message; «Sí, llegó» → «lista para enviar»', async () => {
  const row = await accountRow();
  const count = async () => (await query<{ n: string }>(
    `SELECT (SELECT count(*) FROM conversations WHERE tenant_id=$1) + (SELECT count(*) FROM handoff_messages WHERE tenant_id=$1) + (SELECT count(*) FROM inbox_channel_conversations WHERE tenant_id=$1) AS n`, [s.tenantId])).rows[0].n;
  const before = await count();

  asUser(who.agency);
  assert.equal((await call(R.send.POST, 'POST', s.otherClientId, { account_id: row.id, to: '573001112233', kind: 'text' })).status, 404, 'another client cannot use this connection id');
  const bad = await call(R.send.POST, 'POST', s.clientId, { account_id: row.id, to: '123', kind: 'text' });
  assert.equal(bad.status, 422);
  const tpl = await call(R.send.POST, 'POST', s.clientId, { account_id: row.id, to: '573001112233', kind: 'template', template_name: 'no_existe', template_language: 'es' });
  assert.equal(tpl.status, 422);

  const sent = await call(R.send.POST, 'POST', s.clientId, { account_id: row.id, to: '+57 300 111 2233', kind: 'template', template_name: 'hello_world', template_language: 'en_US' });
  assert.equal(sent.status, 200);
  assert.equal(sent.body.outcome, 'accepted');
  assert.equal(sent.body.connection.status, 'checked_send_pending', 'accepted is not yet proof');
  assert.ok(!sent.text.includes('573001112233'), 'the recipient is masked');
  assert.equal(meta.calls.filter((c) => c.path === `${PHONE}/messages`).length, 1);
  assert.equal(await count(), before, 'no conversation, message or channel association was created');

  // saas-ES: the Dueño may confirm only a test they sent themselves (this one went to the agency's phone).
  asUser(who.owner);
  const notTheirs = await call(R.confirm.POST, 'POST', s.clientId, { account_id: row.id, log_id: sent.body.log_id, received: true });
  assert.deepEqual([notTheirs.status, notTheirs.body.code], [422, 'not_pending']);
  asUser(who.agency);
  const ok = await call(R.confirm.POST, 'POST', s.clientId, { account_id: row.id, log_id: sent.body.log_id, received: true });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.connection.status, 'ready_to_send');
  assert.equal(ok.body.connection.statusLabel, 'Lista para enviar');
  assert.equal((await call(R.confirm.POST, 'POST', s.clientId, { account_id: row.id, log_id: sent.body.log_id, received: true })).status, 422, 'one confirmation only');
  assert.notEqual((await accountRow()).send_verified_at, null);
  assert.equal(await count(), before);
});

test('re-check with the stored token keeps «lista para enviar»; a revoked token puts it in «requiere atención»', async () => {
  const row = await accountRow();
  asUser(who.agency);
  const again = await call(R.check.POST, 'POST', s.clientId, { account_id: row.id });
  assert.equal(again.body.passed, true);
  assert.equal(again.body.connection.status, 'ready_to_send', 'same token: the send proof stays');
  meta.valid = false;
  const revoked = await call(R.check.POST, 'POST', s.clientId, { account_id: row.id });
  assert.equal(revoked.body.passed, false);
  assert.equal(revoked.body.connection.status, 'attention');
  asUser(who.owner);
  const o = (await call(R.view.GET, 'GET', s.clientId)).body.connections[0];
  assert.equal(o.phase, 'attention');
  assert.match(o.attention.title, /perdió el acceso/, 'worded from the failure code');
  assert.ok(!/token|WABA|API|válido/i.test(JSON.stringify(o)), 'no staff words or staff reason in the Dueño view');
  // back to a good token from the page
  meta.valid = true;
  asUser(who.agency);
  const back = await call(R.check.POST, 'POST', s.clientId, { account_id: row.id });
  assert.equal(back.body.connection.status, 'ready_to_send');
});

test('another tenant\'s agency cannot see or use the connection, even with its id', async () => {
  const row = await accountRow();
  asUser(who.otherTenantAgency);
  assert.equal((await call(R.check.POST, 'POST', s.clientId, { account_id: row.id })).status, 404);
  assert.equal((await call(R.check.POST, 'POST', other.clientId, { account_id: row.id })).status, 404, 'its own client + a foreign connection id');
  assert.equal((await call(R.send.POST, 'POST', other.clientId, { account_id: row.id, to: '573001112233', kind: 'text' })).status, 404);
});

// ── health ────────────────────────────────────────────────────────────────────────────────────

test('health: quality red → a notice; number disconnected → «requiere atención»; token revoked → «requiere atención»', async () => {
  const row = await accountRow();
  const due = () => query(`UPDATE inbox_channel_accounts SET health_token_checked_at=now()-interval '25 hours', health_number_checked_at=now()-interval '7 hours' WHERE id=$1`, [row.id]);

  meta.quality = 'RED';
  await due();
  const n = await runConnectionHealthOnce();
  assert.ok(n.token >= 1 && n.number >= 1);
  let r = await accountRow();
  assert.equal(r.state, 'verification_pending');
  assert.equal(r.quality_rating, 'RED');
  assert.match(String(r.health_issue), /calidad del número está en riesgo/);

  meta.quality = 'GREEN';
  await due();
  await runConnectionHealthOnce();
  r = await accountRow();
  assert.equal(r.health_issue, null, 'the notice clears when quality recovers');

  meta.numberStatus = 'DISCONNECTED';
  await due();
  await runConnectionHealthOnce();
  r = await accountRow();
  assert.equal(r.state, 'attention');
  assert.match(String(r.health_issue), /dejó de estar activo/);
  // saas-2.7: the demotion raised the `connection_attention` alert, scoped to the client.
  const openAlert = async () => (await query<{ count: number; detail: Record<string, unknown> }>(
    `SELECT count, detail FROM ops_alerts WHERE kind='connection_attention' AND tenant_id=$1 AND client_id=$2 AND subject_ref=$3 AND resolved_at IS NULL`,
    [s.tenantId, s.clientId, row.id])).rows;
  assert.deepEqual((await openAlert()).map((a) => a.detail), [{ code: 'number_not_connected' }]);

  // A connection in attention is not re-checked by health (only staff bring it back).
  meta.calls = [];
  await due();
  await runConnectionHealthOnce();
  assert.equal(meta.calls.filter((c) => c.path === PHONE).length, 0);

  meta.numberStatus = 'CONNECTED';
  asUser(who.agency);
  assert.equal((await call(R.check.POST, 'POST', s.clientId, { account_id: row.id })).body.connection.status, 'ready_to_send');
  // Staff brought it back: the next health cycle closes the alert as «cleared».
  await runConnectionHealthOnce();
  assert.equal((await openAlert()).length, 0, 'the alert resolves once the connection left «requiere atención»');

  meta.valid = false;
  await due();
  await runConnectionHealthOnce();
  r = await accountRow();
  assert.equal(r.state, 'attention');
  const log = await query<{ source: string; ok: boolean; code: string }>(`SELECT source, ok, code FROM inbox_channel_connection_log WHERE account_id=$1 AND source LIKE 'health_%' ORDER BY created_at DESC LIMIT 1`, [row.id]);
  assert.deepEqual(log.rows[0], { source: 'health_token', ok: false, code: 'token_invalid' });

  asUser(who.agency);
  const v = await call(R.view.GET, 'GET', s.clientId);
  assert.ok(v.body.connections[0].recent.some((e: { source: string }) => e.source === 'health_number'), 'health results are shown on the page');
});

test('saas-2.7 alerts: a token expiring within 7 days raises `token_expiring`; a renewed token resolves it', async () => {
  const row = await accountRow();
  asUser(who.agency);
  assert.equal((await call(R.check.POST, 'POST', s.clientId, { account_id: row.id })).body.connection.status, 'ready_to_send');
  const due = () => query(`UPDATE inbox_channel_accounts SET health_token_checked_at=now()-interval '25 hours' WHERE id=$1`, [row.id]);
  const open = async () => (await query<{ severity: string; detail: Record<string, unknown> }>(
    `SELECT severity, detail FROM ops_alerts WHERE kind='token_expiring' AND tenant_id=$1 AND client_id=$2 AND subject_ref=$3 AND resolved_at IS NULL`,
    [s.tenantId, s.clientId, row.id])).rows;
  meta.expiresAt = Math.floor(Date.now() / 1000) + 3 * 86_400 + 3600;
  await due();
  await runConnectionHealthOnce();
  assert.deepEqual(await open(), [{ severity: 'warning', detail: { daysLeft: 3 } }]);
  meta.expiresAt = 0;
  await due();
  await runConnectionHealthOnce();
  assert.deepEqual(await open(), [], 'resolved once the token no longer expires soon');
});
