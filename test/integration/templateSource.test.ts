import { strict as assert } from 'node:assert';
import { createHmac, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { resolve as resolvePath } from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, afterEach, mock, test } from 'node:test';
import { query } from '../../src/db/client.js';
import { encrypt } from '../../src/crypto.js';
import { metaTemplatesByName } from '../../src/db/repositories/templateBubbles.js';
import { setOutboundNetworkForTests } from '../../src/outbound/service.js';
import { setMetaTransportForTests } from '../../src/whatsappMeta/client.js';
import { noteTemplateAtSend, refreshCatalog, runTemplateSweepOnce } from '../../src/whatsappMeta/service.js';
import { cleanupTenant, closeDb, seedMember, seedScenario, type Scenario } from './fixtures.js';

/**
 * saas-4A-3 — the automations' template catalog read through the client's WhatsApp CONNECTION
 * (saas-2.4) when it exists, with the WA-1 Integraciones token as the fallback and the WABA check
 * (src/whatsappMeta/source.ts). Real route handlers + DB; Meta MOCKED at the GET-only seam.
 *
 *  - connection only: list, trigger validation, «Necesita revisión» and the bubbles' cache all work
 *    without any WA-1 row; every Graph call carries `appsecret_proof` and the connection's token;
 *  - WA-1 + connection on the SAME WABA: read through the connection; removing the WA-1 token keeps
 *    the cache;
 *  - a connection on ANOTHER WABA: WA-1 keeps being used, the page says why, no state row;
 *  - connections on two WABAs, or no Meta configuration (production today): never the connection;
 *  - the daily sweep seeds + refreshes connection clients once a day and leaves their WA-1 row alone;
 *  - a WABA change empties the cache first; an invalid token is one state, not a reason per trigger.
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
  connection: await import('../../web/app/api/outbound/[clientId]/whatsapp/connection/route.ts'),
  check: await import('../../web/app/api/outbound/[clientId]/whatsapp/connection/check/route.ts'),
  templates: await import('../../web/app/api/outbound/[clientId]/whatsapp/templates/route.ts'),
  refresh: await import('../../web/app/api/outbound/[clientId]/whatsapp/templates/refresh/route.ts'),
  destinations: await import('../../web/app/api/outbound/[clientId]/destinations/route.ts'),
  triggers: await import('../../web/app/api/outbound/[clientId]/triggers/route.ts'),
};

// ── Meta configuration (the connection path needs it; production has none today) ──

const APP_SECRET = 'fake-app-secret-4a3';
const savedEnv: Record<string, string | undefined> = {};
const setEnv = (vars: Record<string, string | undefined>) => {
  for (const [k, v] of Object.entries(vars)) {
    if (!(k in savedEnv)) savedEnv[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
};
const metaOn = () =>
  setEnv({
    META_APP_ID: '123456', META_APP_SECRET: APP_SECRET, META_WEBHOOK_VERIFY_TOKEN: 'fake-verify', META_GRAPH_VERSION: 'v25.0',
    META_CHANNELS_ENABLED: 'true', META_SIGNUP_CONFIG_ID: '654321', BETTER_AUTH_URL: 'https://mai.example',
  });
const metaOff = () => setEnv({ META_CHANNELS_ENABLED: undefined, META_SIGNUP_CONFIG_ID: undefined });

// ── the fake Meta: each token may read exactly one WABA ───────────────────────

const GALLERY = {
  id: '7001', name: 'recordatorio_cita_final', language: 'es', status: 'APPROVED', category: 'UTILITY', parameter_format: 'POSITIONAL',
  components: [
    { type: 'HEADER', format: 'TEXT', text: 'Recordatorio de tu cita' },
    { type: 'BODY', text: 'Hola {{1}}, te recordamos tu cita de {{2}} a las {{3}} con {{4}}.', example: { body_text: [['Juan', 'Corte', '3:00 p. m.', 'Ana']] } },
    { type: 'BUTTONS', buttons: [{ type: 'QUICK_REPLY', text: 'Confirmo' }, { type: 'QUICK_REPLY', text: 'Necesito cambiarla' }] },
  ],
};
const meta = {
  tokens: new Map<string, string>(),
  catalogs: new Map<string, Record<string, unknown>[]>(),
  calls: [] as { waba: string; token: string; proof: string | null; door: string | null }[],
  failFor: new Set<string>(),
};
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
setMetaTransportForTests({
  sleep: async () => {},
  transport: async (url, init) => {
    const u = new URL(url);
    const token = init.headers.Authorization.replace(/^Bearer /, '');
    const waba = u.pathname.split('/')[2];
    meta.calls.push({ waba, token, proof: u.searchParams.get('appsecret_proof'), door: init.connectionPhoneId ?? null });
    if (meta.failFor.has(token)) return reply(401, { error: { code: 190, message: 'Error validating access token: Session has expired.' } });
    if (meta.tokens.get(token) !== waba) return reply(400, { error: { code: 100, error_subcode: 33, message: 'Unsupported get request.' } });
    if (u.pathname === `/v25.0/${waba}`) return reply(200, { id: waba, name: 'Cuenta de prueba' });
    if (u.pathname === `/v25.0/${waba}/message_templates`) return reply(200, { data: meta.catalogs.get(waba) ?? [] });
    return reply(400, { error: { code: 100, message: 'Unsupported get request.' } });
  },
});
setOutboundNetworkForTests({
  lookup: async () => [{ address: '93.184.216.34', family: 4 }],
  transport: async () => ({ kind: 'response', status: 200, retryAfter: null, body: '{}', latencyMs: 3 }),
});

const newToken = (waba: string) => {
  const t = `EAAG${randomUUID().replace(/-/g, '')}${randomUUID().replace(/-/g, '')}`;
  meta.tokens.set(t, waba);
  return t;
};
const newWaba = (templates: Record<string, unknown>[] = [GALLERY]) => {
  const w = String(100000000000 + Math.floor(Math.random() * 1e11));
  meta.catalogs.set(w, templates);
  return w;
};
const callsWith = (token: string) => meta.calls.filter((c) => c.token === token);

// ── HTTP helpers ──────────────────────────────────────────────────────────────

type Handler = (req: Request, ctx: { params: Promise<Record<string, string>> }) => Promise<Response>;
async function call(h: unknown, method: string, params: Record<string, string>, body?: unknown, q = '') {
  const headers: Record<string, string> = { 'sec-fetch-site': 'same-origin' };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const req = new Request(`http://127.0.0.1:3000/api/outbound/${params.clientId}/x${q}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const res = await (h as Handler)(req, { params: Promise.resolve(params) });
  const text = await res.text();
  return { status: res.status, text, body: text ? JSON.parse(text) : null };
}

// ── fixtures ──────────────────────────────────────────────────────────────────

const tenants: string[] = [];
interface Fx extends Scenario { owner: string }
async function client(): Promise<Fx> {
  const s = await seedScenario({ enableScheduling: true, enableCrm: true });
  tenants.push(s.tenantId);
  return { ...s, owner: await seedMember(s.tenantId, { role: 'owner' }) };
}
async function connectionAccount(s: Scenario, waba: string, token: string, o: { state?: string; label?: string } = {}): Promise<string> {
  const r = await query<{ id: string }>(
    `INSERT INTO inbox_channel_accounts (tenant_id, client_id, kind, transport, label, address, state, external_account_id, waba_id,
                                         access_token_encrypted, last_verified_at, catalog_authorized_at, webhook_verified_at)
     VALUES ($1, $2, 'whatsapp', 'meta', $3, '+57 300 000 0000', $4, $5, $6, $7, now(), now(), now()) RETURNING id`,
    [s.tenantId, s.clientId, o.label ?? 'Número de prueba', o.state ?? 'connected', String(Math.floor(Math.random() * 1e15)), waba, encrypt(token)],
  );
  return r.rows[0].id;
}
async function wa1(s: Scenario, waba: string, token: string): Promise<void> {
  await query(
    `INSERT INTO whatsapp_meta_connections (tenant_id, client_id, waba_id, waba_name, access_token_encrypted, token_hint, status, last_checked_at)
     VALUES ($1, $2, $3, 'Cuenta WA-1', $4, $5, 'ok', now())`,
    [s.tenantId, s.clientId, waba, encrypt(token), token.slice(-4)],
  );
}
const A = (s: Scenario) => ({ clientId: s.clientId });
const cacheCount = async (s: Scenario) => Number((await query(`SELECT count(*) FROM whatsapp_meta_templates WHERE client_id = $1`, [s.clientId])).rows[0].count);
const state = async (s: Scenario) =>
  (await query<{ status: string; waba_id: string | null; templates_fetched_at: Date | null; templates_error: string | null; last_checked_at: Date | null }>(
    `SELECT status, waba_id, templates_fetched_at, templates_error, last_checked_at FROM whatsapp_template_catalog_state WHERE client_id = $1`,
    [s.clientId],
  )).rows[0] ?? null;
const wa1Row = async (s: Scenario) =>
  (await query<{ templates_fetched_at: Date | null; last_checked_at: Date | null }>(`SELECT templates_fetched_at, last_checked_at FROM whatsapp_meta_connections WHERE client_id = $1`, [s.clientId])).rows[0] ?? null;

async function destination(s: Fx): Promise<string> {
  asUser(s.owner);
  const d = await call(R.destinations.POST, 'POST', A(s), { name: `n8n ${randomUUID().slice(0, 4)}`, url: 'https://hooks.example.com/mai' });
  assert.equal(d.status, 201, d.text);
  return d.body.destination.id;
}
const SCHEDULE = { anchor: 'appointment.starts_at', offset_minutes: -60, skip_if_created_after_fire: true, quiet_hours: null };
function chosen(view: { id: string; name: string; language: string; structure_hash: string; body: { text: string }; header: { text?: string } }) {
  return {
    source: 'meta', template_id: view.id, name: view.name, language: view.language, parameter_format: 'POSITIONAL', structure_hash: view.structure_hash,
    header_text: view.header.text ?? null, header_param: null, body_text: view.body.text,
    body_params: [
      { index: 1, field: 'contact.first_name', fallback: 'cliente' },
      { index: 2, field: 'service.name', fallback: null },
      { index: 3, field: 'appointment.starts_at_local_time', fallback: null },
      { index: 4, field: 'staff.name', fallback: 'nuestro equipo' },
    ],
    buttons: [
      { index: 0, type: 'QUICK_REPLY', text: 'Confirmo', action: 'confirm' },
      { index: 1, type: 'QUICK_REPLY', text: 'Necesito cambiarla', action: 'change' },
    ],
  };
}

afterEach(() => metaOn());
after(async () => {
  setMetaTransportForTests(null);
  setOutboundNetworkForTests(null);
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  for (const t of tenants) await cleanupTenant(t);
  await closeDb();
});
metaOn();

// ── tests ─────────────────────────────────────────────────────────────────────

test('connection only: list, validation, «Necesita revisión» and the bubbles’ cache — no WA-1 row, appsecret_proof on every call', async () => {
  const s = await client();
  const waba = newWaba();
  const token = newToken(waba);
  const accountId = await connectionAccount(s, waba, token, { label: 'Gallery prueba' });
  asUser(s.owner);

  const conn = await call(R.connection.GET, 'GET', A(s));
  assert.equal(conn.status, 200, conn.text);
  assert.equal(conn.body.connected, true);
  assert.equal(conn.body.source, 'connection');
  assert.equal(conn.body.connection_label, 'Gallery prueba · +57 300 000 0000');
  assert.equal(conn.body.token_hint, '', 'no token on this page');
  assert.ok(!conn.text.includes(token));

  const list = await call(R.templates.GET, 'GET', A(s), undefined, '?auto=1');
  assert.equal(list.status, 200, list.text);
  assert.equal(list.body.connection.source, 'connection');
  const v = list.body.templates.find((t: { id: string }) => t.id === '7001');
  assert.ok(v?.usable, 'the template is listed and usable');
  const calls = callsWith(token);
  assert.ok(calls.length >= 1);
  const proof = createHmac('sha256', APP_SECRET).update(token).digest('hex');
  assert.ok(calls.every((c) => c.proof === proof), 'every Graph call carries appsecret_proof of the connection token');
  const phoneId = (await query<{ external_account_id: string }>(`SELECT external_account_id FROM inbox_channel_accounts WHERE id = $1`, [accountId])).rows[0].external_account_id;
  assert.ok(calls.every((c) => c.door === phoneId), 'every Graph call goes through the connection’s door, naming its phone id (saas-4A)');
  assert.equal((await query(`SELECT count(*) FROM whatsapp_meta_connections WHERE client_id = $1`, [s.clientId])).rows[0].count, '0');
  const st = await state(s);
  assert.equal(st?.status, 'ok');
  assert.equal(st?.waba_id, waba);
  assert.ok(st?.templates_fetched_at);

  // Trigger validation reads the same cache.
  const dst = await destination(s);
  const created = await call(R.triggers.POST, 'POST', A(s), { name: 'Recordatorio', kind: 'scheduled', schedule: SCHEDULE, destination_id: dst, whatsapp_template: chosen(v) });
  assert.equal(created.status, 201, created.text);

  // The Inbox bubbles read the cache by name.
  assert.deepEqual((await metaTemplatesByName(s.tenantId, s.clientId, ['recordatorio_cita_final'])).map((r) => r.meta_id), ['7001']);

  // «Necesita revisión»: paused in Meta → flagged on refresh; the send-time note reads it too.
  meta.catalogs.set(waba, [{ ...GALLERY, status: 'PAUSED' }]);
  const refreshed = await call(R.refresh.POST, 'POST', A(s));
  assert.equal(refreshed.status, 200, refreshed.text);
  const reason = async () => (await query<{ review_reason: string | null }>(`SELECT review_reason FROM outbound_triggers WHERE id = $1`, [created.body.id])).rows[0].review_reason;
  assert.equal(await reason(), 'La plantilla «recordatorio_cita_final» está pausada en Meta.');
  await query(`UPDATE outbound_triggers SET review_reason = NULL WHERE id = $1`, [created.body.id]);
  const row = (await query(`SELECT id, tenant_id, client_id, enabled, whatsapp_template FROM outbound_triggers WHERE id = $1`, [created.body.id])).rows[0];
  await noteTemplateAtSend(undefined, row);
  assert.equal(await reason(), 'La plantilla «recordatorio_cita_final» está pausada en Meta.');
});

test('WA-1 + connection on the SAME WABA: read through the connection; removing the WA-1 token keeps the cache', async () => {
  const s = await client();
  const waba = newWaba();
  const connToken = newToken(waba);
  const wa1Token = newToken(waba);
  await wa1(s, waba, wa1Token);
  await connectionAccount(s, waba, connToken);
  asUser(s.owner);

  const r = await refreshCatalog(s.tenantId, s.clientId);
  assert.ok(r.ok);
  assert.ok(callsWith(connToken).length >= 1, 'the connection token read the catalog');
  assert.equal(callsWith(wa1Token).length, 0, 'the WA-1 token was not used');
  assert.equal((await wa1Row(s))?.templates_fetched_at, null, 'WA-1’s own stamps do not move');
  assert.equal((await call(R.connection.GET, 'GET', A(s))).body.source, 'connection');

  const del = await call(R.connection.DELETE, 'DELETE', A(s));
  assert.equal(del.status, 200, del.text);
  assert.equal(await wa1Row(s), null, 'the WA-1 token is gone');
  assert.equal(await cacheCount(s), 1, 'the cache read through the connection stays');
  assert.equal((await call(R.connection.GET, 'GET', A(s))).body.source, 'connection');
});

test('a connection on ANOTHER WABA: the WA-1 token keeps being used, the page says why, no state row', async () => {
  const s = await client();
  const wabaA = newWaba();
  const wabaB = newWaba([{ ...GALLERY, id: '8001' }]);
  const wa1Token = newToken(wabaA);
  const connToken = newToken(wabaB);
  await wa1(s, wabaA, wa1Token);
  await connectionAccount(s, wabaB, connToken);
  asUser(s.owner);

  const conn = await call(R.connection.GET, 'GET', A(s));
  assert.equal(conn.body.source, 'integration');
  assert.equal(conn.body.waba_mismatch, true);
  const list = await call(R.templates.GET, 'GET', A(s), undefined, '?auto=1');
  assert.deepEqual(list.body.templates.map((t: { id: string }) => t.id), ['7001'], 'WA-1’s WABA catalog, so linked triggers keep their template ids');
  assert.equal(callsWith(connToken).length, 0);
  assert.ok(callsWith(wa1Token).length >= 1);
  assert.ok(callsWith(wa1Token).every((c) => c.proof === null), 'the WA-1 token never carries appsecret_proof');
  assert.ok(callsWith(wa1Token).every((c) => c.door === null), 'the WA-1 token never uses the connection’s door (stays blocked in staging)');
  assert.equal(await state(s), null);
});

test('connections on two WABAs (no WA-1), or no Meta configuration (production today): never the connection', async () => {
  const s = await client();
  const wabaA = newWaba();
  const wabaB = newWaba();
  await connectionAccount(s, wabaA, newToken(wabaA));
  await connectionAccount(s, wabaB, newToken(wabaB));
  asUser(s.owner);
  assert.deepEqual((await call(R.connection.GET, 'GET', A(s))).body, { connected: false });
  const dst = await destination(s);
  const t = await call(R.triggers.POST, 'POST', A(s), {
    name: 'X', kind: 'scheduled', schedule: SCHEDULE, destination_id: dst,
    whatsapp_template: { ...chosen({ id: '7001', name: 'recordatorio_cita_final', language: 'es', structure_hash: 'a'.repeat(64), body: { text: GALLERY.components[1].text as string }, header: { text: 'Recordatorio de tu cita' } }) },
  });
  assert.equal(t.status, 422);
  assert.match(t.body.error, /Conecta WhatsApp/);

  // Production today: Meta channels not configured → WA-1 exactly as before, even on the same WABA.
  const p = await client();
  const waba = newWaba();
  const wa1Token = newToken(waba);
  const connToken = newToken(waba);
  await wa1(p, waba, wa1Token);
  await connectionAccount(p, waba, connToken);
  metaOff();
  asUser(p.owner);
  const conn = await call(R.connection.GET, 'GET', A(p));
  assert.equal(conn.body.source, 'integration');
  assert.equal(conn.body.waba_mismatch, false);
  assert.ok((await refreshCatalog(p.tenantId, p.clientId)).ok);
  assert.equal(callsWith(connToken).length, 0);
  assert.ok(callsWith(wa1Token).length >= 1);
  assert.ok((await wa1Row(p))?.templates_fetched_at, 'WA-1 stamps as before');
  assert.equal(await state(p), null);
});

test('daily sweep: seeds + refreshes a connection client once a day; its WA-1 row is not re-claimed', async () => {
  const s = await client();
  const waba = newWaba();
  const connToken = newToken(waba);
  const wa1Token = newToken(waba);
  await wa1(s, waba, wa1Token);
  await query(`UPDATE whatsapp_meta_connections SET last_checked_at = now() - interval '2 days' WHERE client_id = $1`, [s.clientId]);
  await connectionAccount(s, waba, connToken);

  await runTemplateSweepOnce(undefined, 200);
  const st = await state(s);
  assert.equal(st?.status, 'ok', 'seeded and refreshed through the connection');
  assert.ok(st?.templates_fetched_at);
  assert.equal(await cacheCount(s), 1);
  assert.equal(callsWith(wa1Token).length, 0, 'the stale WA-1 row was not claimed: the client is read through the connection');
  const n = callsWith(connToken).length;

  await runTemplateSweepOnce(undefined, 200);
  assert.equal(callsWith(connToken).length, n, 'fresh: nothing to do on the next run');
  await query(`UPDATE whatsapp_meta_connections SET refresh_lease_until = NULL WHERE client_id = $1`, [s.clientId]);
  await runTemplateSweepOnce(undefined, 200);
  assert.equal(callsWith(connToken).length, n, 'its WA-1 row (stamps frozen) is not re-claimed after each lease → no refresh every 15 min');
  assert.equal(callsWith(wa1Token).length, 0);
});

test('a WABA change empties the cache first; an invalid token is one state, not a reason per trigger', async () => {
  const s = await client();
  const wabaA = newWaba();
  const token = newToken(wabaA);
  const accountId = await connectionAccount(s, wabaA, token);
  asUser(s.owner);
  const list = await call(R.templates.GET, 'GET', A(s), undefined, '?auto=1');
  const dst = await destination(s);
  const created = await call(R.triggers.POST, 'POST', A(s), {
    name: 'R', kind: 'scheduled', schedule: SCHEDULE, destination_id: dst, whatsapp_template: chosen(list.body.templates[0]),
  });
  assert.equal(created.status, 201, created.text);

  // The token stops working → ONE state on the page, no trigger flagged.
  meta.failFor.add(token);
  const checked = await call(R.check.POST, 'POST', A(s));
  assert.equal(checked.status, 200, checked.text);
  assert.equal(checked.body.status, 'invalid');
  assert.match(checked.body.last_error ?? '', /no es válido o venció/);
  assert.equal((await query(`SELECT review_reason FROM outbound_triggers WHERE id = $1`, [created.body.id])).rows[0].review_reason, null);
  assert.equal(await cacheCount(s), 1, 'a failed read keeps the last catalog of the same WABA');
  meta.failFor.delete(token);

  // The connection now points to another WABA whose read fails: the old WABA's catalog is gone.
  const wabaB = newWaba();
  await query(`UPDATE inbox_channel_accounts SET waba_id = $2 WHERE id = $1`, [accountId, wabaB]);
  const r = await refreshCatalog(s.tenantId, s.clientId);
  assert.equal(r.ok, false);
  assert.equal(await cacheCount(s), 0, 'never another WABA’s templates');
  const st = await state(s);
  assert.equal(st?.waba_id, wabaB);
  assert.equal(st?.templates_fetched_at, null);
  assert.ok(st?.templates_error);
});
