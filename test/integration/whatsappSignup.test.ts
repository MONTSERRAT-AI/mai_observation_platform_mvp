import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { resolve as resolvePath } from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, before, beforeEach, mock, test } from 'node:test';
import { query } from '../../src/db/client.js';
import { beginWhatsappSignup, completeWhatsappSignup, sealSignupState, SIGNUP_SESSION_MS } from '../../src/connections/signup.js';
import { FINISH_COPY } from '../../src/connections/signupFinish.js';
import { decrypt } from '../../src/crypto.js';
import { runEntryWatcherOnce } from '../../src/watcher/entryWatcher.js';
import { logger } from '../../src/logger.js';
import { cleanupTenant, closeDb, seedMember, seedRecentInbound, seedScenario, type Scenario } from './fixtures.js';

/**
 * saas-ES — «Conectar WhatsApp» end to end, through the real route handlers and the DB, with Meta
 * faked as a STATEFUL Graph API (subscriptions, account overrides, number registration):
 *  - switched off by default; only the client's Dueño; one connection per business (PR 1 rules);
 *  - THE GUARANTEE, as a property over every failure point: whatever fails, no number ends
 *    registered while MAI's app is subscribed without MAI's own override on the account, nothing ever
 *    calls the app's general webhook, and Gallery's numbers are never touched;
 *  - the happy path: subscribe+route → read back → register LAST → checks → «comprobada, falta envío»,
 *    then the Dueño's test send + «¿Te llegó?» → «lista para enviar»;
 *  - resume: the same account + number after an interrupted signup completes on the SAME row;
 *  - refusals: cancelled popup, expired / reused session, a number of another business, a number
 *    already registered elsewhere («requiere atención» + alert), an unconfirmed route (unsubscribe).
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
  begin: await import('../../web/app/api/whatsapp-connection/[clientId]/signup/begin/route.ts'),
  complete: await import('../../web/app/api/whatsapp-connection/[clientId]/signup/complete/route.ts'),
  cancel: await import('../../web/app/api/whatsapp-connection/[clientId]/signup/cancel/route.ts'),
  testSend: await import('../../web/app/api/whatsapp-connection/[clientId]/test-send/route.ts'),
  testConfirm: await import('../../web/app/api/whatsapp-connection/[clientId]/test-send/confirm/route.ts'),
};

// ── a stateful fake of Meta's Graph API ─────────────────────────────────────────────────────────

const APP = '1308753707747423';
const CONFIG_ID = '1465903522188679';
const OWN = 'https://mai.example/api/inbox-channels/meta';
const N8N = 'https://n8n.example/webhook/whatsapp';
const TOKEN = 'EAAG-fake-business-token-signup-0001';
const GALLERY = '1329841990217604';
type Fault =
  | 'exchange' | 'debug_person' | 'subscribe_error' | 'needs_subscribe_first' | 'override_ignored' | 'readback_down'
  | 'register_error' | 'unsubscribe_error' | 'never_connected' | 'throw_on_register' | 'number_config_refused' | 'foreign_number_override'
  | 'combined_rejected' | 'sync_135000';
interface FakeWaba { phones: string[]; subscribed: boolean; override: string | null; otherApps?: number }
interface FakePhone { registered: boolean; onBizApp: boolean; verification: string; phoneOverride: string | null }
const meta = {
  wabas: new Map<string, FakeWaba>(),
  phones: new Map<string, FakePhone>(),
  faults: new Set<Fault>(),
  calls: [] as string[],
  syncs: [] as string[],
  /** A registration while the account was NOT routed to MAI: the guarantee is broken. */
  unroutedRegistrations: [] as string[],
  reset() { this.wabas.clear(); this.phones.clear(); this.faults.clear(); this.calls.length = 0; this.syncs.length = 0; this.unroutedRegistrations.length = 0; },
};
const ids = () => String(Math.floor(1e15 + Math.random() * 8e15));
function newBusiness(opts: { registered?: boolean; extraPhones?: string[] } = {}) {
  const waba = String(Math.floor(1e11 + Math.random() * 8e11));
  const phone = ids();
  meta.wabas.set(waba, { phones: [phone, ...(opts.extraPhones ?? [])], subscribed: false, override: null });
  meta.phones.set(phone, { registered: opts.registered === true, onBizApp: false, verification: 'VERIFIED', phoneOverride: null });
  return { waba, phone };
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const graphError = (code: number, status = 400) => json({ error: { code, message: 'fake' } }, status);
const wabaOfPhone = (phone: string) => [...meta.wabas.entries()].find(([, w]) => w.phones.includes(phone))?.[1] ?? null;

const fakeMeta = (async (input: string | URL | Request, init?: RequestInit) => {
  const u = new URL(String(input instanceof Request ? input.url : input));
  const method = init?.method ?? 'GET';
  const path = u.pathname.replace(/^\/v\d+\.\d+\//, '');
  meta.calls.push(`${method} ${path}`);
  const body = typeof init?.body === 'string' && init.body.startsWith('{') ? JSON.parse(init.body) as Record<string, unknown> : null;
  if (path === 'oauth/access_token') return meta.faults.has('exchange') ? graphError(100) : json({ access_token: TOKEN, token_type: 'bearer' });
  if (path === 'debug_token') {
    return json({ data: { is_valid: true, app_id: APP, type: meta.faults.has('debug_person') ? 'USER' : 'SYSTEM_USER', expires_at: 0,
      scopes: ['whatsapp_business_management', 'whatsapp_business_messaging'],
      granular_scopes: [...meta.wabas.keys()].length ? [{ scope: 'whatsapp_business_management', target_ids: [...meta.wabas.keys()] }, { scope: 'whatsapp_business_messaging', target_ids: [...meta.wabas.keys()] }] : [] } });
  }
  const [id, edge] = path.split('/');
  const waba = meta.wabas.get(id);
  const phone = meta.phones.get(id);
  if (waba && edge === 'subscribed_apps') {
    if (method === 'GET') {
      if (meta.faults.has('readback_down')) return json({}, 503);
      const others = Array.from({ length: waba.otherApps ?? 0 }, (_, i) => ({ whatsapp_business_api_data: { id: `77700${i}`, name: 'Otra plataforma' } }));
      return json({ data: [...others, ...(waba.subscribed ? [{ whatsapp_business_api_data: { id: APP, name: 'MAI' }, ...(waba.override ? { override_callback_uri: waba.override } : {}) }] : [])] });
    }
    if (method === 'DELETE') {
      if (meta.faults.has('unsubscribe_error')) return graphError(2, 500);
      waba.subscribed = false; waba.override = null;
      return json({ success: true });
    }
    if (body?.override_callback_uri !== undefined) {
      if (meta.faults.has('subscribe_error')) return graphError(200);
      if (meta.faults.has('combined_rejected')) return graphError(100);
      if (meta.faults.has('needs_subscribe_first') && !waba.subscribed) return graphError(100);
      waba.subscribed = true;
      if (!meta.faults.has('override_ignored')) waba.override = String(body.override_callback_uri);
      return json({ success: true });
    }
    waba.subscribed = true;
    return json({ success: true });
  }
  if (waba && edge === 'phone_numbers') return json({ data: waba.phones.map((p) => ({ id: p })) });
  if (waba && edge === 'message_templates') return json({ data: [] });
  if (waba && !edge) return json({ id, name: 'Barbería Piloto' });
  if (phone && edge === 'register') {
    if (meta.faults.has('throw_on_register')) throw new Error('socket hang up');
    const w = wabaOfPhone(id)!;
    if (!(w.subscribed && w.override === OWN)) meta.unroutedRegistrations.push(id);
    if (meta.faults.has('register_error')) return graphError(133005);
    phone.registered = true;
    return json({ success: true });
  }
  if (phone && edge === 'messages') return json({ messages: [{ id: 'wamid.fake-test-1' }] });
  if (phone && edge === 'smb_app_data') {
    meta.syncs.push(`${id}:${String(body?.sync_type)}`);
    return meta.faults.has('sync_135000') ? graphError(135000) : json({ success: true, request_id: `req-${meta.syncs.length}` });
  }
  if (phone && !edge) {
    const fields = u.searchParams.get('fields') ?? '';
    const w = wabaOfPhone(id)!;
    if (fields === 'webhook_configuration') {
      if (meta.faults.has('readback_down')) return json({}, 503);
      if (meta.faults.has('number_config_refused') && !phone.registered) return graphError(100);
      if (meta.faults.has('foreign_number_override') && phone.registered) phone.phoneOverride = N8N;
      return json({ webhook_configuration: { application: N8N, ...(w.subscribed && w.override ? { whatsapp_business_account: w.override } : {}), ...(phone.phoneOverride ? { phone_number: phone.phoneOverride } : {}) }, id });
    }
    if (fields === 'is_on_biz_app') return json({ is_on_biz_app: phone.onBizApp, id });
    const live = phone.registered && !meta.faults.has('never_connected');
    return json({ id, display_phone_number: '+57 300 123 4567', verified_name: 'Barbería Piloto', quality_rating: 'UNKNOWN', messaging_limit_tier: 'TIER_250',
      platform_type: phone.registered ? 'CLOUD_API' : 'NOT_APPLICABLE', status: live ? 'CONNECTED' : 'PENDING', code_verification_status: phone.verification });
  }
  return graphError(100, 404);
}) as typeof fetch;

/** THE GUARANTEE, checked on Meta's final state and on every registration as it happened. */
function assertGuarantee(label: string) {
  assert.deepEqual(meta.unroutedRegistrations, [], `${label}: a number was registered while its account was not routed to MAI`);
  for (const [w, waba] of meta.wabas) {
    for (const p of waba.phones) {
      if (meta.phones.get(p)?.registered && waba.subscribed) assert.equal(waba.override, OWN, `${label}: ${w} delivers a registered number without MAI's route`);
    }
  }
  assert.ok(!meta.calls.some((c) => /^(POST|DELETE) \d+\/subscriptions/.test(c)), `${label}: touched the app's general webhook`);
  assert.ok(!meta.calls.some((c) => c.includes(GALLERY)), `${label}: touched Gallery's number`);
}

const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const u = new URL(String(input instanceof Request ? input.url : input));
  if (u.hostname === 'graph.facebook.com') return fakeMeta(input, init);
  if (/facebook\.com$/.test(u.hostname)) throw new Error(`unexpected Meta host ${u.hostname}`);
  return realFetch(input, init);
}) as typeof fetch;

