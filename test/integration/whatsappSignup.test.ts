import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { resolve as resolvePath } from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, before, beforeEach, mock, test } from 'node:test';
import { query } from '../../src/db/client.js';
import { sealSignupState, SIGNUP_SESSION_MS } from '../../src/connections/signup.js';
import { cleanupTenant, closeDb, seedMember, seedScenario, type Scenario } from './fixtures.js';

/**
 * saas-ES PR 1 — «Conectar WhatsApp» through the real route handlers and the DB:
 *  - switched off by default: the Dueño's view has no signup and every signup route is 404;
 *  - switched on: the Dueño's view carries the public launch values; begin opens a session;
 *    complete validates it and answers «todavía no disponible» without ANY call to Meta and without
 *    writing a single row (no channel account, no connection log);
 *  - only the client's Dueño: MAI staff, Recepción, Profesional, another client's Dueño and another
 *    tenant get 404; no session 401; cross-site 403;
 *  - one connection per business: a business with any WhatsApp connection (including today's
 *    template connection, like Gallery) gets no button and no session (409);
 *  - an expired session, or another person's session, is refused.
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
};

// Any call to Meta fails the suite: PR 1 must never reach graph.facebook.com.
const realFetch = globalThis.fetch;
const metaCalls: string[] = [];
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const u = new URL(String(input instanceof Request ? input.url : input));
  if (/facebook\.com$/.test(u.hostname)) { metaCalls.push(`${init?.method ?? 'GET'} ${u.pathname}`); return new Response('{}', { status: 500 }); }
  return realFetch(input, init);
}) as typeof fetch;

const APP = '1308753707747423';
const CONFIG_ID = '1465903522188679';
const BASE = { META_APP_ID: APP, META_APP_SECRET: 'fake-secret-signup', META_WEBHOOK_VERIFY_TOKEN: 'fake-verify', META_GRAPH_VERSION: 'v25.0' };
const SIGNUP = { META_CHANNELS_ENABLED: 'true', META_SIGNUP_CONFIG_ID: CONFIG_ID, BETTER_AUTH_URL: 'https://mai.example' };
const savedEnv: Record<string, string | undefined> = {};
const setEnv = (vars: Record<string, string | undefined>) => {
  for (const [k, v] of Object.entries(vars)) {
    if (!(k in savedEnv)) savedEnv[k] = process.env[k];
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
};
const signupOn = () => setEnv({ ...BASE, ...SIGNUP });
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
const WABA = '102030405060';
const PHONE = String(Math.floor(1e15 + Math.random() * 8e15));
const rows = async (tenantId: string) => ({
  accounts: Number((await query<{ n: string }>(`SELECT count(*) n FROM inbox_channel_accounts WHERE tenant_id=$1`, [tenantId])).rows[0].n),
  log: Number((await query<{ n: string }>(`SELECT count(*) n FROM inbox_channel_connection_log WHERE tenant_id=$1`, [tenantId])).rows[0].n),
});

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
  metaCalls.length = 0;
  signupOn();
});

after(async () => {
  globalThis.fetch = realFetch;
  setEnv(savedEnv);
  await cleanupTenant(s.tenantId);
  await cleanupTenant(other.tenantId);
  await closeDb();
});

const finishBody = (state: string) => ({ state, code: 'AQ-one-time-code', waba_id: WABA, phone_number_id: PHONE });

test('off by default: no button for the Dueño and every signup route is 404', async () => {
  signupOff();
  asUser(who.owner);
  const v = await call(R.view.GET, 'GET', s.clientId);
  assert.equal(v.status, 200, 'the 2.4 page still opens (base Meta variables set)');
  assert.equal(v.body.signupAvailable, false);
  assert.equal(v.body.signup, null);
  assert.equal((await call(R.begin.POST, 'POST', s.clientId, {})).status, 404);
  assert.equal((await call(R.complete.POST, 'POST', s.clientId, finishBody('x'))).status, 404);
  assert.equal((await call(R.cancel.POST, 'POST', s.clientId, { state: 'x' })).status, 404);
  assert.deepEqual(metaCalls, []);
});

test('on: the Dueño\'s view carries only the public launch values', async () => {
  asUser(who.owner);
  const v = await call(R.view.GET, 'GET', s.clientId);
  assert.equal(v.body.viewer, 'owner');
  assert.equal(v.body.signupAvailable, true);
  assert.deepEqual(v.body.signup, { appId: APP, configId: CONFIG_ID, graphVersion: 'v25.0', extras: { version: 'v4', setup: {}, sessionInfoVersion: '3' } });
  assert.ok(!v.text.includes('fake-secret') && !v.text.includes('fake-verify'));
  asUser(who.agency);
  const staffView = await call(R.view.GET, 'GET', s.clientId);
  assert.equal(staffView.body.viewer, 'staff');
  assert.equal(staffView.body.signupAvailable, false, 'the staff keep the manual form');
});

test('only the client\'s Dueño: everyone else gets 404, no session 401, cross-site 403', async () => {
  const routes: Array<[unknown, unknown]> = [[R.begin.POST, {}], [R.complete.POST, finishBody('x')], [R.cancel.POST, { state: 'x' }]];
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
  assert.deepEqual(metaCalls, []);
});

test('begin → complete: validated, «todavía no disponible», no call to Meta, no row written', async () => {
  const before = await rows(s.tenantId);
  asUser(who.owner);
  const b = await call(R.begin.POST, 'POST', s.clientId, {});
  assert.equal(b.status, 200);
  assert.equal(typeof b.body.state, 'string');
  assert.equal(b.body.launch.configId, CONFIG_ID);
  assert.ok(Date.parse(b.body.expires_at) - Date.now() <= SIGNUP_SESSION_MS);
  const c = await call(R.complete.POST, 'POST', s.clientId, finishBody(b.body.state));
  assert.equal(c.status, 422);
  assert.equal(c.body.code, 'finish_not_available');
  assert.ok(!/token|waba|api/i.test(c.body.error), 'owner words');
  assert.equal((await call(R.cancel.POST, 'POST', s.clientId, { state: b.body.state })).status, 200);
  assert.deepEqual(await rows(s.tenantId), before, 'nothing stored');
  assert.deepEqual(metaCalls, []);
});

test('another person\'s, a forged or an expired session is refused', async () => {
  asUser(who.owner2);
  const theirs = (await call(R.begin.POST, 'POST', s.clientId, {})).body.state as string;
  asUser(who.owner);
  assert.equal((await call(R.complete.POST, 'POST', s.clientId, finishBody(theirs))).body.code, 'invalid_input', 'another Dueño of the same business');
  assert.equal((await call(R.complete.POST, 'POST', s.clientId, finishBody('forged'))).body.code, 'invalid_input');
  assert.equal((await call(R.cancel.POST, 'POST', s.clientId, { state: 'forged' })).status, 422);
  const expired = sealSignupState({ tenantId: s.tenantId, clientId: s.clientId, actorUserId: who.owner }, new Date(Date.now() - SIGNUP_SESSION_MS - 1000)).state;
  const e = await call(R.complete.POST, 'POST', s.clientId, finishBody(expired));
  assert.equal(e.status, 422);
  assert.equal(e.body.code, 'session_expired');
  const bad = await call(R.complete.POST, 'POST', s.clientId, { ...finishBody((await call(R.begin.POST, 'POST', s.clientId, {})).body.state), phone_number_id: 'abc' });
  assert.equal(bad.body.code, 'invalid_input');
  assert.deepEqual(metaCalls, []);
});

test('one connection per business: any existing WhatsApp connection removes the button and refuses a session', async () => {
  asUser(who.owner);
  // (a) a channel account of any kind (here: an old wizard row without origin).
  const acc = (await query<{ id: string }>(`INSERT INTO inbox_channel_accounts(tenant_id,client_id,kind,label,state) VALUES($1,$2,'whatsapp','WhatsApp del negocio','configuring') RETURNING id`, [s.tenantId, s.clientId])).rows[0].id;
  let v = await call(R.view.GET, 'GET', s.clientId);
  assert.equal(v.body.signupAvailable, false);
  assert.equal(v.body.signup, null);
  const b = await call(R.begin.POST, 'POST', s.clientId, {});
  assert.equal(b.status, 409);
  assert.equal(b.body.code, 'has_connection');
  await query(`DELETE FROM inbox_channel_accounts WHERE id=$1`, [acc]);

  // (b) today's template connection (WA-1), the way Gallery is connected.
  await query(`INSERT INTO whatsapp_meta_connections(tenant_id,client_id,waba_id,access_token_encrypted,token_hint) VALUES($1,$2,$3,'sealed-elsewhere','WXYZ')`,
    [s.tenantId, s.clientId, WABA]);
  v = await call(R.view.GET, 'GET', s.clientId);
  assert.equal(v.body.signupAvailable, false);
  assert.equal((await call(R.begin.POST, 'POST', s.clientId, {})).status, 409);
  await query(`DELETE FROM whatsapp_meta_connections WHERE tenant_id=$1 AND client_id=$2`, [s.tenantId, s.clientId]);

  // (c) back to none → the button returns.
  v = await call(R.view.GET, 'GET', s.clientId);
  assert.equal(v.body.signupAvailable, true);
  assert.deepEqual(metaCalls, []);
});
