import { strict as assert } from 'node:assert';
import { createRequire } from 'node:module';
import { resolve as resolvePath } from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, before, beforeEach, mock, test } from 'node:test';
import { query } from '../../src/db/client.js';
import { runConnectionHealthOnce } from '../../src/connections/health.js';
import { ingestMetaEvent } from '../../src/inboxChannels/ingress.js';
import { cleanupTenant, closeDb, seedMember, seedRecentInbound, seedScenario, type Scenario } from './fixtures.js';

/**
 * saas-ES follow-up — the sending capacity and the test-send receipts, end to end through the real
 * route handlers, the native entry and the DB, with Meta faked at globalThis.fetch.
 *
 * Found in the staging sandbox (2026-12-16): checks 1–5 passed, the test send was accepted, and Meta
 * failed it a second later because the business skipped the payment method; the receipt reached MAI
 * and was dropped. Here:
 *  - checks with Meta saying «blocked: payment method» still pass, store the capacity, and the Dueño
 *    sees the notice in plain words with the steps; MAI staff see Meta's errors;
 *  - the Dueño's test send from a blocked account goes as TEXT (no template), and a «failed» receipt
 *    with 131042 becomes the test's result with Meta's reason, and «¿Te llegó?» answers with it;
 *  - «Ya lo agregué» re-reads Meta: still blocked → said so; fixed → the notice disappears;
 *  - the health worker keeps the capacity fresh and logs only changes;
 *  - roles: the Dueño and MAI staff may use «Ya lo agregué»; Recepción and another client's Dueño get 404.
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
  capacity: await import('../../web/app/api/whatsapp-connection/[clientId]/send-capacity/route.ts'),
};

// ── fake Meta ─────────────────────────────────────────────────────────────────────────────────

const APP = '1308753707747423';
const TOKEN = 'EAAfakeSystemUserTokenForCapacity0123456789QRSTUV';
const WABA = '203040506070';
const PHONE = String(Math.floor(1e15 + Math.random() * 8e15));
const PAYMENT_BLOCKED = {
  can_send_message: 'BLOCKED',
  entities: [
    { entity_type: 'PHONE_NUMBER', id: PHONE, can_send_message: 'AVAILABLE', errors: [{ error_code: 138024, error_description: 'SIP not enabled' }] },
    { entity_type: 'WABA', id: WABA, can_send_message: 'BLOCKED', errors: [{ error_code: 141006, error_description: 'There is an error with the payment method. This will block business initiated conversations.' }] },
  ],
};
const meta = {
  calls: [] as { method: string; path: string; fields: string | null; body: Record<string, unknown> | null }[],
  health: 'payment' as 'payment' | 'available' | 'unknown',
  wamid: 0,
};
const realFetch = globalThis.fetch;
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const u = new URL(String(input instanceof Request ? input.url : input));
  if (u.hostname !== 'graph.facebook.com') return realFetch(input, init);
  const path = u.pathname.replace(/^\/v25\.0\//, '');
  const method = init?.method ?? 'GET';
  const fields = u.searchParams.get('fields');
  meta.calls.push({ method, path, fields, body: typeof init?.body === 'string' ? JSON.parse(init.body) : null });
  if (path === 'debug_token') {
    return reply(200, { data: { is_valid: true, app_id: APP, type: 'SYSTEM_USER', expires_at: 0, scopes: ['whatsapp_business_management', 'whatsapp_business_messaging'] } });
  }
  const auth = (init?.headers as Record<string, string> | undefined)?.Authorization;
  if (auth !== `Bearer ${TOKEN}`) return reply(401, { error: { code: 190 } });
  if (path === WABA) return reply(200, { id: WABA, name: 'Cuenta sin pago' });
  if (path === `${WABA}/phone_numbers`) return reply(200, { data: [{ id: PHONE }] });
  if (path === PHONE) {
    if (fields === 'is_on_biz_app') return reply(200, { id: PHONE, is_on_biz_app: false });
    if (fields === 'health_status') {
      if (meta.health === 'unknown') return reply(400, { error: { code: 100, message: 'Tried accessing nonexisting field (health_status)' } });
      return reply(200, { id: PHONE, health_status: meta.health === 'payment' ? PAYMENT_BLOCKED : { can_send_message: 'AVAILABLE', entities: [] } });
    }
    return reply(200, { id: PHONE, display_phone_number: '+57 300 765 4321', verified_name: 'Barbería Sin Pago', quality_rating: 'GREEN', platform_type: 'CLOUD_API', status: 'CONNECTED' });
  }
  if (path === `${WABA}/subscribed_apps`) return reply(200, { data: [{ whatsapp_business_api_data: { id: APP } }] });
  if (path === `${WABA}/message_templates`) return reply(200, { data: [{ name: 'hello_world', language: 'en_US', status: 'APPROVED', components: [{ type: 'BODY', text: 'Hello World' }] }] });
  if (path === `${PHONE}/messages`) return reply(200, { messages: [{ id: `wamid.CAPACITY.${++meta.wamid}` }] });
  return reply(400, { error: { code: 100 } });
}) as typeof fetch;

const META_ENV = { META_APP_ID: APP, META_APP_SECRET: 'fake-secret-capacity', META_WEBHOOK_VERIFY_TOKEN: 'fake-verify', META_GRAPH_VERSION: 'v25.0' };
const setMetaEnv = (on: boolean) => {
  for (const [k, v] of Object.entries(META_ENV)) {
    if (on) process.env[k] = v; else delete process.env[k];
  }
};

// ── HTTP helpers ──────────────────────────────────────────────────────────────────────────────

function request(method: string, body?: unknown): Request {
  const headers: Record<string, string> = { 'sec-fetch-site': 'same-origin' };
  if (body !== undefined) headers['content-type'] = 'application/json';
  return new Request('http://127.0.0.1:3000/api/whatsapp-connection/x', { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
}
type Handler = (req: Request, ctx: { params: Promise<Record<string, string>> }) => Promise<Response>;
async function call(h: unknown, method: string, clientId: string, body?: unknown) {
  const res = await (h as Handler)(request(method, body), { params: Promise.resolve({ clientId }) });
  const text = await res.text();
  return { status: res.status, text, body: text ? JSON.parse(text) : null };
}

let s: Scenario;
const who: Record<string, string> = {};

before(async () => {
  setMetaEnv(true);
  s = await seedScenario({ enableScheduling: true });
  who.agency = await seedMember(s.tenantId, { role: 'owner' });
  who.owner = await seedMember(s.tenantId, { role: 'member', clientId: s.clientId, clientRole: 'owner' });
  who.ownerB = await seedMember(s.tenantId, { role: 'member', clientId: s.otherClientId, clientRole: 'owner' });
  who.setter = await seedMember(s.tenantId, { role: 'member', clientId: s.clientId, clientRole: 'setter' });
});

beforeEach(() => {
  meta.calls = [];
  setMetaEnv(true);
});

after(async () => {
  globalThis.fetch = realFetch;
  setMetaEnv(false);
  await cleanupTenant(s.tenantId);
  await closeDb();
});

const accountRow = async () =>
  (await query<Record<string, unknown>>(`SELECT * FROM inbox_channel_accounts WHERE tenant_id=$1 AND external_account_id=$2`, [s.tenantId, PHONE])).rows[0];
const testLog = async (id: string) =>
  (await query<{ ok: boolean | null; code: string; reason: string; detail: Record<string, unknown>; resolved_at: Date | null }>(
    `SELECT ok, code, reason, detail, resolved_at FROM inbox_channel_connection_log WHERE id=$1`, [id])).rows[0];
const receipt = (messageId: string, status: 'sent' | 'delivered' | 'read' | 'failed', errorCode: number | null, at = new Date()) =>
  ingestMetaEvent({ kind: 'status', phoneNumberId: PHONE, wabaId: WABA, externalId: messageId, status, occurredAt: at, callbackMessageId: null, errorCode });

// ── the flow ──────────────────────────────────────────────────────────────────────────────────

test('checks pass while Meta blocks for the payment method: the capacity is stored, the Dueño sees the steps, staff see Meta\'s errors', async () => {
  meta.health = 'payment';
  asUser(who.agency);
  const r = await call(R.check.POST, 'POST', s.clientId, { token: TOKEN, waba_id: WABA, phone_number_id: PHONE });
  assert.equal(r.status, 200);
  assert.equal(r.body.passed, true, 'a missing payment method never fails the checks (replies still go out)');
  assert.equal(r.body.results[2].detail.sendCapacity, 'payment_method');
  assert.match(r.body.results[2].reason, /método de pago/);

  const row = await accountRow();
  assert.equal(row.send_capacity, 'payment_method');
  assert.notEqual(row.send_capacity_checked_at, null);
  assert.deepEqual((row.send_capacity_detail as { code: number }[]).map((e) => e.code), [141006], 'only entities that cannot send');

  const staff = (await call(R.view.GET, 'GET', s.clientId)).body.connections[0];
  assert.equal(staff.sendCapacity.code, 'payment_method');
  assert.equal(staff.sendCapacity.errors[0].entity, 'WABA');

  asUser(who.owner);
  const ownerView = await call(R.view.GET, 'GET', s.clientId);
  const o = ownerView.body.connections[0];
  assert.equal(o.phase, 'setting_up');
  assert.equal(o.nextStep, 'test_send');
  assert.equal(o.sendNotice.kind, 'payment_method');
  assert.equal(o.sendNotice.title, 'Falta un método de pago en tu cuenta de WhatsApp');
  assert.equal(o.sendNotice.selfService, true);
  assert.equal(o.sendNotice.steps.length, 3);
  assert.ok(!('sendCapacity' in o), 'Meta\'s errors are staff-only');
  assert.ok(!/141006|WABA|health_status|token/i.test(ownerView.text.replace(/"(kind|nextStep)":"[a-z_]+"/g, '')), 'no Meta code or jargon in the Dueño view');
});

test('the Dueño\'s test from a blocked account goes as text (never a template that Meta would fail)', async () => {
  const row = await accountRow();
  asUser(who.owner);
  await seedRecentInbound(s.tenantId, s.clientId, row.id, '573001119999'); // that phone wrote «hola» first
  const sent = await call(R.send.POST, 'POST', s.clientId, { account_id: row.id, to: '573001119999' });
  assert.equal(sent.status, 200);
  assert.equal(sent.body.outcome, 'accepted');
  const message = meta.calls.find((c) => c.path === `${PHONE}/messages`)!;
  assert.equal(message.body!.type, 'text');
  assert.equal(meta.calls.filter((c) => c.path === `${WABA}/message_templates`).length, 0, 'no template was even looked up');
  assert.ok(meta.calls.some((c) => c.path === PHONE && c.fields === 'health_status'), 'the capacity was read first');
  assert.equal(sent.body.connection.sendNotice.kind, 'payment_method');
});

test('a «failed» receipt with 131042 becomes the test\'s result; «¿Te llegó?» answers with Meta\'s reason and nothing is verified', async () => {
  const row = await accountRow();
  // MAI staff send a template (the payment case Meta accepts and then fails).
  asUser(who.agency);
  const sent = await call(R.send.POST, 'POST', s.clientId, { account_id: row.id, to: '573001118888', kind: 'template', template_name: 'hello_world', template_language: 'en_US' });
  assert.equal(sent.body.outcome, 'accepted');
  const messageId = String((await testLog(sent.body.log_id)).detail.messageId);

  // `sent` then `failed`, through the real native entry.
  assert.equal(await receipt(messageId, 'sent', null), 'processed');
  assert.equal((await testLog(sent.body.log_id)).detail.deliveryStatus, 'sent');
  assert.equal((await testLog(sent.body.log_id)).ok, null, 'still waiting for «¿Te llegó?»');
  assert.equal(await receipt(messageId, 'failed', 131042), 'processed');
  const log = await testLog(sent.body.log_id);
  assert.equal(log.ok, false);
  assert.equal(log.code, 'payment_method');
  assert.match(log.reason, /código 131042/);
  assert.equal(log.detail.deliveryStatus, 'failed');
  assert.equal(log.detail.deliveryErrorCode, 131042);
  assert.notEqual(log.resolved_at, null);

  // A late `sent` never moves a failed test back.
  assert.equal(await receipt(messageId, 'sent', null), 'processed');
  assert.equal((await testLog(sent.body.log_id)).detail.deliveryStatus, 'failed');

  // Staff answering «Sí» now get Meta's reason, and the connection is NOT «lista para enviar».
  const confirm = await call(R.confirm.POST, 'POST', s.clientId, { account_id: row.id, log_id: sent.body.log_id, received: true });
  assert.equal(confirm.status, 200);
  assert.match(confirm.body.reason, /código 131042/);
  assert.equal((await accountRow()).send_verified_at, null);

  // The staff view shows it as the last test that did not go out.
  const staff = (await call(R.view.GET, 'GET', s.clientId)).body.connections[0];
  assert.equal(staff.recent.find((e: { source: string }) => e.source === 'test_send').code, 'payment_method');
});

test('the Dueño\'s own test: a failed receipt → «¿Te llegó?» says why in plain words', async () => {
  const row = await accountRow();
  asUser(who.owner);
  await seedRecentInbound(s.tenantId, s.clientId, row.id, '573001117777');
  const sent = await call(R.send.POST, 'POST', s.clientId, { account_id: row.id, to: '573001117777' });
  const messageId = String((await testLog(sent.body.log_id)).detail.messageId);
  assert.equal(await receipt(messageId, 'failed', 131042), 'processed');
  const confirm = await call(R.confirm.POST, 'POST', s.clientId, { account_id: row.id, log_id: sent.body.log_id, received: false });
  assert.equal(confirm.status, 200);
  assert.equal(confirm.body.reason, 'Meta no entregó la prueba porque tu cuenta de WhatsApp no tiene un método de pago. Arriba te explicamos cómo agregarlo.');
  assert.ok(!/131042/.test(confirm.text));
});

test('a delivered receipt is recorded but never confirms by itself; a pending «No llegó» still works', async () => {
  const row = await accountRow();
  asUser(who.agency);
  const sent = await call(R.send.POST, 'POST', s.clientId, { account_id: row.id, to: '573001116666', kind: 'text' });
  const messageId = String((await testLog(sent.body.log_id)).detail.messageId);
  await receipt(messageId, 'delivered', null);
  await receipt(messageId, 'sent', null, new Date(Date.now() - 5000));
  const log = await testLog(sent.body.log_id);
  assert.equal(log.detail.deliveryStatus, 'delivered', 'a late «sent» never moves «delivered» back');
  assert.equal(log.ok, null, 'the Dueño or MAI still confirms');
  const confirm = await call(R.confirm.POST, 'POST', s.clientId, { account_id: row.id, log_id: sent.body.log_id, received: false });
  assert.equal(confirm.status, 200);
  assert.equal((await testLog(sent.body.log_id)).code, 'not_received');
  // A receipt for a message that is not a test send changes no log row.
  assert.equal(await receipt('wamid.NOT-A-TEST', 'failed', 131026), 'processed');
});

test('«Ya lo agregué»: roles; still blocked → said so; Meta unreadable → said so, nothing changed; fixed → the notice disappears', async () => {
  const row = await accountRow();
  for (const u of ['setter', 'ownerB']) {
    asUser(who[u]);
    assert.equal((await call(R.capacity.POST, 'POST', s.clientId, { account_id: row.id })).status, 404, u);
  }
  asUser(null);
  assert.equal((await call(R.capacity.POST, 'POST', s.clientId, { account_id: row.id })).status, 401);

  asUser(who.owner);
  meta.health = 'payment';
  let r = await call(R.capacity.POST, 'POST', s.clientId, { account_id: row.id });
  assert.equal(r.status, 200);
  assert.equal(r.body.cleared, false);
  assert.match(r.body.reason, /todavía no ve el método de pago/);
  assert.equal(r.body.connection.sendNotice.kind, 'payment_method');

  meta.health = 'unknown';
  r = await call(R.capacity.POST, 'POST', s.clientId, { account_id: row.id });
  assert.equal(r.body.cleared, false);
  assert.match(r.body.reason, /No pudimos revisar con Meta/);
  assert.equal((await accountRow()).send_capacity, 'payment_method', 'an unreadable answer keeps what was known');

  meta.health = 'available';
  r = await call(R.capacity.POST, 'POST', s.clientId, { account_id: row.id });
  assert.equal(r.body.cleared, true);
  assert.equal(r.body.reason, 'Listo: Meta ya deja que tu número inicie conversaciones.');
  assert.equal(r.body.connection.sendNotice, null);
  assert.equal((await accountRow()).send_capacity, null);
  assert.equal(meta.calls.filter((c) => c.method === 'POST').length, 0, '«Ya lo agregué» only reads Meta');
});

test('a 131042 receipt of any message marks the capacity even before the next read', async () => {
  const row = await accountRow();
  assert.equal(row.send_capacity, null);
  assert.equal(await receipt('wamid.REMINDER-X', 'failed', 131042), 'processed');
  assert.equal((await accountRow()).send_capacity, 'payment_method');
  asUser(who.owner);
  assert.equal((await call(R.view.GET, 'GET', s.clientId)).body.connections[0].sendNotice.kind, 'payment_method');
});

test('health worker: keeps the capacity fresh and logs only when it changes', async () => {
  const row = await accountRow();
  const due = () => query(`UPDATE inbox_channel_accounts SET health_token_checked_at=now(), health_number_checked_at=now()-interval '7 hours' WHERE id=$1`, [row.id]);
  const capacityLogs = async () => (await query<{ ok: boolean; code: string }>(
    `SELECT ok, code FROM inbox_channel_connection_log WHERE account_id=$1 AND source='health_number' AND code LIKE 'send_%' ORDER BY created_at`, [row.id])).rows;

  meta.health = 'available';
  await due();
  await runConnectionHealthOnce();
  assert.equal((await accountRow()).send_capacity, null);
  assert.deepEqual(await capacityLogs(), [{ ok: true, code: 'send_available' }], 'payment_method → available is a change');

  await due();
  await runConnectionHealthOnce();
  assert.equal((await capacityLogs()).length, 1, 'no change, no new row');

  meta.health = 'payment';
  await due();
  await runConnectionHealthOnce();
  const r = await accountRow();
  assert.equal(r.send_capacity, 'payment_method');
  assert.equal(r.state, 'verification_pending', 'a blocked capacity never demotes the connection');
  assert.deepEqual((await capacityLogs()).at(-1), { ok: false, code: 'send_payment_method' });

  meta.health = 'unknown';
  await due();
  await runConnectionHealthOnce();
  assert.equal((await accountRow()).send_capacity, 'payment_method', 'unknown keeps the last known capacity');
  assert.equal((await capacityLogs()).length, 2, 'an unknown read logs nothing');
});