const BASE = { META_APP_ID: APP, META_APP_SECRET: 'fake-secret-signup', META_WEBHOOK_VERIFY_TOKEN: 'fake-verify', META_GRAPH_VERSION: 'v25.0' };
const SIGNUP = { META_CHANNELS_ENABLED: 'true', META_SIGNUP_CONFIG_ID: CONFIG_ID, BETTER_AUTH_URL: 'https://mai.example' };
const savedEnv: Record<string, string | undefined> = {};
const setEnv = (vars: Record<string, string | undefined>) => {
  for (const [k, v] of Object.entries(vars)) {
    if (!(k in savedEnv)) savedEnv[k] = process.env[k];
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
};
const signupOn = () => setEnv({ ...BASE, ...SIGNUP, MAI_ENV: undefined, STAGING_META_PHONE_ALLOW: undefined });
const signupOff = () => setEnv({ ...BASE, META_CHANNELS_ENABLED: undefined, META_SIGNUP_CONFIG_ID: undefined });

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
const noSleep = async () => {};

async function newClient(name = 'Barbería Piloto'): Promise<string> {
  return (await query<{ id: string }>(`INSERT INTO clients (tenant_id, name, is_default) VALUES ($1,$2,false) RETURNING id`, [s.tenantId, `${name} ${randomUUID().slice(0, 6)}`])).rows[0].id;
}
async function accountsOf(clientId: string) {
  return (await query<{ id: string; state: string; webhook_route: string; origin: string; access_token_encrypted: string | null; registration_pin_encrypted: string | null;
    signup_registered_at: Date | null; send_verified_at: Date | null; last_verified_at: Date | null }>(
    `SELECT * FROM inbox_channel_accounts WHERE tenant_id=$1 AND client_id=$2 ORDER BY created_at`, [s.tenantId, clientId])).rows;
}
async function alertsOf(clientId: string) {
  return (await query<{ kind: string; severity: string; detail: Record<string, unknown> }>(
    `SELECT kind, severity, detail FROM ops_alerts WHERE tenant_id=$1 AND client_id=$2 AND resolved_at IS NULL ORDER BY first_at`, [s.tenantId, clientId])).rows;
}
async function sessionsOf(clientId: string) {
  return (await query<{ status: string; outcome: string | null }>(`SELECT status, outcome FROM whatsapp_signup_sessions WHERE tenant_id=$1 AND client_id=$2 ORDER BY created_at`, [s.tenantId, clientId])).rows;
}
/** One signup, called like the route does, with Meta's waits removed. */
async function signup(clientId: string, b: { waba: string; phone: string }, actor = who.owner) {
  const env = { ...process.env };
  const begun = await beginWhatsappSignup({ tenantId: s.tenantId, clientId, actorUserId: actor }, env);
  if (!begun.ok) return begun;
  return completeWhatsappSignup({ tenantId: s.tenantId, clientId, actorUserId: actor, state: begun.state, code: 'AQ-one-time-code', wabaId: b.waba, phoneNumberId: b.phone, sleep: noSleep }, env);
}

before(async () => {
  s = await seedScenario({ enableScheduling: true });
  other = await seedScenario({});
  who.agency = await seedMember(s.tenantId, { role: 'owner' });
  who.otherTenantAgency = await seedMember(other.tenantId, { role: 'owner' });
  who.owner = await seedMember(s.tenantId, { role: 'member', clientId: s.clientId, clientRole: 'owner' });
  who.owner2 = await seedMember(s.tenantId, { role: 'member', clientId: s.clientId, clientRole: 'owner' });
  who.ownerB = await seedMember(s.tenantId, { role: 'member', clientId: s.otherClientId, clientRole: 'owner' });
  who.setter = await seedMember(s.tenantId, { role: 'member', clientId: s.clientId, clientRole: 'setter' });
  const staff = randomUUID();
  await query(`INSERT INTO "user" (id, name, email, "emailVerified") VALUES ($1,'S',$2,true)`, [staff, `${staff.slice(0, 8)}@test.local`]);
  await query(`INSERT INTO tenant_members (tenant_id, user_id, role, member_client_id, client_role, scheduling_site_id, scheduling_staff_id) VALUES ($1,$2,'member',$3,'staff',$4,$5)`,
    [s.tenantId, staff, s.clientId, s.siteId, s.staffA]);
  who.staff = staff;
});

beforeEach(() => {
  meta.reset();
  signupOn();
});

after(async () => {
  globalThis.fetch = realFetch;
  setEnv(savedEnv);
  await query(`DELETE FROM ops_alerts WHERE tenant_id = ANY($1::uuid[])`, [[s.tenantId, other.tenantId]]);
  await cleanupTenant(s.tenantId);
  await cleanupTenant(other.tenantId);
  await closeDb();
});

const finishBody = (state: string, b: { waba: string; phone: string }) => ({ state, code: 'AQ-one-time-code', waba_id: b.waba, phone_number_id: b.phone });

// ── PR 1 rules, unchanged ───────────────────────────────────────────────────────────────────────

test('off by default: no button for the Dueño and every signup route is 404', async () => {
  signupOff();
  asUser(who.owner);
  const v = await call(R.view.GET, 'GET', s.clientId);
  assert.equal(v.status, 200, 'the 2.4 page still opens (base Meta variables set)');
  assert.equal(v.body.signupAvailable, false);
  assert.equal(v.body.signup, null);
  const b = newBusiness();
  assert.equal((await call(R.begin.POST, 'POST', s.clientId, {})).status, 404);
  assert.equal((await call(R.complete.POST, 'POST', s.clientId, finishBody('x', b))).status, 404);
  assert.equal((await call(R.cancel.POST, 'POST', s.clientId, { state: 'x' })).status, 404);
  assert.deepEqual(meta.calls, []);
});

test('on: the Dueño\'s view carries only the public launch values', async () => {
  asUser(who.owner);
  const v = await call(R.view.GET, 'GET', s.clientId);
  assert.equal(v.body.viewer, 'owner');
  assert.equal(v.body.signupAvailable, true);
  assert.equal(v.body.signupResume, false);
  assert.deepEqual(v.body.signup, { appId: APP, configId: CONFIG_ID, graphVersion: 'v25.0', extras: { version: 'v4', setup: {}, sessionInfoVersion: '3' } });
  assert.ok(!v.text.includes('fake-secret') && !v.text.includes('fake-verify'));
  asUser(who.agency);
  const staffView = await call(R.view.GET, 'GET', s.clientId);
  assert.equal(staffView.body.viewer, 'staff');
  assert.equal(staffView.body.signupAvailable, false, 'the staff keep the manual form');
});

test('only the client\'s Dueño: everyone else gets 404, no session 401, cross-site 403', async () => {
  const b = newBusiness();
  const routes: Array<[unknown, unknown]> = [[R.begin.POST, {}], [R.complete.POST, finishBody('x', b)], [R.cancel.POST, { state: 'x' }]];
  for (const [h, body] of routes) {
    for (const u of ['agency', 'setter', 'staff', 'ownerB', 'otherTenantAgency']) {
      asUser(who[u]);
      assert.equal((await call(h, 'POST', s.clientId, body)).status, 404, u);
    }
    asUser(null);
    assert.equal((await call(h, 'POST', s.clientId, body)).status, 401);
    asUser(who.owner);
    assert.equal((await call(h, 'POST', s.clientId, body, { crossSite: true })).status, 403);
    assert.equal((await call(h, 'POST', s.defaultClientId, body)).status, 404, 'never the default client');
  }
  assert.deepEqual(meta.calls, []);
});

test('one connection per business: any existing WhatsApp connection removes the button and refuses a session', async () => {
  asUser(who.owner);
  const acc = (await query<{ id: string }>(`INSERT INTO inbox_channel_accounts(tenant_id,client_id,kind,label,state) VALUES($1,$2,'whatsapp','WhatsApp del negocio','configuring') RETURNING id`, [s.tenantId, s.clientId])).rows[0].id;
  let v = await call(R.view.GET, 'GET', s.clientId);
  assert.equal(v.body.signupAvailable, false);
  const b = await call(R.begin.POST, 'POST', s.clientId, {});
  assert.equal(b.status, 409);
  assert.equal(b.body.code, 'has_connection');
  await query(`DELETE FROM inbox_channel_accounts WHERE id=$1`, [acc]);
  // today's template connection (WA-1), the way Gallery is connected.
  await query(`INSERT INTO whatsapp_meta_connections(tenant_id,client_id,waba_id,access_token_encrypted,token_hint) VALUES($1,$2,'987654321012','sealed-elsewhere','WXYZ')`, [s.tenantId, s.clientId]);
  v = await call(R.view.GET, 'GET', s.clientId);
  assert.equal(v.body.signupAvailable, false);
  assert.equal((await call(R.begin.POST, 'POST', s.clientId, {})).status, 409);
  await query(`DELETE FROM whatsapp_meta_connections WHERE tenant_id=$1 AND client_id=$2`, [s.tenantId, s.clientId]);
  v = await call(R.view.GET, 'GET', s.clientId);
  assert.equal(v.body.signupAvailable, true);
  assert.deepEqual(meta.calls, []);
});

// ── the session: single use, bound, expiring ────────────────────────────────────────────────────

test('sessions: another person\'s, a forged, an expired or a reused one is refused; a cancelled popup leaves nothing', async () => {
  const b = newBusiness();
  asUser(who.owner2);
  const theirs = (await call(R.begin.POST, 'POST', s.clientId, {})).body.state as string;
  asUser(who.owner);
  assert.equal((await call(R.complete.POST, 'POST', s.clientId, finishBody(theirs, b))).body.code, 'invalid_input', 'another Dueño of the same business');
  assert.equal((await call(R.complete.POST, 'POST', s.clientId, finishBody('forged', b))).body.code, 'invalid_input');
  // A state whose session row does not exist (sealed by this server, never begun).
  const ghost = sealSignupState({ tenantId: s.tenantId, clientId: s.clientId, actorUserId: who.owner, sessionId: randomUUID(), nonce: 'n'.repeat(32), expiresAt: new Date(Date.now() + 60_000) });
  assert.equal((await call(R.complete.POST, 'POST', s.clientId, finishBody(ghost, b))).body.code, 'session_used');
  const expired = sealSignupState({ tenantId: s.tenantId, clientId: s.clientId, actorUserId: who.owner, sessionId: randomUUID(), nonce: 'n'.repeat(32), expiresAt: new Date(Date.now() - 1000) });
  const e = await call(R.complete.POST, 'POST', s.clientId, finishBody(expired, b));
  assert.deepEqual([e.status, e.body.code], [422, 'session_expired']);
  // Cancelled popup: the session closes, nothing on Meta, no row.
  const c = (await call(R.begin.POST, 'POST', s.clientId, {})).body.state as string;
  assert.equal((await call(R.cancel.POST, 'POST', s.clientId, { state: c })).status, 200);
  assert.equal((await call(R.complete.POST, 'POST', s.clientId, finishBody(c, b))).body.code, 'session_used', 'a cancelled session cannot finish');
  assert.deepEqual(meta.calls, []);
  assert.equal((await accountsOf(s.clientId)).length, 0);
  // The DB-side expiry: a row past its time is refused even with a fresh-looking state.
  const begun = (await call(R.begin.POST, 'POST', s.clientId, {})).body.state as string;
  await query(`UPDATE whatsapp_signup_sessions SET expires_at = now() - interval '1 second' WHERE tenant_id=$1 AND client_id=$2 AND status='open'`, [s.tenantId, s.clientId]);
  assert.equal((await call(R.complete.POST, 'POST', s.clientId, finishBody(begun, b))).body.code, 'session_expired');
  assert.deepEqual(meta.calls, []);
});

// ── the happy path, through the routes ─────────────────────────────────────────────────────────

test('happy path: routed to MAI before the number is registered, then checked; the Dueño tests and confirms → «lista para enviar»', async () => {
  const clientId = s.clientId;
  const b = newBusiness();
  asUser(who.owner);
  const begun = await call(R.begin.POST, 'POST', clientId, {});
  const done = await call(R.complete.POST, 'POST', clientId, finishBody(begun.body.state, b));
  assert.equal(done.status, 200, done.text);
  assert.equal(done.body.connection.phase, 'setting_up');
  assert.equal(done.body.connection.nextStep, 'test_send');
  assert.equal(done.body.connection.coexistence, null, 'a new number: no app, no earlier chats');
  assert.ok(!/token|waba|EAAG/i.test(done.text), 'owner view only');
  assertGuarantee('happy');
  const writes = meta.calls.filter((c) => !c.startsWith('GET'));
  assert.deepEqual(writes, ['POST oauth/access_token', `POST ${b.waba}/subscribed_apps`, `POST ${b.phone}/register`], 'subscribe+route first, register LAST, nothing else');
  const [row] = await accountsOf(clientId);
  assert.deepEqual([row.origin, row.state, row.webhook_route], ['embedded_signup', 'verification_pending', 'waba_override']);
  assert.ok(row.signup_registered_at && row.last_verified_at);
  assert.equal(decrypt(row.access_token_encrypted!), TOKEN);
  assert.match(decrypt(row.registration_pin_encrypted!), /^\d{6}$/);
  assert.deepEqual((await sessionsOf(clientId)).at(-1), { status: 'done', outcome: 'checked' }, 'the session closed as done');
  assert.deepEqual(await alertsOf(clientId), []);

  // The entry watcher sees the new route as EXPECTED (number + account), and would flag it removed.
  const watch = async () => (await runEntryWatcherOnce({ env: { ...process.env }, fetcher: fakeMeta })).findings.filter((f) => f.accountId === row.id);
  assert.deepEqual((await watch()).map((f) => [f.scope, f.status, f.reason]), [['phone_override', 'ok', null], ['waba_subscription', 'ok', null]]);
  meta.wabas.get(b.waba)!.override = null;
  assert.deepEqual((await watch()).map((f) => f.reason), ['waba_override_removed', 'waba_override_removed']);
  meta.wabas.get(b.waba)!.override = OWN;
  assert.deepEqual((await watch()).map((f) => f.status), ['ok', 'ok']);
  await query(`DELETE FROM ops_alerts WHERE tenant_id=$1 AND client_id=$2`, [s.tenantId, clientId]);
  await query(`DELETE FROM entry_watch_state WHERE account_id=$1`, [row.id]);

  // saas-ES: no approved template and that phone never wrote → nothing is sent; the Dueño is told to
  // write «hola» first (a text would only fail with Meta's 131047).
  const sendsBefore = meta.calls.filter((c) => c.endsWith('/messages')).length;
  const early = await call(R.testSend.POST, 'POST', clientId, { account_id: row.id, to: '573001234567' });
  assert.equal(early.status, 200, early.text);
  assert.equal(early.body.outcome, 'needs_hello');
  assert.equal(early.body.reason, 'Primero escríbele "hola" a tu número desde este celular, y después pulsa Enviar prueba');
  assert.equal(meta.calls.filter((c) => c.endsWith('/messages')).length, sendsBefore, 'nothing reached Meta');
  const note = (await query<{ code: string; ok: boolean }>(`SELECT code, ok FROM inbox_channel_connection_log WHERE id=$1`, [early.body.log_id])).rows[0];
  assert.deepEqual(note, { code: 'needs_hello', ok: false }, 'MAI staff see it in the history');
  await seedRecentInbound(s.tenantId, clientId, row.id, '573001234567'); // the Dueño writes «hola»

  // The Dueño's test send (MAI chooses the message) and «¿Te llegó?».
  const sent = await call(R.testSend.POST, 'POST', clientId, { account_id: row.id, to: '573001234567', kind: 'whatever' });
  assert.equal(sent.status, 200, sent.text);
  assert.equal(sent.body.outcome, 'accepted');
  assert.ok(!/Meta aceptó|token|plantilla/i.test(sent.body.reason), 'owner words');
  assert.equal(sent.body.connection.nextStep, 'test_send');
  assert.ok(!('tokenHint' in sent.body.connection), 'the Dueño gets the owner view');
  const ok = await call(R.testConfirm.POST, 'POST', clientId, { account_id: row.id, log_id: sent.body.log_id, received: true });
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.body.connection.nextStep, 'mai_activation');
  assert.ok((await accountsOf(clientId))[0].send_verified_at, '«lista para enviar»');
  // Afterwards the button is gone: one connection per business.
  const v = await call(R.view.GET, 'GET', clientId);
  assert.equal(v.body.signupAvailable, false);
  await query(`DELETE FROM inbox_channel_accounts WHERE tenant_id=$1 AND client_id=$2`, [s.tenantId, clientId]);
});

