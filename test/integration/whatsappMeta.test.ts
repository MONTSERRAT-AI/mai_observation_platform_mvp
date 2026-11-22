import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { resolve as resolvePath } from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, before, mock, test } from 'node:test';
import { query } from '../../src/db/client.js';
import { decrypt } from '../../src/crypto.js';
import { createAccessRole } from '../../src/db/repositories/accessRoles.js';
import { insertTrigger } from '../../src/db/repositories/outbound.js';
import { setOutboundNetworkForTests } from '../../src/outbound/service.js';
import { setMetaTransportForTests } from '../../src/whatsappMeta/client.js';
import { noteTemplateAtSend, refreshCatalog, runTemplateSweepOnce } from '../../src/whatsappMeta/service.js';
import { BUSINESS_GRANTABLE_KEYS } from '../../web/lib/permissions/catalog.js';
import { cleanupTenant, closeDb, seedMember, seedScenario, type Scenario } from './fixtures.js';

/**
 * WA-1 — WhatsApp templates from Meta, end to end through the real route handlers and the DB, with
 * Meta MOCKED at the GET-only transport seam (no network):
 *  - permissions on the connection + templates routes (agency ✓, Dueño ✓; Setter / Staff / a custom
 *    role with every business key / the Dueño of another business ✗ 404; no session 401; cross-site 403);
 *  - save validates against Meta BEFORE storing; the token is encrypted at rest and never returned;
 *  - the cached catalog (usable flag + reason), the 10-minute auto refresh;
 *  - a trigger saved with a chosen template is checked against the snapshot and rebuilt from it;
 *  - Gallery's hand-configured trigger is linked automatically on refresh (payloads → actions); an
 *    explicit manual one and a non-matching one stay manual;
 *  - «Necesita revisión» on status/structure change (refresh and send-time), cleared by re-saving;
 *  - an invalid connection is ONE state, not a reason per trigger.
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
  registry: await import('../../web/app/api/outbound/[clientId]/registry/route.ts'),
  destinations: await import('../../web/app/api/outbound/[clientId]/destinations/route.ts'),
  triggers: await import('../../web/app/api/outbound/[clientId]/triggers/route.ts'),
  trigger: await import('../../web/app/api/outbound/[clientId]/triggers/[triggerId]/route.ts'),
  preview: await import('../../web/app/api/outbound/[clientId]/triggers/preview/route.ts'),
};

// ── the fake Meta (GET only; the seam re-checks the verb) ─────────────────────

const GOOD = 'EAAGgoodSystemUserToken0123456789abcdef';
const WABA = '102030405060';
const meta = {
  templates: [] as Record<string, unknown>[],
  calls: [] as { url: string; method: string; auth: string }[],
  /** Forces an error body for every call (null = normal). */
  fail: null as { status: number; error: Record<string, unknown> } | null,
};
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
setMetaTransportForTests({
  sleep: async () => {},
  transport: async (url, init) => {
    meta.calls.push({ url, method: init.method, auth: init.headers.Authorization });
    if (meta.fail) return reply(meta.fail.status, { error: meta.fail.error });
    if (init.headers.Authorization !== `Bearer ${GOOD}`) return reply(401, { error: { code: 190, message: 'Invalid OAuth access token.' } });
    const u = new URL(url);
    if (u.pathname === `/v25.0/${WABA}`) return reply(200, { id: WABA, name: 'Gallery Barbería' });
    if (u.pathname === `/v25.0/${WABA}/message_templates`) return reply(200, u.searchParams.get('limit') === '1' ? { data: meta.templates.slice(0, 1) } : { data: meta.templates });
    return reply(400, { error: { code: 100, error_subcode: 33, message: 'Unsupported get request.' } });
  },
});
setOutboundNetworkForTests({
  lookup: async () => [{ address: '93.184.216.34', family: 4 }],
  transport: async () => ({ kind: 'response', status: 200, retryAfter: null, body: '{}', latencyMs: 3 }),
});

