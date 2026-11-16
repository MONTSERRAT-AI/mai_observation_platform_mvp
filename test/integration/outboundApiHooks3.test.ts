import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { resolve as resolvePath } from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, before, mock, test } from 'node:test';
import { query } from '../../src/db/client.js';
import { createAccessRole } from '../../src/db/repositories/accessRoles.js';
import { setOutboundNetworkForTests } from '../../src/outbound/service.js';
import type { TransportRequest } from '../../src/outbound/transport.js';
import { BUSINESS_GRANTABLE_KEYS } from '../../web/lib/permissions/catalog.js';
import { cleanupTenant, closeDb, seedMember, seedScenario, type Scenario } from './fixtures.js';

/**
 * HOOKS-3 §4 — the API additions through the real route handlers: same permission key and client
 * scoping as hooks-1 on every new/extended route (agency ✓, Dueño ✓, Setter / Staff / custom role /
 * Dueño of another business ✗ → 404, no session 401, cross-site 403), and server-side validation of
 * scheduled triggers and WhatsApp templates.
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
  registry: await import('../../web/app/api/outbound/[clientId]/registry/route.ts'),
  presets: await import('../../web/app/api/outbound/[clientId]/presets/route.ts'),
  destinations: await import('../../web/app/api/outbound/[clientId]/destinations/route.ts'),
  destinationAction: await import('../../web/app/api/outbound/[clientId]/destinations/[destinationId]/[action]/route.ts'),
  triggers: await import('../../web/app/api/outbound/[clientId]/triggers/route.ts'),
  triggerPreview: await import('../../web/app/api/outbound/[clientId]/triggers/preview/route.ts'),
  trigger: await import('../../web/app/api/outbound/[clientId]/triggers/[triggerId]/route.ts'),
  triggerAction: await import('../../web/app/api/outbound/[clientId]/triggers/[triggerId]/[action]/route.ts'),
};

const sent: TransportRequest[] = [];
setOutboundNetworkForTests({
  lookup: async () => [{ address: '93.184.216.34', family: 4 }],
  transport: async (r) => {
    sent.push(r);
    return { kind: 'response', status: 200, retryAfter: null, body: '{}', latencyMs: 3 };
  },
});

function request(method: string, path: string, body?: unknown, opts: { crossSite?: boolean } = {}): Request {
  const headers: Record<string, string> = { 'sec-fetch-site': opts.crossSite ? 'cross-site' : 'same-origin' };
  if (opts.crossSite) headers.origin = 'https://evil.example';
  if (body !== undefined) headers['content-type'] = 'application/json';
  return new Request(`http://127.0.0.1:3000${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
}
type Handler = (req: Request, ctx: { params: Promise<Record<string, string>> }) => Promise<Response>;
async function call(h: unknown, method: string, params: Record<string, string>, body?: unknown, opts?: { crossSite?: boolean }) {
  const res = await (h as Handler)(request(method, `/api/outbound/${params.clientId}/x`, body, opts), { params: Promise.resolve(params) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

let s: Scenario;
const who: Record<string, string> = {};
const tenants: string[] = [];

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
    s.tenantId,
    custom,
    s.clientId,
    everything.ok ? everything.id : null,
  ]);
  who.customAll = custom;
});

after(async () => {
  setOutboundNetworkForTests(null);
  for (const t of tenants) await cleanupTenant(t);
  await closeDb();
});

const A = () => ({ clientId: s.clientId });
const SCHEDULE = { anchor: 'appointment.starts_at', offset_minutes: -60, skip_if_created_after_fire: true, quiet_hours: null };
const TEMPLATE = {
  name: 'recordatorio_cita',
  language: 'es_CO',
  body_text: 'Hola {{1}}, tu cita es a las {{2}}.',
  header_text: 'Recordatorio',
  body_params: [
    { index: 1, field: 'contact.first_name', fallback: 'cliente' },
    { index: 2, field: 'appointment.starts_at_local_time', fallback: null },
  ],
  quick_reply_payloads: ['confirm:{appointment.id}'],
};

async function destination(): Promise<string> {
  asUser(who.agency);
  const d = await call(R.destinations.POST, 'POST', A(), { name: `n8n ${randomUUID().slice(0, 4)}`, url: 'https://hooks.example.com/mai' });
  assert.equal(d.status, 201);
  return d.body.destination.id;
}

test('registry + presets: anchors, WhatsApp config and the two ready-made templates', async () => {
  asUser(who.owner);
  const reg = await call(R.registry.GET, 'GET', A());
  assert.equal(reg.status, 200);
  assert.deepEqual(reg.body.anchors.map((a: { key: string; type: string; direction: string }) => [a.key, a.type, a.direction]), [
    ['appointment.starts_at', 'appointment.reminder', 'before'],
    ['appointment.completed_at', 'appointment.after_completed', 'after'],
  ]);
  assert.equal(reg.body.anchors[0].min_offset_minutes, 5);
  assert.equal(reg.body.anchors[0].max_offset_minutes, 10080);
  assert.ok(reg.body.anchors[0].fields.some((f: { key: string }) => f.key === 'appointment.starts_at_local_time'));
  assert.equal(reg.body.whatsapp.default_language, 'es_CO');
  assert.equal(reg.body.whatsapp.quick_reply_max, 3);
  const p = await call(R.presets.GET, 'GET', A());
  assert.equal(p.status, 200);
  assert.deepEqual(p.body.presets.map((x: { key: string }) => x.key), ['appointment_reminder', 'review_request']);
});

test('scheduled trigger CRUD: create with schedule + template, list shows next_occurrence, PATCH timing / remove template', async () => {
  const dst = await destination();
  asUser(who.owner);
  const created = await call(R.triggers.POST, 'POST', A(), {
    name: 'Recordatorio', kind: 'scheduled', schedule: SCHEDULE, destination_id: dst, whatsapp_template: TEMPLATE, template_key: 'appointment_reminder',
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal(created.body.kind, 'scheduled');
  assert.equal(created.body.event_type, null);
  assert.equal(created.body.payload_type, 'appointment.reminder');
  assert.deepEqual(created.body.schedule, SCHEDULE);
  assert.equal(created.body.whatsapp_template.name, 'recordatorio_cita');
  assert.equal(created.body.template_key, 'appointment_reminder');
  assert.ok(created.body.enabled_at);
  const id = created.body.id as string;

  const list = await call(R.triggers.GET, 'GET', A());
  const row = list.body.triggers.find((t: { id: string }) => t.id === id);
  assert.ok('next_occurrence' in row, 'scheduled rows carry next_occurrence (null when none)');

  const enabledAt = created.body.enabled_at;
  const patched = await call(R.trigger.PATCH, 'PATCH', { ...A(), triggerId: id }, { schedule: { ...SCHEDULE, offset_minutes: -1440 }, whatsapp_template: null });
  assert.equal(patched.status, 200, JSON.stringify(patched.body));
  assert.equal(patched.body.schedule.offset_minutes, -1440);
  assert.equal(patched.body.whatsapp_template, null);
  assert.ok(new Date(patched.body.enabled_at) > new Date(enabledAt), 'a schedule change restarts the no-backfill clock');
  const anchorChange = await call(R.trigger.PATCH, 'PATCH', { ...A(), triggerId: id }, { schedule: { ...SCHEDULE, anchor: 'appointment.completed_at', offset_minutes: 60 } });
  assert.equal(anchorChange.status, 422);
  const kindChange = await call(R.trigger.PATCH, 'PATCH', { ...A(), triggerId: id }, { kind: 'event' });
  assert.equal(kindChange.status, 422);
});

test('server-side validation: offsets, direction, quiet hours, template placeholders and buttons', async () => {
  const dst = await destination();
  asUser(who.agency);
  const post = (body: Record<string, unknown>) => call(R.triggers.POST, 'POST', A(), { name: 'X', kind: 'scheduled', destination_id: dst, schedule: SCHEDULE, ...body });
  const cases: Array<[Record<string, unknown>, RegExp]> = [
    [{ schedule: { ...SCHEDULE, offset_minutes: -4 } }, /entre 5 minutos y 7 días/],
    [{ schedule: { ...SCHEDULE, offset_minutes: -10081 } }, /entre 5 minutos y 7 días/],
    [{ schedule: { ...SCHEDULE, offset_minutes: 60 } }, /antes de la cita/],
    [{ schedule: { anchor: 'appointment.completed_at', offset_minutes: -30 } }, /después de la cita/],
    [{ schedule: { ...SCHEDULE, quiet_hours: { start: '21:00', end: '21:00', mode: 'defer' } } }, /horas distintas/],
    [{ schedule: { anchor: 'contact.last_visit' } }, /momento/],
    [{ event_type: 'appointment.created' }, /no lleva evento/],
    [{ whatsapp_template: { ...TEMPLATE, body_text: 'Hola {{1}} {{3}}' } }, /falta \{\{2\}\}/],
    [{ whatsapp_template: { ...TEMPLATE, body_params: [TEMPLATE.body_params[0]] } }, /variable/],
    [{ whatsapp_template: { ...TEMPLATE, name: 'Mi Plantilla' } }, /minúsculas/],
    [{ whatsapp_template: { ...TEMPLATE, quick_reply_payloads: ['x:{contact.phone}'] } }, /solo admite/],
    [{ fields: ['payment.amount'] }, /Dato desconocido/],
    [{ template_key: 'nope' }, /Plantilla lista desconocida/],
  ];
  for (const [body, re] of cases) {
    const r = await post(body);
    assert.equal(r.status, 422, JSON.stringify(body));
    assert.match(r.body.error, re, JSON.stringify(body));
  }
  // An event trigger may carry a template too (appointment events only).
  const ev = await call(R.triggers.POST, 'POST', A(), { name: 'E', event_type: 'appointment.created', destination_id: dst, whatsapp_template: TEMPLATE });
  assert.equal(ev.status, 201);
  const pay = await call(R.triggers.POST, 'POST', A(), { name: 'P', event_type: 'payment.recorded', destination_id: dst, whatsapp_template: TEMPLATE });
  assert.equal(pay.status, 422);
});

test('preview + test send for an unsaved scheduled trigger with a template', async () => {
  const dst = await destination();
  asUser(who.owner);
  const pv = await call(R.triggerPreview.POST, 'POST', A(), { kind: 'scheduled', schedule: SCHEDULE, whatsapp_template: TEMPLATE });
  assert.equal(pv.status, 200);
  assert.ok(Array.isArray(pv.body.upcoming));
  const bad = await call(R.triggerPreview.POST, 'POST', A(), { kind: 'scheduled', schedule: SCHEDULE, whatsapp_template: { ...TEMPLATE, body_text: 'Hola {{2}}' } });
  assert.equal(bad.status, 200, 'the preview reports a template error instead of failing');
  assert.match(bad.body.whatsapp.error, /\{\{1\}\}/);
  const noPhone = await call(R.destinationAction.POST, 'POST', { ...A(), destinationId: dst, action: 'test' }, { kind: 'scheduled', schedule: SCHEDULE, whatsapp_template: TEMPLATE });
  assert.equal(noPhone.status, 422);
  assert.match(noPhone.body.error, /número de WhatsApp/);
  const before = sent.length;
  const okTest = await call(R.destinationAction.POST, 'POST', { ...A(), destinationId: dst, action: 'test' }, { kind: 'scheduled', schedule: SCHEDULE, whatsapp_template: TEMPLATE, whatsapp_to: '+57 310 555 6677' });
  assert.equal(okTest.status, 200, JSON.stringify(okTest.body));
  const body = JSON.parse(sent[before].body);
  assert.equal(body.data.whatsapp.message.to, '573105556677');
  assert.equal(body.type, 'appointment.reminder');
});

test('permission matrix on every hooks-3 route: Setter, Staff, custom role, other business → 404; no session 401; cross-site 403', async () => {
  const dst = await destination();
  asUser(who.agency);
  const t = await call(R.triggers.POST, 'POST', A(), { name: 'R', kind: 'scheduled', schedule: SCHEDULE, destination_id: dst });
  assert.equal(t.status, 201);
  const trg = t.body.id as string;
  const routes: Array<[string, unknown, string, Record<string, string>, unknown?]> = [
    ['registry', R.registry.GET, 'GET', A()],
    ['presets', R.presets.GET, 'GET', A()],
    ['scheduled create', R.triggers.POST, 'POST', A(), { name: 'x', kind: 'scheduled', schedule: SCHEDULE, destination_id: dst }],
    ['scheduled get', R.trigger.GET, 'GET', { ...A(), triggerId: trg }],
    ['scheduled patch', R.trigger.PATCH, 'PATCH', { ...A(), triggerId: trg }, { schedule: SCHEDULE }],
    ['scheduled preview (unsaved)', R.triggerPreview.POST, 'POST', A(), { kind: 'scheduled', schedule: SCHEDULE }],
    ['scheduled preview (saved)', R.triggerAction.POST, 'POST', { ...A(), triggerId: trg, action: 'preview' }],
    ['test with template', R.destinationAction.POST, 'POST', { ...A(), destinationId: dst, action: 'test' }, { kind: 'scheduled', schedule: SCHEDULE, whatsapp_template: TEMPLATE, whatsapp_to: '+573105556677' }],
  ];
  for (const role of ['setter', 'staff', 'customAll', 'ownerB'] as const) {
    asUser(who[role]);
    for (const [name, h, method, params, body] of routes) {
      const r = await call(h, method, params, body);
      assert.equal(r.status, 404, `${role} → ${name}`);
    }
  }
  asUser(null);
  for (const [name, h, method, params, body] of routes) assert.equal((await call(h, method, params, body)).status, 401, `no session → ${name}`);
  asUser(who.owner);
  for (const [name, h, method, params, body] of routes.filter((r) => r[2] !== 'GET')) {
    assert.equal((await call(h, method, params, body, { crossSite: true })).status, 403, `cross-site → ${name}`);
  }
  for (const [name, h, method, params, body] of routes.filter((r) => r[2] === 'GET')) assert.equal((await call(h, method, params, body)).status, 200, `owner → ${name}`);
});