// ── THE GUARANTEE over every failure point ─────────────────────────────────────────────────────

const FAILURES: Array<{ fault: Fault; outcome: string; row: 'none' | 'attention'; route: 'app' | 'waba_override' | null; registered: boolean; subscribed: boolean }> = [
  { fault: 'exchange', outcome: 'code_rejected', row: 'none', route: null, registered: false, subscribed: false },
  { fault: 'debug_person', outcome: 'permissions_missing', row: 'none', route: null, registered: false, subscribed: false },
  { fault: 'subscribe_error', outcome: 'route_unconfirmed', row: 'attention', route: 'app', registered: false, subscribed: false },
  { fault: 'override_ignored', outcome: 'route_unconfirmed', row: 'attention', route: 'app', registered: false, subscribed: false },
  { fault: 'readback_down', outcome: 'meta_unreachable', row: 'none', route: null, registered: false, subscribed: false },
  { fault: 'register_error', outcome: 'register_failed', row: 'attention', route: 'waba_override', registered: false, subscribed: true },
  { fault: 'never_connected', outcome: 'checks_failed', row: 'attention', route: 'waba_override', registered: true, subscribed: true },
];

for (const f of FAILURES) {
  test(`failure «${f.fault}»: ${f.outcome}; the guarantee holds`, async () => {
    const clientId = await newClient();
    const b = newBusiness();
    meta.faults.add(f.fault);
    const r = await signup(clientId, b);
    assert.equal(r.ok, false);
    assert.equal(!r.ok && r.code, f.outcome);
    assert.equal(!r.ok && r.error, FINISH_COPY[f.outcome]);
    assertGuarantee(f.fault);
    const w = meta.wabas.get(b.waba)!;
    assert.equal(w.subscribed, f.subscribed, 'subscribed');
    assert.equal(meta.phones.get(b.phone)!.registered, f.registered, 'registered');
    const rows = await accountsOf(clientId);
    if (f.row === 'none') assert.equal(rows.length, 0);
    else {
      assert.equal(rows.length, 1);
      assert.deepEqual([rows[0].state, rows[0].webhook_route], [f.row, f.route]);
      assert.deepEqual((await alertsOf(clientId)).map((a) => [a.kind, a.severity]), [['signup_attention', 'critical']]);
    }
    if (f.route === 'app' && f.row === 'attention') assert.equal(rows[0].access_token_encrypted, null, 'unsubscribed confirmed → no token kept, nothing to watch');
    assert.deepEqual((await sessionsOf(clientId)).map((x) => x.status), ['failed']);
  });
}