const GALLERY = {
  id: '7001',
  name: 'recordatorio_cita_final',
  language: 'es',
  status: 'APPROVED',
  category: 'UTILITY',
  parameter_format: 'POSITIONAL',
  components: [
    { type: 'HEADER', format: 'TEXT', text: 'Recordatorio de tu cita' },
    { type: 'BODY', text: 'Hola {{1}}, te recordamos tu cita de {{2}} a las {{3}} con {{4}} en Gallery.', example: { body_text: [['Juan', 'Corte', '3:00 p. m.', 'Ana']] } },
    { type: 'BUTTONS', buttons: [{ type: 'QUICK_REPLY', text: 'Confirmo' }, { type: 'QUICK_REPLY', text: 'Necesito cambiarla' }] },
  ],
};
const PROMO_IMAGE = {
  id: '7002', name: 'promo_foto', language: 'es', status: 'APPROVED', category: 'MARKETING', parameter_format: 'POSITIONAL',
  components: [{ type: 'HEADER', format: 'IMAGE' }, { type: 'BODY', text: 'Mira {{1}}', example: { body_text: [['esto']] } }],
};
const PENDING = { ...GALLERY, id: '7003', name: 'nueva_en_revision', status: 'PENDING' };

function request(method: string, path: string, body?: unknown, opts: { crossSite?: boolean; query?: string } = {}): Request {
  const headers: Record<string, string> = { 'sec-fetch-site': opts.crossSite ? 'cross-site' : 'same-origin' };
  if (opts.crossSite) headers.origin = 'https://evil.example';
  if (body !== undefined) headers['content-type'] = 'application/json';
  return new Request(`http://127.0.0.1:3000${path}${opts.query ?? ''}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
}
type Handler = (req: Request, ctx: { params: Promise<Record<string, string>> }) => Promise<Response>;
async function call(h: unknown, method: string, params: Record<string, string>, body?: unknown, opts?: { crossSite?: boolean; query?: string }) {
  const res = await (h as Handler)(request(method, `/api/outbound/${params.clientId}/x`, body, opts), { params: Promise.resolve(params) });
  const text = await res.text();
  return { status: res.status, text, body: text ? JSON.parse(text) : null };
}

let s: Scenario;
const who: Record<string, string> = {};
const tenants: string[] = [];
const A = () => ({ clientId: s.clientId });

before(async () => {
  s = await seedScenario({ enableScheduling: true, enableCrm: true });
  tenants.push(s.tenantId);
  who.agency = await seedMember(s.tenantId, { role: 'owner' });
  who.owner = await seedMember(s.tenantId, { role: 'member', clientId: s.clientId, clientRole: 'owner' });
  who.ownerB = await seedMember(s.tenantId, { role: 'member', clientId: s.otherClientId, clientRole: 'owner' });
  who.setter = await seedMember(s.tenantId, { role: 'member', clientId: s.clientId, clientRole: 'setter' });
  const staff = randomUUID();
  await query(`INSERT INTO "user" (id, name, email, "emailVerified") VALUES ($1,'S',$2,true)`, [staff, `${staff.slice(0, 8)}@test.local`]);
  await query(
    `INSERT INTO tenant_members (tenant_id, user_id, role, member_client_id, client_role, scheduling_site_id, scheduling_staff_id) VALUES ($1,$2,'member',$3,'staff',$4,$5)`,
    [s.tenantId, staff, s.clientId, s.siteId, s.staffA],
  );
  who.staff = staff;
  const everything = await createAccessRole({
    tenantId: s.tenantId, clientId: s.clientId, name: 'Todo', description: 'todo', permissions: [...BUSINESS_GRANTABLE_KEYS],
    actorUserId: who.agency, actorEmail: null, auditChanges: {},
  });
  assert.ok(everything.ok);
  const custom = randomUUID();
  await query(`INSERT INTO "user" (id, name, email, "emailVerified") VALUES ($1,'C',$2,true)`, [custom, `${custom.slice(0, 8)}@test.local`]);
  await query(`INSERT INTO tenant_members (tenant_id, user_id, role, member_client_id, client_role, access_role_id) VALUES ($1,$2,'member',$3,'custom',$4)`, [
    s.tenantId, custom, s.clientId, everything.ok ? everything.id : null,
  ]);
  who.customAll = custom;
});

after(async () => {
  setMetaTransportForTests(null);
  setOutboundNetworkForTests(null);
  for (const t of tenants) await cleanupTenant(t);
  await closeDb();
});

async function destination(): Promise<string> {
  asUser(who.agency);
  const d = await call(R.destinations.POST, 'POST', A(), { name: `n8n ${randomUUID().slice(0, 4)}`, url: 'https://hooks.example.com/mai' });
  assert.equal(d.status, 201);
  return d.body.destination.id;
}

const SCHEDULE = { anchor: 'appointment.starts_at', offset_minutes: -60, skip_if_created_after_fire: true, quiet_hours: null };
const MANUAL = {
  name: 'recordatorio_cita_final',
  language: 'es',
  body_text: 'Hola {{1}}, te recordamos tu cita de {{2}} a las {{3}} con {{4}} en Gallery, Calle 77a #13-19. ¿Nos confirmas tu asistencia?',
  header_text: 'Recordatorio de tu cita',
  body_params: [
    { field: 'contact.name', index: 1, fallback: 'Cliente' },
    { field: 'service.name', index: 2, fallback: 'Corte' },
    { field: 'appointment.starts_at', index: 3, fallback: '_' },
    { field: 'staff.name', index: 4, fallback: 'indefinido' },
  ],
  quick_reply_payloads: ['confirm:{appointment.id}', 'change:{appointment.id}'],
};

async function trigger(id: string) {
  const r = await query<{ whatsapp_template: Record<string, unknown>; review_reason: string | null }>(
    `SELECT whatsapp_template, review_reason FROM outbound_triggers WHERE id = $1`,
    [id],
  );
  return r.rows[0];
}

// ── permissions ───────────────────────────────────────────────────────────────

test('permissions: agency + Dueño only, on every connection and template route', async () => {
  const routes: Array<[unknown, string, unknown?]> = [
    [R.connection.GET, 'GET'],
    [R.connection.PUT, 'PUT', { waba_id: WABA, access_token: 'x'.repeat(30) }],
    [R.connection.DELETE, 'DELETE'],
    [R.check.POST, 'POST'],
    [R.templates.GET, 'GET'],
    [R.refresh.POST, 'POST'],
  ];
  for (const [h, method, body] of routes) {
    for (const u of ['setter', 'staff', 'customAll', 'ownerB']) {
      asUser(who[u]);
      assert.equal((await call(h, method, A(), body)).status, 404, `${u} ${method}`);
    }
    asUser(null);
    assert.equal((await call(h, method, A(), body)).status, 401, `no session ${method}`);
    asUser(who.owner);
    assert.equal((await call(h, method, { clientId: s.defaultClientId }, body)).status, 404, 'never the default client');
    if (method !== 'GET') assert.equal((await call(h, method, A(), body, { crossSite: true })).status, 403, `cross-site ${method}`);
  }
  for (const u of ['agency', 'owner']) {
    asUser(who[u]);
    const r = await call(R.connection.GET, 'GET', A());
    assert.equal(r.status, 200, u);
    assert.deepEqual(r.body, { connected: false });
  }
  assert.equal(meta.calls.length, 0, 'no refused request reached Meta');
});

// ── connection ────────────────────────────────────────────────────────────────

test('save: validated against Meta first; a refused token is never stored; the saved one is encrypted and masked', async () => {
  asUser(who.owner);
  meta.templates = [GALLERY, PROMO_IMAGE, PENDING];
  const bad = await call(R.connection.PUT, 'PUT', A(), { waba_id: WABA, access_token: 'EAAGexpiredToken0000000000000000' });
  assert.equal(bad.status, 422);
  assert.match(bad.body.error, /no es válido o venció/);
  assert.equal((await query(`SELECT 1 FROM whatsapp_meta_connections WHERE client_id = $1`, [s.clientId])).rowCount, 0);
  const phoneId = await call(R.connection.PUT, 'PUT', A(), { waba_id: '999888777666', access_token: GOOD });
  assert.equal(phoneId.status, 422);
  assert.match(phoneId.body.error, /no tiene acceso a esa cuenta/);
  assert.equal((await call(R.connection.PUT, 'PUT', A(), { waba_id: 'abc', access_token: GOOD })).status, 422);

  meta.calls = [];
  const ok = await call(R.connection.PUT, 'PUT', A(), { waba_id: WABA, access_token: GOOD });
  assert.equal(ok.status, 200, ok.text);
  assert.ok(!ok.text.includes(GOOD), 'the token is never returned');
  assert.equal(ok.body.token_hint, `…${GOOD.slice(-4)}`);
  assert.equal(ok.body.status, 'ok');
  assert.equal(ok.body.waba_name, 'Gallery Barbería');
  assert.equal(ok.body.graph_api_version, 'v25.0');
  assert.equal(ok.body.templates_total, 3);
  assert.equal(ok.body.templates_approved, 2);
  assert.ok(meta.calls.every((c) => c.method === 'GET'), 'MAI only ever GETs from Meta');
  assert.ok(meta.calls.every((c) => !c.url.includes(GOOD)));

  const row = (await query<{ access_token_encrypted: string }>(`SELECT access_token_encrypted FROM whatsapp_meta_connections WHERE client_id = $1`, [s.clientId])).rows[0];
  assert.notEqual(row.access_token_encrypted, GOOD);
  assert.ok(!row.access_token_encrypted.includes(GOOD));
  assert.equal(decrypt(row.access_token_encrypted), GOOD, 'AES-GCM, the existing mechanism');
  const audit = await query<{ after: unknown }>(`SELECT after FROM outbound_config_audit WHERE client_id = $1 AND action = 'whatsapp.connected'`, [s.clientId]);
  assert.equal(audit.rowCount, 1);
  assert.ok(!JSON.stringify(audit.rows[0].after).includes(GOOD));

  const got = await call(R.connection.GET, 'GET', A());
  assert.ok(!got.text.includes(GOOD));
  assert.equal(got.body.connected, true);
});

test('templates: cached list with usable flag + Spanish reason; auto refresh only when older than 10 min', async () => {
  asUser(who.agency);
  meta.calls = [];
  const list = await call(R.templates.GET, 'GET', A(), undefined, { query: '?auto=1' });
  assert.equal(list.status, 200);
  assert.equal(meta.calls.length, 0, 'fresh cache: no Meta call');
  const byName = Object.fromEntries(list.body.templates.map((t: { name: string }) => [t.name, t]));
  assert.equal(byName.recordatorio_cita_final.usable, true);
  assert.equal(byName.promo_foto.usable, false);
  assert.equal(byName.promo_foto.reason, 'Tiene una imagen en el encabezado, todavía no se puede usar aquí.');
  assert.equal(byName.nueva_en_revision.reason, 'Está en revisión en Meta.');
  assert.equal(list.body.templates[0].usable, true, 'usable first');
  assert.ok(!list.text.includes(GOOD));

  await query(`UPDATE whatsapp_meta_connections SET templates_fetched_at = now() - interval '11 minutes' WHERE client_id = $1`, [s.clientId]);
  await call(R.templates.GET, 'GET', A(), undefined, { query: '?auto=1' });
  assert.equal(meta.calls.length, 1, 'stale cache: one refresh');
  await call(R.templates.GET, 'GET', A());
  assert.equal(meta.calls.length, 1, 'without auto, never');
  await call(R.refresh.POST, 'POST', A());
  assert.equal(meta.calls.length, 2, '«Actualizar desde Meta» always refreshes');

  const reg = await call(R.registry.GET, 'GET', A());
  assert.deepEqual(reg.body.whatsapp.button_actions.map((a: { label: string }) => a.label), ['Confirmar la cita', 'Reprogramar o cancelar', 'Sin acción']);
});

// ── triggers ──────────────────────────────────────────────────────────────────

const STRUCT = async () => (await call(R.templates.GET, 'GET', A())).body.templates.find((t: { id: string }) => t.id === '7001');

function chosen(view: { id: string; name: string; language: string; structure_hash: string; body: { text: string }; header: { text?: string } }, actions: string[]) {
  return {
    source: 'meta',
    template_id: view.id,
    name: view.name,
    language: view.language,
    parameter_format: 'POSITIONAL',
    structure_hash: view.structure_hash,
    header_text: view.header.text ?? null,
    header_param: null,
    body_text: view.body.text,
    body_params: [
      { index: 1, field: 'contact.first_name', fallback: 'cliente' },
      { index: 2, field: 'service.name', fallback: null },
      { index: 3, field: 'appointment.starts_at_local_time', fallback: null },
      { index: 4, field: 'staff.name', fallback: 'nuestro equipo' },
    ],
    buttons: [
      { index: 0, type: 'QUICK_REPLY', text: 'Confirmo', action: actions[0] },
      { index: 1, type: 'QUICK_REPLY', text: 'Necesito cambiarla', action: actions[1] },
    ],
    quick_reply_payloads: [],
  };
}

test('a trigger with a chosen template: validated against the snapshot and stored from it', async () => {
  const dst = await destination();
  asUser(who.owner);
  const v = await STRUCT();
  const post = (wa: unknown) => call(R.triggers.POST, 'POST', A(), { name: 'Recordatorio', kind: 'scheduled', schedule: SCHEDULE, destination_id: dst, whatsapp_template: wa });
  const missing = await post(chosen(v, ['confirm', '']));
  assert.equal(missing.status, 422);
  assert.match(missing.body.error, /Elige qué hace el botón «Necesito cambiarla»/);
  const unknown = await post({ ...chosen(v, ['confirm', 'change']), template_id: '123456' });
  assert.equal(unknown.status, 422);
  assert.match(unknown.body.error, /ya no está en tu cuenta de Meta/);
  const stale = await post({ ...chosen(v, ['confirm', 'change']), structure_hash: 'a'.repeat(64) });
  assert.equal(stale.status, 422);
  assert.match(stale.body.error, /cambió en Meta/);

  const ok = await post({ ...chosen(v, ['confirm', 'none']), body_text: 'Hola {{1}} {{2}} {{3}} {{4}} (editado en el navegador)' });
  assert.equal(ok.status, 201, ok.text);
  const stored = (await trigger(ok.body.id)).whatsapp_template;
  assert.equal(stored.source, 'meta');
  assert.equal(stored.template_id, '7001');
  assert.equal(stored.body_text, GALLERY.components[1].text, 'the body is Meta’s, not the browser’s');
  assert.deepEqual((stored.buttons as { action: string }[]).map((b) => b.action), ['confirm', 'none']);

  const pv = await call(R.preview.POST, 'POST', A(), { kind: 'scheduled', schedule: SCHEDULE, whatsapp_template: stored });
  assert.equal(pv.status, 200, pv.text);
  assert.deepEqual(pv.body.whatsapp.button_labels, ['Confirmo', 'Necesito cambiarla']);
  assert.equal(pv.body.whatsapp.header_text, 'Recordatorio de tu cita');
});

test('auto-link on refresh: Gallery’s hand-configured trigger → linked (payloads → actions); explicit manual and non-matching stay manual', async () => {
  const dst = await destination();
  const ins = (name: string, wa: Record<string, unknown>) =>
    query<{ id: string }>(`SELECT 1`).then(async () => {
      const { withTransaction } = await import('../../src/db/client.js');
      return withTransaction((c) =>
        insertTrigger(c, {
          tenantId: s.tenantId, clientId: s.clientId, name, enabled: true, kind: 'scheduled', eventType: null,
          schedule: SCHEDULE, whatsappTemplate: wa, filters: {}, fields: ['appointment.id'], destinationId: dst, createdBy: null,
        }),
      );
    });
  const gallery = await ins('Recordatorio de cita → n8n', MANUAL);
  const explicit = await ins('A mano', { ...MANUAL, source: 'manual' });
  const other = await ins('Otra', { ...MANUAL, name: 'plantilla_que_no_existe' });

  const r = await refreshCatalog(s.tenantId, s.clientId);
  assert.ok(r.ok);
  const g = (await trigger(gallery.id)).whatsapp_template;
  assert.equal(g.source, 'meta');
  assert.equal(g.template_id, '7001');
  assert.deepEqual((g.buttons as { action: string }[]).map((b) => b.action), ['confirm', 'change']);
  assert.deepEqual(g.body_params, MANUAL.body_params.map((p) => ({ index: p.index, field: p.field, fallback: p.fallback })));
  assert.equal((await trigger(explicit.id)).whatsapp_template.source, 'manual');
  assert.equal((await trigger(other.id)).whatsapp_template.source, undefined, 'no template with that name: left as hooks-3 made it');
  const audit = await query<{ after: { whatsapp_template: { linked_automatically: boolean } } }>(
    `SELECT after FROM outbound_config_audit WHERE target_id = $1 AND action = 'trigger.updated'`,
    [gallery.id],
  );
  assert.equal(audit.rows[0]?.after.whatsapp_template.linked_automatically, true);
});

test('«Necesita revisión»: paused in Meta → flagged on refresh; structure change → flagged at send time; re-saving clears', async () => {
  const dst = await destination();
  asUser(who.owner);
  const created = await call(R.triggers.POST, 'POST', A(), { name: 'Revisión', kind: 'scheduled', schedule: SCHEDULE, destination_id: dst, whatsapp_template: chosen(await STRUCT(), ['confirm', 'change']) });
  assert.equal(created.status, 201, created.text);
  const id = created.body.id as string;

  meta.templates = [{ ...GALLERY, status: 'PAUSED' }, PROMO_IMAGE];
  await call(R.refresh.POST, 'POST', A());
  assert.equal((await trigger(id)).review_reason, 'La plantilla «recordatorio_cita_final» está pausada en Meta.');
  const list = await call(R.triggers.GET, 'GET', A());
  assert.equal(list.body.triggers.find((t: { id: string }) => t.id === id).review_reason, 'La plantilla «recordatorio_cita_final» está pausada en Meta.');
  assert.equal((await query(`SELECT enabled FROM outbound_triggers WHERE id = $1`, [id])).rows[0].enabled, true, 'never auto-paused');

  // Approved again, but with one button less — seen at SEND time from the cache.
  meta.templates = [{ ...GALLERY, components: [GALLERY.components[0], GALLERY.components[1], { type: 'BUTTONS', buttons: [{ type: 'QUICK_REPLY', text: 'Confirmo' }] }] }];
  await call(R.refresh.POST, 'POST', A());
  assert.match((await trigger(id)).review_reason ?? '', /cambió en Meta/);
  await query(`UPDATE outbound_triggers SET review_reason = NULL WHERE id = $1`, [id]);
  const row = (await query(`SELECT id, tenant_id, client_id, enabled, whatsapp_template FROM outbound_triggers WHERE id = $1`, [id])).rows[0];
  await noteTemplateAtSend(undefined, row);
  assert.match((await trigger(id)).review_reason ?? '', /cambió en Meta/, 'the send-time check flags it too');

  // Re-chosen with the new structure → saved → cleared.
  const fresh = await STRUCT();
  const patched = await call(R.trigger.PATCH, 'PATCH', { ...A(), triggerId: id }, {
    whatsapp_template: { ...chosen(fresh, ['confirm']), buttons: [{ index: 0, type: 'QUICK_REPLY', text: 'Confirmo', action: 'confirm' }] },
  });
  assert.equal(patched.status, 200, patched.text);
  assert.equal(patched.body.review_reason, null);
  meta.templates = [GALLERY, PROMO_IMAGE, PENDING];
  await call(R.refresh.POST, 'POST', A());
});

test('an invalid connection is one state (banner), not a reason per trigger; the daily sweep refreshes stale ones', async () => {
  const before = (await query<{ id: string; review_reason: string | null }>(`SELECT id, review_reason FROM outbound_triggers WHERE client_id = $1 AND deleted_at IS NULL`, [s.clientId])).rows;
  meta.fail = { status: 401, error: { code: 190, message: 'Error validating access token: Session has expired.' } };
  asUser(who.owner);
  const checked = await call(R.check.POST, 'POST', A());
  assert.equal(checked.status, 200);
  assert.equal(checked.body.status, 'invalid');
  assert.match(checked.body.last_error, /no es válido o venció/);
  meta.templates = [];
  await refreshCatalog(s.tenantId, s.clientId);
  const afterRows = (await query<{ id: string; review_reason: string | null }>(`SELECT id, review_reason FROM outbound_triggers WHERE client_id = $1 AND deleted_at IS NULL`, [s.clientId])).rows;
  assert.deepEqual(afterRows, before, 'no trigger was flagged because of the connection');
  meta.fail = null;
  meta.templates = [GALLERY];

  await query(`UPDATE whatsapp_meta_connections SET templates_fetched_at = now() - interval '2 days', last_checked_at = now() - interval '2 days' WHERE client_id = $1`, [s.clientId]);
  const swept = await runTemplateSweepOnce(undefined, 50);
  assert.ok(swept.refreshed >= 1);
  assert.equal((await query(`SELECT status FROM whatsapp_meta_connections WHERE client_id = $1`, [s.clientId])).rows[0].status, 'ok');
  assert.equal((await runTemplateSweepOnce(undefined, 50)).refreshed, 0, 'fresh now: nothing to do');
});

test('delete: removes the token and the cached catalog; linked triggers keep their snapshot', async () => {
  asUser(who.agency);
  const del = await call(R.connection.DELETE, 'DELETE', A());
  assert.equal(del.status, 200);
  assert.equal((await query(`SELECT 1 FROM whatsapp_meta_connections WHERE client_id = $1`, [s.clientId])).rowCount, 0);
  assert.equal((await query(`SELECT 1 FROM whatsapp_meta_templates WHERE client_id = $1`, [s.clientId])).rowCount, 0);
  const linked = await query(`SELECT 1 FROM outbound_triggers WHERE client_id = $1 AND whatsapp_template->>'source' = 'meta'`, [s.clientId]);
  assert.ok((linked.rowCount ?? 0) >= 1);
  assert.deepEqual((await call(R.connection.GET, 'GET', A())).body, { connected: false });
  assert.equal((await call(R.connection.DELETE, 'DELETE', A())).status, 404);
});