test('Meta asks to subscribe first (error 100): a plain subscribe, then the route — still confirmed before registering', async () => {
  const clientId = await newClient();
  const b = newBusiness();
  meta.faults.add('needs_subscribe_first');
  const r = await signup(clientId, b);
  assert.equal(r.ok, true, JSON.stringify(r));
  assertGuarantee('subscribe-first');
  assert.deepEqual(meta.calls.filter((c) => !c.startsWith('GET')), [
    'POST oauth/access_token', `POST ${b.waba}/subscribed_apps`, `POST ${b.waba}/subscribed_apps`, `POST ${b.waba}/subscribed_apps`, `POST ${b.phone}/register`,
  ]);
});

test('Meta refuses the number\'s webhook_configuration before registration: the exact account override decides; still routed before registering', async () => {
  const clientId = await newClient();
  const b = newBusiness();
  meta.faults.add('number_config_refused');
  const r = await signup(clientId, b);
  assert.equal(r.ok, true, JSON.stringify(r));
  assertGuarantee('number_config_refused');
});

test('a foreign number-level route appears right after registering: undone (unsubscribed), «requiere atención», alert', async () => {
  const clientId = await newClient();
  const b = newBusiness();
  meta.faults.add('foreign_number_override');
  const r = await signup(clientId, b);
  assert.equal(!r.ok && r.code, 'route_unconfirmed');
  assert.equal(meta.wabas.get(b.waba)!.subscribed, false, 'MAI\'s app left this new account');
  assertGuarantee('foreign_number_override');
  const [row] = await accountsOf(clientId);
  assert.deepEqual([row.state, row.webhook_route], ['attention', 'app']);
  assert.deepEqual((await alertsOf(clientId)).map((a) => a.kind), ['signup_attention']);
});

test('the unsubscribe itself fails: «requiere atención», the token is KEPT so the watcher watches the account, and the number stays unregistered', async () => {
  const clientId = await newClient();
  const b = newBusiness();
  meta.faults.add('override_ignored');
  meta.faults.add('unsubscribe_error');
  const r = await signup(clientId, b);
  assert.equal(!r.ok && r.code, 'route_unconfirmed');
  assertGuarantee('unsubscribe_error');
  assert.equal(meta.phones.get(b.phone)!.registered, false);
  const [row] = await accountsOf(clientId);
  assert.deepEqual([row.state, row.webhook_route], ['attention', 'app']);
  assert.ok(row.access_token_encrypted, 'kept: the watcher sees the account still subscribed');
  assert.equal((await alertsOf(clientId))[0].detail.unsubscribed, false);
});

test('a crash mid-registration is caught: the route was confirmed, so the row is «requiere atención» with its route, and the session failed', async () => {
  const clientId = await newClient();
  const b = newBusiness();
  meta.faults.add('throw_on_register');
  // graph.ts turns a thrown fetch into kind 'network' → register_failed (no exception escapes).
  const r = await signup(clientId, b);
  assert.equal(!r.ok && r.code, 'register_failed');
  assertGuarantee('throw_on_register');
  const [row] = await accountsOf(clientId);
  assert.deepEqual([row.state, row.webhook_route], ['attention', 'waba_override']);
});

// ── resume: the same account + number completes on the SAME connection ──────────────────────────

test('resume: after an interrupted signup, the same account + number completes on the same row (no duplicate, same PIN)', async () => {
  const clientId = await newClient();
  const b = newBusiness();
  meta.faults.add('register_error');
  assert.equal((await signup(clientId, b) as { code: string }).code, 'register_failed');
  const [first] = await accountsOf(clientId);
  const pin = decrypt(first.registration_pin_encrypted!);

  // The view offers to finish it.
  asUser(who.agency);
  meta.faults.clear();
  const r = await signup(clientId, b);
  assert.equal(r.ok, true, JSON.stringify(r));
  const rows = await accountsOf(clientId);
  assert.equal(rows.length, 1, 'no duplicate');
  assert.equal(rows[0].id, first.id, 'the same connection');
  assert.equal(decrypt(rows[0].registration_pin_encrypted!), pin, 'the same PIN');
  assert.deepEqual([rows[0].state, rows[0].webhook_route], ['verification_pending', 'waba_override']);
  assertGuarantee('resume');
  assert.deepEqual((await sessionsOf(clientId)).map((x) => x.status), ['failed', 'done']);
});

test('resume after the number was registered but the browser closed before the checks: no second registration', async () => {
  const clientId = await newClient();
  const b = newBusiness();
  meta.faults.add('never_connected');
  assert.equal((await signup(clientId, b) as { code: string }).code, 'checks_failed');
  meta.faults.clear();
  meta.calls.length = 0;
  const r = await signup(clientId, b);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.ok(!meta.calls.some((c) => c.endsWith('/register')), 'already registered by MAI: not registered again');
  assert.equal((await accountsOf(clientId)).length, 1);
});

test('the Dueño\'s page offers «Volver a conectar» for an unfinished signup; a DIFFERENT number is refused while one is pending', async () => {
  const b = newBusiness();
  meta.faults.add('register_error');
  assert.equal((await signup(s.clientId, b) as { code: string }).code, 'register_failed');
  meta.faults.clear();
  asUser(who.owner);
  const v = await call(R.view.GET, 'GET', s.clientId);
  assert.equal(v.body.signupAvailable, true);
  assert.equal(v.body.signupResume, true);
  assert.equal(v.body.connections[0].phase, 'attention');
  assert.equal(v.body.connections[0].attention.title, 'La conexión de tu WhatsApp quedó en pausa');
  const other2 = newBusiness();
  const r = await signup(s.clientId, other2);
  assert.equal(!r.ok && r.code, 'other_pending');
  assert.equal((await accountsOf(s.clientId)).length, 1);
  await query(`DELETE FROM inbox_channel_accounts WHERE tenant_id=$1 AND client_id=$2`, [s.tenantId, s.clientId]);
});

// ── refusals before any write to Meta ──────────────────────────────────────────────────────────

test('a number already registered elsewhere: «requiere atención» + alert, and NOTHING written to Meta (operator decision 1)', async () => {
  const clientId = await newClient();
  const b = newBusiness({ registered: true });
  const r = await signup(clientId, b);
  assert.equal(!r.ok && r.code, 'number_registered');
  assert.deepEqual(meta.calls.filter((c) => !c.startsWith('GET')), ['POST oauth/access_token'], 'only the code exchange');
  const [row] = await accountsOf(clientId);
  assert.deepEqual([row.state, row.access_token_encrypted], ['attention', null]);
  assert.deepEqual((await alertsOf(clientId)).map((a) => a.kind), ['signup_attention']);
});

test('a number or an account another business holds, Gallery\'s numbers, coexistence: refused before any write', async () => {
  // (a) the number is another business's in MAI.
  const b = newBusiness();
  await query(`INSERT INTO inbox_channel_accounts(tenant_id,client_id,kind,transport,label,state,external_account_id,origin) VALUES($1,$2,'whatsapp','meta','Otro','verification_pending',$3,'manual')`, [s.tenantId, s.otherClientId, b.phone]);
  const c1 = await newClient();
  assert.equal((await signup(c1, b) as { code: string }).code, 'number_taken');
  // (b) another number of the same ACCOUNT is another business's (a WABA override would move it).
  const shared = ids();
  const b2 = newBusiness({ extraPhones: [shared] });
  await query(`INSERT INTO inbox_channel_accounts(tenant_id,client_id,kind,transport,label,state,external_account_id,origin) VALUES($1,$2,'whatsapp','meta','Otro','verification_pending',$3,'manual')`, [s.tenantId, s.otherClientId, shared]);
  const c2 = await newClient();
  assert.equal((await signup(c2, b2) as { code: string }).code, 'account_taken');
  // (c) Gallery's number, chosen directly or sitting in the chosen account.
  const c3 = await newClient();
  assert.equal((await signup(c3, { waba: '111122223333', phone: GALLERY }) as { code: string }).code, 'protected_number');
  meta.phones.set(GALLERY, { registered: true, onBizApp: false, verification: 'VERIFIED', phoneOverride: null });
  const b4 = newBusiness({ extraPhones: [GALLERY] });
  assert.equal((await signup(c3, b4) as { code: string }).code, 'protected_number');
  // (d) a coexistence number.
  const b5 = newBusiness();
  meta.phones.get(b5.phone)!.onBizApp = true;
  const c5 = await newClient();
  assert.equal((await signup(c5, b5) as { code: string }).code, 'coexistence');
  assert.deepEqual(meta.calls.filter((c) => !c.startsWith('GET') && c !== 'POST oauth/access_token'), [], 'no write to Meta in any refusal');
  for (const c of [c1, c2, c3, c5]) assert.equal((await accountsOf(c)).length, 0, 'no row');
  await query(`DELETE FROM inbox_channel_accounts WHERE tenant_id=$1 AND client_id=$2`, [s.tenantId, s.otherClientId]);
});

test('an account MAI\'s app already routes somewhere else is refused; no known MAI entry → refused before Meta', async () => {
  const b = newBusiness();
  Object.assign(meta.wabas.get(b.waba)!, { subscribed: true, override: 'https://elsewhere.example/hook' });
  const c1 = await newClient();
  assert.equal((await signup(c1, b) as { code: string }).code, 'account_routed_elsewhere');
  assert.equal(meta.wabas.get(b.waba)!.override, 'https://elsewhere.example/hook', 'left exactly as it was');
  assert.deepEqual(meta.calls.filter((c) => !c.startsWith('GET') && c !== 'POST oauth/access_token'), []);
  meta.calls.length = 0;
  setEnv({ BETTER_AUTH_URL: 'http://not-https.example' });
  const c2 = await newClient();
  const r = await signup(c2, newBusiness());
  assert.equal(r.ok, false);
  assert.ok(!r.ok && (r.code === 'entry_unknown' || r.code === 'signup_not_enabled'), r.ok ? '' : r.code);
  assert.deepEqual(meta.calls, []);
});

test('staging: a number outside STAGING_META_PHONE_ALLOW is blocked before ANY call to Meta', async () => {
  setEnv({ MAI_ENV: 'staging', STAGING_META_PHONE_ALLOW: '1079483095237963' });
  const c = await newClient();
  const b = newBusiness();
  const warn = mock.method(logger, 'warn');
  let r;
  try {
    r = await signup(c, b);
  } finally {
    warn.mock.restore();
  }
  assert.equal(!r.ok && r.code, 'staging_blocked');
  assert.deepEqual(meta.calls, []);
  // Nothing else records which number it was: Web's log says it, ids only, so MAI staff can add it
  // to the allow list and the owner repeats the signup with the same account and number.
  const notes = warn.mock.calls.map((x) => x.arguments[0] as Record<string, unknown>).filter((o) => o?.event === 'signup_staging_blocked');
  assert.deepEqual(notes, [{ event: 'signup_staging_blocked', clientId: c, wabaId: b.waba, phoneNumberId: b.phone }]);
  const logged = JSON.stringify(warn.mock.calls.map((x) => x.arguments));
  assert.ok(!logged.includes('AQ-one-time-code') && !logged.includes('state'), 'never the code or the session state');
});

test('two finishes of the same business at once: one runs, the other is told to wait', async () => {
  const clientId = await newClient();
  const b = newBusiness();
  const env = { ...process.env };
  const one = await beginWhatsappSignup({ tenantId: s.tenantId, clientId, actorUserId: who.owner }, env);
  const two = await beginWhatsappSignup({ tenantId: s.tenantId, clientId, actorUserId: who.owner }, env);
  assert.ok(one.ok && two.ok);
  const run = (st: string) => completeWhatsappSignup({ tenantId: s.tenantId, clientId, actorUserId: who.owner, state: st, code: 'c', wabaId: b.waba, phoneNumberId: b.phone, sleep: noSleep }, env);
  const [r1, r2] = await Promise.all([run(one.ok ? one.state : ''), run(two.ok ? two.state : '')]);
  const codes = [r1, r2].map((r) => (r.ok ? 'ok' : r.code)).sort();
  assert.ok(codes.includes('ok'), JSON.stringify(codes));
  assert.ok(codes.includes('in_progress') || codes.includes('has_connection') || codes.includes('ok'), JSON.stringify(codes));
  assert.equal((await accountsOf(clientId)).length, 1, 'never two connections');
  assertGuarantee('concurrent');
});

// ── saas-ES PR 3b: coexistence («Conectar el WhatsApp Business que ya uso») ──────────────────────

/** A business whose number is live in the WhatsApp Business app on the phone and on Meta's cloud. */
function newAppBusiness(opts: { extraPhones?: string[]; otherApps?: number } = {}) {
  const b = newBusiness({ registered: true, extraPhones: opts.extraPhones });
  meta.phones.get(b.phone)!.onBizApp = true;
  if (opts.otherApps) meta.wabas.get(b.waba)!.otherApps = opts.otherApps;
  return b;
}
const APP_EVENT = 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING';
async function coexSignup(clientId: string, b: { waba: string; phone: string | null }, opts: { event?: string; path?: 'coexistence' | 'new_number' } = {}) {
  const env = { ...process.env };
  const begun = await beginWhatsappSignup({ tenantId: s.tenantId, clientId, actorUserId: who.owner, path: opts.path ?? 'coexistence' }, env);
  if (!begun.ok) return begun;
  return completeWhatsappSignup({
    tenantId: s.tenantId, clientId, actorUserId: who.owner, state: begun.state, code: 'AQ-one-time-code', wabaId: b.waba, phoneNumberId: b.phone,
    log: { event: opts.event ?? APP_EVENT, finishToCompleteMs: 850 }, sleep: noSleep,
  }, env);
}
const writesTo = () => meta.calls.filter((c) => !c.startsWith('GET'));

test('coexistence: the popup names only the account; routed to MAI in the step after the code exchange, NO /register, sync asked once', async () => {
  const clientId = s.clientId; // the Dueño's own business (the routes are owner-only)
  await query(`DELETE FROM inbox_channel_accounts WHERE tenant_id=$1 AND client_id=$2`, [s.tenantId, clientId]);
  await query(`DELETE FROM whatsapp_signup_sessions WHERE tenant_id=$1 AND client_id=$2`, [s.tenantId, clientId]);
  await query(`DELETE FROM ops_alerts WHERE tenant_id=$1 AND client_id=$2`, [s.tenantId, clientId]);
  const b = newAppBusiness();
  asUser(who.owner);
  const begun = await call(R.begin.POST, 'POST', clientId, { path: 'coexistence' });
  assert.equal(begun.status, 200, begun.text);
  assert.equal(begun.body.launch.extras.featureType, 'whatsapp_business_app_onboarding', 'Meta opens on the Business-app path');
  const done = await call(R.complete.POST, 'POST', clientId, {
    state: begun.body.state, code: 'AQ-one-time-code', waba_id: b.waba, phone_number_id: null, log: { event: APP_EVENT, finishToCompleteMs: 1200 },
  });
  assert.equal(done.status, 200, done.text);
  assert.equal(done.body.connection.nextStep, 'test_send');
  assert.deepEqual(done.body.connection.coexistence, { history: 'importing' }, 'the owner sees the earlier chats coming (saas-ES 3c)');
  assertGuarantee('coexistence');
  assert.deepEqual(writesTo(), [
    'POST oauth/access_token', `POST ${b.waba}/subscribed_apps`, `POST ${b.phone}/smb_app_data`, `POST ${b.phone}/smb_app_data`,
  ], 'the combined subscribe+route right after the exchange; never /register; contacts then history');
  assert.deepEqual(meta.syncs, [`${b.phone}:smb_app_state_sync`, `${b.phone}:history`]);
  const w = meta.wabas.get(b.waba)!;
  assert.deepEqual([w.subscribed, w.override], [true, OWN]);

  const [row] = await accountsOf(clientId);
  const full = (await query<{ connection_type: string; external_account_id: string }>(`SELECT connection_type, external_account_id FROM inbox_channel_accounts WHERE id=$1`, [row.id])).rows[0];
  assert.deepEqual([full.connection_type, full.external_account_id, row.webhook_route, row.state], ['coexistence', b.phone, 'waba_override', 'verification_pending']);
  assert.equal(row.registration_pin_encrypted, null, 'no PIN: MAI never registers a coexistence number');
  const coex = (await query<{ contacts_state: string; history_state: string; contacts_request_id: string }>(`SELECT * FROM inbox_channel_coexistence WHERE account_id=$1`, [row.id])).rows[0];
  assert.deepEqual([coex.contacts_state, coex.history_state, coex.contacts_request_id], ['requested', 'requested', 'req-1']);

  // Session logging + the measured gap.
  const sess = (await query<{ path: string; meta_event: string; finish_to_complete_ms: number; status: string }>(
    `SELECT path, meta_event, finish_to_complete_ms, status FROM whatsapp_signup_sessions WHERE tenant_id=$1 AND client_id=$2`, [s.tenantId, clientId])).rows[0];
  assert.deepEqual(sess, { path: 'coexistence', meta_event: APP_EVENT, finish_to_complete_ms: 1200, status: 'done' });
  const logs = (await query<{ code: string; ok: boolean; detail: Record<string, unknown> }>(
    `SELECT code, ok, detail FROM inbox_channel_connection_log WHERE account_id=$1 AND source='signup' ORDER BY created_at, id`, [row.id])).rows;
  assert.deepEqual(logs.find((l) => l.code === 'signup_subscribe_combined')?.ok, true, 'whether Meta took the combined call is recorded');
  const gap = logs.find((l) => l.code === 'signup_route_confirmed')?.detail.gap as Record<string, number>;
  assert.equal(gap.finishToCompleteMs, 1200);
  for (const k of ['completeToExchangeMs', 'exchangeToRouteMs', 'completeToRouteMs']) assert.equal(typeof gap[k], 'number', k);
  assert.ok(logs.some((l) => l.code === 'coexistence_sync_requested'));
  assert.deepEqual(await alertsOf(clientId), []);

  // The checks know it is coexistence: a re-check passes (it would fail an «api_only» number on the app).
  asUser(who.agency);
  const recheck = await call((await import('../../web/app/api/whatsapp-connection/[clientId]/check/route.ts')).POST, 'POST', clientId, { account_id: row.id });
  assert.equal(recheck.body.passed, true, recheck.text);
  const after = (await query<{ connection_type: string }>(`SELECT connection_type FROM inbox_channel_accounts WHERE id=$1`, [row.id])).rows[0];
  assert.equal(after.connection_type, 'coexistence', 'a re-check keeps the type');
  await query(`DELETE FROM ops_alerts WHERE tenant_id=$1 AND client_id=$2`, [s.tenantId, clientId]);
  await query(`DELETE FROM inbox_channel_accounts WHERE tenant_id=$1 AND client_id=$2`, [s.tenantId, clientId]);
});

test('coexistence: Meta rejects the combined call → stopped (no plain subscribe), undone, «requiere atención» + alert', async () => {
  const clientId = await newClient();
  const b = newAppBusiness();
  meta.faults.add('combined_rejected');
  const r = await coexSignup(clientId, b);
  assert.equal(!r.ok && r.code, 'route_rejected');
  assert.equal(!r.ok && r.error, FINISH_COPY.route_rejected);
  assert.deepEqual(writesTo(), ['POST oauth/access_token', `POST ${b.waba}/subscribed_apps`, `DELETE ${b.waba}/subscribed_apps`],
    'one combined try, never the plain subscribe that would send the live number to the general webhook');
  assert.equal(meta.wabas.get(b.waba)!.subscribed, false);
  assert.deepEqual(meta.syncs, []);
  const rows = await accountsOf(clientId);
  assert.deepEqual([rows[0].state, rows[0].webhook_route], ['attention', 'app']);
  assert.deepEqual((await alertsOf(clientId)).map((a) => [a.kind, a.detail.outcome]), [['signup_attention', 'route_rejected']]);
});

test('coexistence: the four conditions — each failing one refuses before any write to Meta', async () => {
  const refusals: Array<[string, () => Promise<unknown>, string]> = [];
  // 4a. another platform's app on the account.
  const b1 = newAppBusiness({ otherApps: 1 });
  refusals.push(['other app', () => newClient().then((c) => coexSignup(c, b1)), 'other_platform']);
  // 4b. another registered number on the account that is not this business's.
  const extra = ids();
  const b2 = newAppBusiness({ extraPhones: [extra] });
  meta.phones.set(extra, { registered: true, onBizApp: false, verification: 'VERIFIED', phoneOverride: null });
  refusals.push(['other registered number', () => newClient().then((c) => coexSignup(c, b2)), 'other_platform']);
  // 2. the popup did not end with Meta's Business-app event.
  const b3 = newAppBusiness();
  refusals.push(['no app event', () => newClient().then((c) => coexSignup(c, b3, { event: 'FINISH' })), 'coexistence_event_missing']);
  // 3. on the app but not (yet) on Meta's cloud.
  const b4 = newAppBusiness();
  meta.phones.get(b4.phone)!.registered = false;
  refusals.push(['not on the cloud', () => newClient().then((c) => coexSignup(c, b4)), 'coexistence_not_ready']);
  // 1. the owner chose «número nuevo» and the number is on the app: its own words.
  const b5 = newAppBusiness();
  refusals.push(['wrong path', () => newClient().then((c) => coexSignup(c, b5, { path: 'new_number', event: 'FINISH' })), 'coexistence']);
  for (const [name, run, code] of refusals) {
    const r = await run() as { ok: boolean; code?: string; error?: string };
    assert.equal(r.code, code, name);
    assert.equal(r.error, FINISH_COPY[code], name);
  }
  assert.equal(FINISH_COPY.other_platform, 'Tu WhatsApp está conectado a otra plataforma. Desconéctalo de ahí y vuelve a intentarlo.');
  assert.deepEqual(meta.calls.filter((c) => !c.startsWith('GET') && c !== 'POST oauth/access_token'), [], 'no write to Meta in any refusal');
  assert.deepEqual(meta.syncs, []);
});

test('coexistence: chose the app but the number is not on it → the new-number rules (a registered number is refused as today)', async () => {
  const clientId = await newClient();
  const b = newBusiness({ registered: true });
  const r = await coexSignup(clientId, b);
  assert.equal(!r.ok && r.code, 'number_registered');
  assert.deepEqual(writesTo(), ['POST oauth/access_token']);
  assert.deepEqual((await alertsOf(clientId)).map((a) => a.kind), ['signup_attention']);
});

test('coexistence: without the number, several numbers → the one on the app; two on the app → never a guess', async () => {
  const one = ids();
  const b = newAppBusiness({ extraPhones: [one] });
  meta.phones.set(one, { registered: false, onBizApp: false, verification: 'VERIFIED', phoneOverride: null });
  const c1 = await newClient();
  const r = await coexSignup(c1, { waba: b.waba, phone: null });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal((await query<{ external_account_id: string }>(`SELECT external_account_id FROM inbox_channel_accounts WHERE client_id=$1`, [c1])).rows[0].external_account_id, b.phone);

  const two = ids();
  const b2 = newAppBusiness({ extraPhones: [two] });
  meta.phones.set(two, { registered: false, onBizApp: true, verification: 'VERIFIED', phoneOverride: null });
  const c2 = await newClient();
  const r2 = await coexSignup(c2, { waba: b2.waba, phone: null });
  assert.equal(!r2.ok && r2.code, 'number_ambiguous');
  // A missing number is accepted only on a coexistence session.
  const c3 = await newClient();
  const r3 = await coexSignup(c3, { waba: b2.waba, phone: null }, { path: 'new_number', event: 'FINISH' });
  assert.equal(!r3.ok && r3.code, 'invalid_input');
});

test('coexistence: a 135000 on the sync request is «done, unconfirmed», with its code kept for the MAI team', async () => {
  const clientId = await newClient();
  const b = newAppBusiness();
  meta.faults.add('sync_135000');
  const r = await coexSignup(clientId, b);
  assert.equal(r.ok, true, JSON.stringify(r));
  const coex = (await query<{ contacts_state: string; history_state: string; contacts_error_code: number; history_error_code: number; issue: string }>(
    `SELECT c.* FROM inbox_channel_coexistence c JOIN inbox_channel_accounts a ON a.id=c.account_id WHERE a.client_id=$1`, [clientId])).rows[0];
  assert.deepEqual([coex.contacts_state, coex.history_state, coex.contacts_error_code, coex.history_error_code], ['unconfirmed', 'unconfirmed', 135000, 135000]);
  assert.ok(coex.issue, 'visible to the MAI team');
});
