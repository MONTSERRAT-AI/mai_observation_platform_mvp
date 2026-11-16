import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { resolve as resolvePath } from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, before, mock, test } from 'node:test';
import { query, withTransaction } from '../../src/db/client.js';
import { decrypt } from '../../src/crypto.js';
import { createAccessRole, saveSystemRoleOverride } from '../../src/db/repositories/accessRoles.js';
import { createAppointment } from '../../src/scheduling/booking.js';
import { emitOutboundEvent } from '../../src/outbound/emit.js';
import { runFanoutOnce } from '../../src/outbound/fanout.js';
import { runDispatchOnce } from '../../src/outbound/dispatch.js';
import { setOutboundNetworkForTests } from '../../src/outbound/service.js';
import { verifySignature } from '../../src/outbound/signing.js';
import { localWallClockToUtc } from '../../src/scheduling/timezone.js';
import type { TransportRequest, TransportResult } from '../../src/outbound/transport.js';
import { BUSINESS_GRANTABLE_KEYS } from '../../web/lib/permissions/catalog.js';
import { cleanupTenant, closeDb, seedMember, seedScenario, type Scenario } from './fixtures.js';
import { WED, upcomingWeekday } from './clock.js';

/**
 * HOOKS-1 §6/§7 — the JSON API, hit through the real route handlers with a stubbed session.
 *
 *   agency (tenant owner/admin) ✓   Dueño ✓   Recepción ✗   Profesional ✗   custom role ✗ (even with
 *   every grantable key, or a DB row that smuggles the key)   Dueño of B on A ✗
 *
 * Refusals are the platform's JSON refusal: 401 without a session, 404 otherwise; mutations from
 * another origin 403. Network: fake DNS (public unless a test says otherwise) + fake transport.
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
  destinations: await import('../../web/app/api/outbound/[clientId]/destinations/route.ts'),
  destination: await import('../../web/app/api/outbound/[clientId]/destinations/[destinationId]/route.ts'),
  destinationAction: await import('../../web/app/api/outbound/[clientId]/destinations/[destinationId]/[action]/route.ts'),
  triggers: await import('../../web/app/api/outbound/[clientId]/triggers/route.ts'),
  triggerPreview: await import('../../web/app/api/outbound/[clientId]/triggers/preview/route.ts'),
  trigger: await import('../../web/app/api/outbound/[clientId]/triggers/[triggerId]/route.ts'),
  triggerAction: await import('../../web/app/api/outbound/[clientId]/triggers/[triggerId]/[action]/route.ts'),
  deliveries: await import('../../web/app/api/outbound/[clientId]/deliveries/route.ts'),
  delivery: await import('../../web/app/api/outbound/[clientId]/deliveries/[deliveryId]/route.ts'),
  resend: await import('../../web/app/api/outbound/[clientId]/deliveries/[deliveryId]/resend/route.ts'),
  summary: await import('../../web/app/api/outbound/[clientId]/summary/route.ts'),
};

// ── network fakes ─────────────────────────────────────────────────────────────

let dnsAnswer = '93.184.216.34';
const sent: TransportRequest[] = [];
let respond: (r: TransportRequest) => TransportResult = () => ({ kind: 'response', status: 200, retryAfter: null, body: '{"external_id":"ok-1"}', latencyMs: 3 });
setOutboundNetworkForTests({
  lookup: async () => [{ address: dnsAnswer, family: 4 }],
  transport: async (r) => {
    sent.push(r);
    return respond(r);
  },
});
const workerDeps = () => ({
  lookup: async () => [{ address: dnsAnswer, family: 4 }],
  transport: async (r: TransportRequest) => {
    sent.push(r);
    return respond(r);
  },
  now: () => new Date(),
  random: () => 0.5,
});

// ── request helpers ───────────────────────────────────────────────────────────

const BASE = 'http://127.0.0.1:3000';
function request(method: string, path: string, body?: unknown, opts: { crossSite?: boolean } = {}): Request {
  const headers: Record<string, string> = { 'sec-fetch-site': opts.crossSite ? 'cross-site' : 'same-origin' };
  if (opts.crossSite) headers.origin = 'https://evil.example';
  if (body !== undefined) headers['content-type'] = 'application/json';
  return new Request(`${BASE}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
}
type Handler = (req: Request, ctx: { params: Promise<Record<string, string>> }) => Promise<Response>;
async function call(h: unknown, method: string, params: Record<string, string>, body?: unknown, opts?: { crossSite?: boolean }) {
  const res = await (h as Handler)(request(method, `/api/outbound/${params.clientId}/x`, body, opts), { params: Promise.resolve(params) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null, raw: text };
}

// ── world ─────────────────────────────────────────────────────────────────────

let s: Scenario;
const who: Record<string, string> = {};
const tenants: string[] = [];

async function login(role: 'custom' | 'staff', accessRoleId?: string): Promise<string> {
  const id = randomUUID();
  await query(`INSERT INTO "user" (id, name, email, "emailVerified") VALUES ($1,$2,$3,true)`, [id, `U ${id.slice(0, 6)}`, `${id.slice(0, 8)}@test.local`]);
  if (role === 'staff') {
    await query(`INSERT INTO tenant_members (tenant_id, user_id, role, member_client_id, client_role, scheduling_site_id, scheduling_staff_id) VALUES ($1,$2,'member',$3,'staff',$4,$5)`, [s.tenantId, id, s.clientId, s.siteId, s.staffA]);
  } else {
    await query(`INSERT INTO tenant_members (tenant_id, user_id, role, member_client_id, client_role, access_role_id) VALUES ($1,$2,'member',$3,'custom',$4)`, [s.tenantId, id, s.clientId, accessRoleId]);
  }
  return id;
}

before(async () => {
  s = await seedScenario({ enableScheduling: true, enableCrm: true });
  tenants.push(s.tenantId);
  who.agency = await seedMember(s.tenantId, { role: 'owner' });
  who.admin = await seedMember(s.tenantId, { role: 'admin' });
  who.owner = await seedMember(s.tenantId, { role: 'member', clientId: s.clientId, clientRole: 'owner' });
  who.ownerB = await seedMember(s.tenantId, { role: 'member', clientId: s.otherClientId, clientRole: 'owner' });
  who.setter = await seedMember(s.tenantId, { role: 'member', clientId: s.clientId, clientRole: 'setter' });
  who.staff = await login('staff');
  const everything = await createAccessRole({
    tenantId: s.tenantId, clientId: s.clientId, name: 'Todo', description: 'todo', permissions: [...BUSINESS_GRANTABLE_KEYS],
    actorUserId: who.agency, actorEmail: null, auditChanges: {},
  });
  assert.ok(everything.ok);
  who.customAll = await login('custom', everything.ok ? everything.id : '');
  // A role row that smuggles the key past the editor (direct DB write): still nothing.
  const smuggled = await createAccessRole({
    tenantId: s.tenantId, clientId: s.clientId, name: 'Contrabando', description: 'x', permissions: ['automations.view'],
    actorUserId: who.agency, actorEmail: null, auditChanges: {},
  });
  assert.ok(smuggled.ok);
  if (smuggled.ok) await query(`INSERT INTO access_role_permissions (role_id, permission_key) VALUES ($1, 'automations.outbound.manage')`, [smuggled.id]);
  who.customSmuggled = await login('custom', smuggled.ok ? smuggled.id : '');
  // A Dueño whose role the agency adjusted for this business (override) — still has it.
  const t2 = await seedScenario();
  tenants.push(t2.tenantId);
});

after(async () => {
  setOutboundNetworkForTests(null);
  for (const t of tenants) await cleanupTenant(t);
  await closeDb();
});

const A = () => ({ clientId: s.clientId });

// ── the permission matrix, on EVERY route ─────────────────────────────────────

test('permission matrix: Setter, Staff and custom roles get 404 on every route; no session → 401; cross-site → 403', async () => {
  asUser(who.agency);
  const d = await call(R.destinations.POST, 'POST', A(), { name: 'n8n', url: 'https://hooks.example.com/mai' });
  assert.equal(d.status, 201);
  const dst = d.body.destination.id as string;
  const t = await call(R.triggers.POST, 'POST', A(), { name: 'Citas', event_type: 'appointment.created', destination_id: dst });
  assert.equal(t.status, 201);
  const trg = t.body.id as string;
  const dlv = 'dlv_' + randomUUID().replace(/-/g, '');

  const routes: Array<[string, unknown, string, Record<string, string>, unknown?]> = [
    ['registry', R.registry.GET, 'GET', A()],
    ['destinations list', R.destinations.GET, 'GET', A()],
    ['destinations create', R.destinations.POST, 'POST', A(), { name: 'x', url: 'https://hooks.example.com/x' }],
    ['destination get', R.destination.GET, 'GET', { ...A(), destinationId: dst }],
    ['destination patch', R.destination.PATCH, 'PATCH', { ...A(), destinationId: dst }, { name: 'y' }],
    ['destination delete', R.destination.DELETE, 'DELETE', { ...A(), destinationId: dst }],
    ['destination pause', R.destinationAction.POST, 'POST', { ...A(), destinationId: dst, action: 'pause' }],
    ['destination resume', R.destinationAction.POST, 'POST', { ...A(), destinationId: dst, action: 'resume' }],
    ['destination rotate', R.destinationAction.POST, 'POST', { ...A(), destinationId: dst, action: 'rotate-secret' }],
    ['destination test', R.destinationAction.POST, 'POST', { ...A(), destinationId: dst, action: 'test' }, {}],
    ['triggers list', R.triggers.GET, 'GET', A()],
    ['triggers create', R.triggers.POST, 'POST', A(), { name: 'x', event_type: 'appointment.created', destination_id: dst }],
    ['trigger preview (unsaved)', R.triggerPreview.POST, 'POST', A(), { event_type: 'appointment.created' }],
    ['trigger get', R.trigger.GET, 'GET', { ...A(), triggerId: trg }],
    ['trigger patch', R.trigger.PATCH, 'PATCH', { ...A(), triggerId: trg }, { name: 'z' }],
    ['trigger delete', R.trigger.DELETE, 'DELETE', { ...A(), triggerId: trg }],
    ['trigger enable', R.triggerAction.POST, 'POST', { ...A(), triggerId: trg, action: 'enable' }],
    ['trigger disable', R.triggerAction.POST, 'POST', { ...A(), triggerId: trg, action: 'disable' }],
    ['trigger preview', R.triggerAction.POST, 'POST', { ...A(), triggerId: trg, action: 'preview' }],
    ['deliveries list', R.deliveries.GET, 'GET', A()],
    ['delivery get', R.delivery.GET, 'GET', { ...A(), deliveryId: dlv }],
    ['delivery resend', R.resend.POST, 'POST', { ...A(), deliveryId: dlv }],
    ['summary', R.summary.GET, 'GET', A()],
  ];
  assert.equal(routes.length, 23);

  for (const refused of ['setter', 'staff', 'customAll', 'customSmuggled', 'ownerB'] as const) {
    asUser(who[refused]);
    for (const [name, h, method, params, body] of routes) {
      const r = await call(h, method, params, body);
      assert.equal(r.status, 404, `${refused} → ${name}: ${r.status}`);
      assert.deepEqual(r.body, { error: 'forbidden' });
    }
  }
  asUser(null);
  for (const [name, h, method, params, body] of routes) assert.equal((await call(h, method, params, body)).status, 401, `anon → ${name}`);
  asUser(who.owner);
  for (const [name, h, method, params, body] of routes.filter((r) => r[2] !== 'GET')) {
    assert.equal((await call(h, method, params, body, { crossSite: true })).status, 403, `cross-site → ${name}`);
  }
  // Nothing was written by any refused call.
  const n = await query<{ d: number; t: number }>(
    `SELECT (SELECT count(*) FROM outbound_destinations WHERE tenant_id = $1)::int d, (SELECT count(*) FROM outbound_triggers WHERE tenant_id = $1)::int t`,
    [s.tenantId],
  );
  assert.deepEqual(n.rows[0], { d: 1, t: 1 });
});

test('agency (owner and admin) and the Dueño are allowed', async () => {
  for (const ok of ['agency', 'admin', 'owner'] as const) {
    asUser(who[ok]);
    const r = await call(R.registry.GET, 'GET', A());
    assert.equal(r.status, 200, ok);
    assert.equal(r.body.events.length, 8);
    assert.equal((await call(R.destinations.GET, 'GET', A())).status, 200);
    assert.equal((await call(R.summary.GET, 'GET', A())).status, 200);
  }
});

test('system-role overrides: an overridden Dueño keeps it; a Recepción override cannot smuggle it in', async () => {
  const t = await seedScenario();
  tenants.push(t.tenantId);
  const agency = await seedMember(t.tenantId, { role: 'owner' });
  const owner = await seedMember(t.tenantId, { role: 'member', clientId: t.clientId, clientRole: 'owner' });
  const setter = await seedMember(t.tenantId, { role: 'member', clientId: t.clientId, clientRole: 'setter' });
  const base = { tenantId: t.tenantId, clientId: t.clientId, expectedVersion: null, defaultPermissions: [], actorUserId: agency, actorEmail: null };
  assert.ok((await saveSystemRoleOverride({ ...base, systemKey: 'owner', label: 'Dueño', permissions: ['agenda.view'] })).ok);
  assert.ok((await saveSystemRoleOverride({ ...base, systemKey: 'setter', label: 'Recepción', permissions: ['agenda.view', 'automations.outbound.manage'] })).ok);
  const C = { clientId: t.clientId };
  asUser(owner);
  assert.equal((await call(R.registry.GET, 'GET', C)).status, 200, 'overridden Dueño still allowed');
  asUser(setter);
  assert.equal((await call(R.registry.GET, 'GET', C)).status, 404, 'a Recepción override row carrying the key grants nothing');
});

test('client isolation: the Dueño of A cannot read or touch B, nor reach B rows through A\'s URL', async () => {
  asUser(who.ownerB);
  const b = await call(R.destinations.POST, 'POST', { clientId: s.otherClientId }, { name: 'B', url: 'https://b.example.com/hook' });
  assert.equal(b.status, 201);
  const bDst = b.body.destination.id as string;
  const bTrg = await call(R.triggers.POST, 'POST', { clientId: s.otherClientId }, { name: 'B', event_type: 'appointment.created', destination_id: bDst });
  assert.equal(bTrg.status, 201);

  asUser(who.owner);
  // B's URL → 404 wholesale.
  assert.equal((await call(R.destinations.GET, 'GET', { clientId: s.otherClientId })).status, 404);
  // A's URL with B's ids → 404 (the SQL scopes by client), nothing changes.
  assert.equal((await call(R.destination.GET, 'GET', { clientId: s.clientId, destinationId: bDst })).status, 404);
  assert.equal((await call(R.destination.PATCH, 'PATCH', { clientId: s.clientId, destinationId: bDst }, { name: 'hacked' })).status, 404);
  assert.equal((await call(R.destination.DELETE, 'DELETE', { clientId: s.clientId, destinationId: bDst })).status, 404);
  assert.equal((await call(R.destinationAction.POST, 'POST', { clientId: s.clientId, destinationId: bDst, action: 'rotate-secret' })).status, 404);
  assert.equal((await call(R.destinationAction.POST, 'POST', { clientId: s.clientId, destinationId: bDst, action: 'test' }, {})).status, 404);
  assert.equal((await call(R.trigger.GET, 'GET', { clientId: s.clientId, triggerId: bTrg.body.id })).status, 404);
  assert.equal((await call(R.triggerAction.POST, 'POST', { clientId: s.clientId, triggerId: bTrg.body.id, action: 'disable' })).status, 404);
  // A trigger of A cannot point at B's destination.
  const cross = await call(R.triggers.POST, 'POST', A(), { name: 'x', event_type: 'appointment.created', destination_id: bDst });
  assert.equal(cross.status, 422);
  // Filters naming B's ids are refused.
  const bSite = (await query<{ id: string }>(`INSERT INTO sites (tenant_id, client_id, slug, name) VALUES ($1, $2, $3, 'B') RETURNING id`, [s.tenantId, s.otherClientId, `b-${randomUUID().slice(0, 8)}`])).rows[0].id;
  const aDst = (await call(R.destinations.GET, 'GET', A())).body.destinations[0].id;
  const badFilter = await call(R.triggers.POST, 'POST', A(), { name: 'x', event_type: 'appointment.created', destination_id: aDst, filters: { site_id: [bSite] } });
  assert.equal(badFilter.status, 422);
  assert.match(badFilter.body.error, /no es de este negocio/);
  // A's lists never show B's rows.
  const listA = await call(R.destinations.GET, 'GET', A());
  assert.ok(!listA.body.destinations.some((d: { id: string }) => d.id === bDst));
  const still = await query<{ name: string }>(`SELECT name FROM outbound_destinations WHERE id = $1`, [bDst]);
  assert.equal(still.rows[0].name, 'B');
});

// ── destinations ──────────────────────────────────────────────────────────────

test('destination: secret returned once (whsec_), never listed again, encrypted at rest, never in the audit', async () => {
  asUser(who.owner);
  const c = await call(R.destinations.POST, 'POST', A(), { name: 'Make', url: 'https://hook.make.example.com/abc' });
  assert.equal(c.status, 201);
  const secret = c.body.secret as string;
  assert.match(secret, /^whsec_/);
  const id = c.body.destination.id;
  const list = await call(R.destinations.GET, 'GET', A());
  const get = await call(R.destination.GET, 'GET', { ...A(), destinationId: id });
  for (const r of [list, get]) {
    assert.ok(!r.raw.includes(secret), 'the secret is never returned again');
    assert.ok(!r.raw.includes('secret_encrypted'));
  }
  const row = (await query<{ secret_encrypted: string }>(`SELECT secret_encrypted FROM outbound_destinations WHERE id = $1`, [id])).rows[0];
  assert.notEqual(row.secret_encrypted, secret);
  assert.equal(decrypt(row.secret_encrypted), secret, 'AES-256-GCM, decryptable by the signer');
  const rot = await call(R.destinationAction.POST, 'POST', { ...A(), destinationId: id, action: 'rotate-secret' });
  assert.equal(rot.status, 200);
  assert.notEqual(rot.body.secret, secret);
  assert.ok(rot.body.destination.previous_secret_expires_at);
  const audit = await query<{ action: string; before: unknown; after: unknown }>(`SELECT action, before, after FROM outbound_config_audit WHERE target_id = $1 ORDER BY created_at`, [id]);
  assert.deepEqual(audit.rows.map((a) => a.action), ['destination.created', 'destination.secret_rotated']);
  const auditText = JSON.stringify(audit.rows);
  assert.ok(!auditText.includes(secret) && !auditText.includes(rot.body.secret) && !auditText.includes(row.secret_encrypted), 'no secret in the audit');
});

test('destination URL validation on save: SSRF policy, DNS resolving to a private IP refused', async () => {
  asUser(who.owner);
  for (const url of ['http://hooks.example.com/x', 'https://hooks.example.com:8080/x', 'https://10.0.0.1/x', 'https://svc.railway.internal/x', 'https://localhost/x']) {
    const r = await call(R.destinations.POST, 'POST', A(), { name: 'bad', url });
    assert.equal(r.status, 422, url);
  }
  dnsAnswer = '192.168.1.20';
  const r = await call(R.destinations.POST, 'POST', A(), { name: 'rebind', url: 'https://looks-public.example.com/x' });
  assert.equal(r.status, 422);
  assert.match(r.body.error, /interna o privada/);
  dnsAnswer = '93.184.216.34';
  const patch = await call(R.destination.PATCH, 'PATCH', { ...A(), destinationId: (await call(R.destinations.GET, 'GET', A())).body.destinations[0].id }, { url: 'https://169.254.169.254/latest' });
  assert.equal(patch.status, 422);
});

test('limits: 20 destinations and 50 triggers per client, enforced server-side', async () => {
  const t = await seedScenario();
  tenants.push(t.tenantId);
  const agency = await seedMember(t.tenantId, { role: 'owner' });
  asUser(agency);
  const C = { clientId: t.clientId };
  let first = '';
  for (let i = 0; i < 20; i++) {
    const r = await call(R.destinations.POST, 'POST', C, { name: `d${i}`, url: `https://h${i}.example.com/x` });
    assert.equal(r.status, 201, `dest ${i}`);
    first ||= r.body.destination.id;
  }
  assert.equal((await call(R.destinations.POST, 'POST', C, { name: 'd21', url: 'https://h21.example.com/x' })).status, 409);
  for (let i = 0; i < 50; i++) {
    const r = await call(R.triggers.POST, 'POST', C, { name: `t${i}`, event_type: 'payment.recorded', destination_id: first, enabled: false });
    assert.equal(r.status, 201, `trigger ${i}`);
  }
  assert.equal((await call(R.triggers.POST, 'POST', C, { name: 't51', event_type: 'payment.recorded', destination_id: first })).status, 409);
});

test('delete destination refused while an enabled trigger uses it; allowed once disabled', async () => {
  asUser(who.owner);
  const d = await call(R.destinations.POST, 'POST', A(), { name: 'del', url: 'https://del.example.com/x' });
  const t = await call(R.triggers.POST, 'POST', A(), { name: 'del', event_type: 'appointment.cancelled', destination_id: d.body.destination.id });
  const P = { ...A(), destinationId: d.body.destination.id };
  const refused = await call(R.destination.DELETE, 'DELETE', P);
  assert.equal(refused.status, 409);
  assert.equal((await call(R.triggerAction.POST, 'POST', { ...A(), triggerId: t.body.id, action: 'disable' })).status, 200);
  assert.equal((await call(R.destination.DELETE, 'DELETE', P)).status, 200);
  assert.equal((await call(R.destination.GET, 'GET', P)).status, 404);
  assert.equal((await call(R.triggerAction.POST, 'POST', { ...A(), triggerId: t.body.id, action: 'enable' })).status, 409, 'cannot re-enable onto a deleted destination');
});

// ── triggers ──────────────────────────────────────────────────────────────────

test('trigger validation: event type from the registry, fields from its catalog, filters typed; defaults when omitted', async () => {
  asUser(who.owner);
  const dst = (await call(R.destinations.GET, 'GET', A())).body.destinations[0].id;
  const bad = [
    { name: 'x', event_type: 'contact.created', destination_id: dst },
    { name: 'x', event_type: 'appointment.created', destination_id: dst, fields: ['payment.amount'] },
    { name: 'x', event_type: 'appointment.created', destination_id: dst, fields: ['staff.commission_pct_services'] },
    { name: 'x', event_type: 'appointment.created', destination_id: dst, filters: { contact_id: [randomUUID()] } },
    { name: 'x', event_type: 'appointment.created', destination_id: dst, filters: { booking_channel: ['fax'] } },
    { name: '', event_type: 'appointment.created', destination_id: dst },
    { name: 'x', event_type: 'appointment.created', destination_id: randomUUID() },
  ];
  for (const b of bad) assert.equal((await call(R.triggers.POST, 'POST', A(), b)).status, 422, JSON.stringify(b));
  const ok = await call(R.triggers.POST, 'POST', A(), { name: 'Reservas WA', event_type: 'appointment.created', destination_id: dst, filters: { booking_channel: ['whatsapp'], staff_id: [s.staffA] } });
  assert.equal(ok.status, 201);
  assert.deepEqual(ok.body.fields, ['appointment.id', 'appointment.status', 'appointment.starts_at', 'appointment.starts_at_local_text', 'appointment.booking_channel', 'service.name', 'staff.name', 'site.name', 'contact.id']);
  assert.equal(ok.body.kind, 'event');
  const changeType = await call(R.trigger.PATCH, 'PATCH', { ...A(), triggerId: ok.body.id }, { event_type: 'appointment.cancelled' });
  assert.equal(changeType.status, 422, 'event type is fixed');
  const upd = await call(R.trigger.PATCH, 'PATCH', { ...A(), triggerId: ok.body.id }, { fields: ['appointment.id', 'contact.phone'] });
  assert.equal(upd.status, 200);
  assert.deepEqual(upd.body.fields, ['appointment.id', 'contact.phone']);
  const audit = await query<{ action: string }>(`SELECT action FROM outbound_config_audit WHERE target_id = $1 ORDER BY created_at`, [ok.body.id]);
  assert.deepEqual(audit.rows.map((a) => a.action), ['trigger.created', 'trigger.updated']);
});

test('preview: built from the most recent REAL record, returned only — nothing sent, nothing stored', async () => {
  asUser(who.owner);
  const before = sent.length;
  const deliveriesBefore = (await query<{ n: number }>(`SELECT count(*)::int n FROM outbound_deliveries WHERE tenant_id = $1`, [s.tenantId])).rows[0].n;
  const empty = await call(R.triggerPreview.POST, 'POST', A(), { event_type: 'payment.recorded' });
  assert.equal(empty.status, 200);
  assert.equal(empty.body.payload, null);
  const day = upcomingWeekday(WED, 7);
  const appt = await createAppointment({
    tenantId: s.tenantId, siteId: s.siteId, serviceId: s.serviceBeard, staffId: s.staffA, startAt: localWallClockToUtc(`${day}T15:00`, 'America/Bogota'),
    origin: 'internal', createdByType: 'agent', scopeClientId: s.clientId, customerName: 'Ana Real', customerPhone: '+573005550000', channel: 'whatsapp',
    now: new Date(Date.now() - 60_000),
  });
  assert.ok(appt.ok);
  const p = await call(R.triggerPreview.POST, 'POST', A(), { event_type: 'appointment.created', fields: ['appointment.id', 'appointment.starts_at_local_time', 'contact.first_name'] });
  assert.equal(p.status, 200);
  assert.deepEqual(p.body.payload.data, { appointment: { id: appt.ok ? appt.value.id : '', starts_at_local_time: '3:00 p. m.' }, contact: { first_name: 'Ana' } });
  assert.equal(sent.length, before, 'nothing sent');
  const deliveriesAfter = (await query<{ n: number }>(`SELECT count(*)::int n FROM outbound_deliveries WHERE tenant_id = $1`, [s.tenantId])).rows[0].n;
  assert.equal(deliveriesAfter, deliveriesBefore, 'nothing stored');
});

// ── test send ─────────────────────────────────────────────────────────────────

test('test send: fabricated data, "test": true, signed, no retries, excluded from summary + auto-pause', async () => {
  asUser(who.owner);
  const d = await call(R.destinations.POST, 'POST', A(), { name: 'Probar', url: 'https://probar.example.com/x' });
  const secret = d.body.secret as string;
  const P = { ...A(), destinationId: d.body.destination.id, action: 'test' };
  sent.length = 0;
  const r = await call(R.destinationAction.POST, 'POST', P, { event_type: 'appointment.created' });
  assert.equal(r.status, 200);
  assert.equal(r.body.status, 'succeeded');
  assert.equal(r.body.is_test, true);
  assert.equal(r.body.external_id, 'ok-1');
  assert.equal(sent.length, 1);
  const body = JSON.parse(sent[0].body);
  assert.equal(body.test, true);
  assert.ok(verifySignature({ header: sent[0].headers['MAI-Signature'], rawBody: sent[0].body, secret }));
  // No real customer data: the fabricated contact only — and the defaults carry no personal field.
  assert.ok(!sent[0].body.includes('Ana Real') && !sent[0].body.includes('+573005550000'));
  // With a trigger that asks for the personal fields, they are the FABRICATED ones.
  const trg = await call(R.triggers.POST, 'POST', A(), { name: 'Pers', event_type: 'appointment.created', destination_id: d.body.destination.id, fields: ['contact.name', 'contact.phone', 'appointment.starts_at_local_time'] });
  await query(`UPDATE outbound_deliveries SET created_at = now() - interval '1 minute' WHERE destination_id = $1 AND is_test`, [d.body.destination.id]);
  const r2 = await call(R.destinationAction.POST, 'POST', P, { trigger_id: trg.body.id });
  assert.equal(r2.status, 200);
  const body2 = JSON.parse(sent[1].body);
  assert.deepEqual(body2.data.contact, { name: 'Cliente de prueba', phone: '+573000000000' });
  assert.equal(body2.data.appointment.starts_at_local_time, '3:00 p. m.');
  // Rate limited (one per destination per 10 s).
  assert.equal((await call(R.destinationAction.POST, 'POST', P, {})).status, 429);
  // A failing test: failed, not retried, not counted against the destination.
  respond = () => ({ kind: 'response', status: 500, retryAfter: null, body: 'boom', latencyMs: 2 });
  await query(`UPDATE outbound_deliveries SET created_at = now() - interval '1 minute' WHERE destination_id = $1 AND is_test`, [d.body.destination.id]);
  const r3 = await call(R.destinationAction.POST, 'POST', P, {});
  assert.equal(r3.body.status, 'failed', 'tests never retry');
  respond = () => ({ kind: 'response', status: 200, retryAfter: null, body: '{"external_id":"ok-1"}', latencyMs: 3 });
  const dest = (await query<{ consecutive_failures: number }>(`SELECT consecutive_failures FROM outbound_destinations WHERE id = $1`, [d.body.destination.id])).rows[0];
  assert.equal(dest.consecutive_failures, 0, 'tests do not count for auto-pause');
  const sum = await call(R.summary.GET, 'GET', A());
  assert.ok(!sum.body.destinations.some((x: { id: string }) => x.id === d.body.destination.id), 'tests excluded from the summary');
  const list = await call(R.deliveries.GET, 'GET', A());
  assert.ok(!list.body.deliveries.some((x: { is_test: boolean }) => x.is_test), 'tests excluded from the list by default');
  const withTests = await R.deliveries.GET(new Request(`${BASE}/api/outbound/${s.clientId}/deliveries?include_tests=1`), { params: Promise.resolve(A()) });
  assert.ok(((await withTests.json()) as { deliveries: Array<{ is_test: boolean }> }).deliveries.some((x) => x.is_test));
});

test('test send from the web goes through the worker\'s send path: DNS re-checked, pinned address, no redirects', async () => {
  asUser(who.owner);
  dnsAnswer = '93.184.216.34';
  const d = await call(R.destinations.POST, 'POST', A(), { name: 'Rebind', url: 'https://rebind.example.com/x' });
  assert.equal(d.status, 201);
  const P = { ...A(), destinationId: d.body.destination.id, action: 'test' };
  const age = () => query(`UPDATE outbound_deliveries SET created_at = now() - interval '1 minute' WHERE destination_id = $1 AND is_test`, [d.body.destination.id]);

  // Public at save → the request is pinned to the address that was checked (never re-resolved).
  sent.length = 0;
  const ok = await call(R.destinationAction.POST, 'POST', P, {});
  assert.equal(ok.body.status, 'succeeded');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].address, '93.184.216.34');
  assert.equal(sent[0].url.hostname, 'rebind.example.com');

  // DNS now answers a private address (rebinding) → refused at send time, nothing leaves MAI.
  await age();
  sent.length = 0;
  dnsAnswer = '169.254.169.254';
  const blocked = await call(R.destinationAction.POST, 'POST', P, {});
  assert.equal(blocked.body.status, 'failed');
  assert.match(blocked.body.last_error, /interna o privada/);
  assert.equal(sent.length, 0, 'no request is made to a private address');
  dnsAnswer = '93.184.216.34';

  // A redirect is not followed: one request, recorded as failed.
  await age();
  sent.length = 0;
  respond = () => ({ kind: 'response', status: 302, retryAfter: null, body: '', latencyMs: 1 });
  const redirected = await call(R.destinationAction.POST, 'POST', P, {});
  respond = () => ({ kind: 'response', status: 200, retryAfter: null, body: '{"external_id":"ok-1"}', latencyMs: 3 });
  assert.equal(redirected.body.status, 'failed');
  assert.equal(redirected.body.last_error, 'La dirección redirige; usa la URL final.');
  assert.equal(sent.length, 1);
});

// ── deliveries, resend, summary, rotation end to end ──────────────────────────

test('deliveries: list + detail with attempts, resend = NEW delivery id (rate-limited), summary counts real only', async () => {
  const t = await seedScenario();
  tenants.push(t.tenantId);
  const agency = await seedMember(t.tenantId, { role: 'owner' });
  asUser(agency);
  const C = { clientId: t.clientId };
  const d = await call(R.destinations.POST, 'POST', C, { name: 'n8n', url: 'https://n8n.example.com/webhook/mai' });
  const secret = d.body.secret as string;
  const trg = await call(R.triggers.POST, 'POST', C, { name: 'Todo', event_type: 'appointment.created', destination_id: d.body.destination.id, fields: ['appointment.id'] });
  for (let i = 0; i < 3; i++) {
    await withTransaction((c) => emitOutboundEvent(c, { tenantId: t.tenantId, clientId: t.clientId, type: 'appointment.created', entityType: 'appointment', entityId: `x${i}`, snapshot: { 'appointment.id': `x${i}` }, source: 'bot', isTestData: false }));
  }
  await runFanoutOnce({ tenantId: t.tenantId });
  sent.length = 0;
  await runDispatchOnce(workerDeps(), { tenantId: t.tenantId });
  assert.equal(sent.length, 3);

  const page1 = await R.deliveries.GET(new Request(`${BASE}/api/outbound/${t.clientId}/deliveries?limit=2&trigger_id=${trg.body.id}&status=succeeded`), { params: Promise.resolve(C) });
  const p1 = (await page1.json()) as { deliveries: Array<{ id: string }>; next_cursor: string };
  assert.equal(p1.deliveries.length, 2);
  assert.ok(p1.next_cursor);
  const page2 = await R.deliveries.GET(new Request(`${BASE}/api/outbound/${t.clientId}/deliveries?limit=2&cursor=${p1.next_cursor}`), { params: Promise.resolve(C) });
  const p2 = (await page2.json()) as { deliveries: Array<{ id: string }>; next_cursor: string | null };
  assert.equal(p2.deliveries.length, 1);
  assert.equal(new Set([...p1.deliveries, ...p2.deliveries].map((x) => x.id)).size, 3);

  const id = p1.deliveries[0].id;
  assert.match(id, /^dlv_/);
  const detail = await call(R.delivery.GET, 'GET', { ...C, deliveryId: id });
  assert.equal(detail.status, 200);
  assert.equal(detail.body.attempts.length, 1);
  assert.equal(detail.body.attempts[0].status_code, 200);
  assert.equal(detail.body.payload.delivery_id, id);

  const re = await call(R.resend.POST, 'POST', { ...C, deliveryId: id });
  assert.equal(re.status, 201);
  assert.notEqual(re.body.id, id, 'a resend gets a NEW delivery id');
  assert.equal(re.body.resent_from_delivery_id, id);
  assert.equal((await call(R.resend.POST, 'POST', { ...C, deliveryId: id })).status, 429, '1 per delivery per minute');
  sent.length = 0;
  await runDispatchOnce(workerDeps(), { tenantId: t.tenantId });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].headers['MAI-Delivery-Id'], re.body.id);
  assert.equal(JSON.parse(sent[0].body).delivery_id, re.body.id, 'the body carries the new id too');
  assert.equal(JSON.parse(sent[0].body).id, detail.body.payload.id, 'same event id');
  assert.ok(verifySignature({ header: sent[0].headers['MAI-Signature'], rawBody: sent[0].body, secret }));

  const sum = await call(R.summary.GET, 'GET', C);
  const ts = sum.body.triggers.find((x: { id: string }) => x.id === trg.body.id);
  assert.equal(ts.total_7d, 4);
  assert.equal(ts.succeeded_7d, 4);
  assert.equal(ts.success_rate_7d, 1);
  assert.equal(ts.last_status, 'succeeded');
});

test('rotation: both secrets sign during the grace window; after it the previous secret no longer verifies', async () => {
  const t = await seedScenario();
  tenants.push(t.tenantId);
  const agency = await seedMember(t.tenantId, { role: 'owner' });
  asUser(agency);
  const C = { clientId: t.clientId };
  const d = await call(R.destinations.POST, 'POST', C, { name: 'rot', url: 'https://rot.example.com/x' });
  const oldSecret = d.body.secret as string;
  await call(R.triggers.POST, 'POST', C, { name: 'r', event_type: 'appointment.created', destination_id: d.body.destination.id, fields: ['appointment.id'] });
  const rot = await call(R.destinationAction.POST, 'POST', { ...C, destinationId: d.body.destination.id, action: 'rotate-secret' });
  const newSecret = rot.body.secret as string;
  const emitOne = async (k: string) => {
    await withTransaction((c) => emitOutboundEvent(c, { tenantId: t.tenantId, clientId: t.clientId, type: 'appointment.created', entityType: 'appointment', entityId: k, snapshot: { 'appointment.id': k }, source: 'bot', isTestData: false }));
    await runFanoutOnce({ tenantId: t.tenantId });
    sent.length = 0;
    await runDispatchOnce(workerDeps(), { tenantId: t.tenantId });
    return sent[0];
  };
  const during = await emitOne('during');
  assert.equal(during.headers['MAI-Signature'].split(',').filter((p) => p.startsWith('v1=')).length, 2);
  assert.ok(verifySignature({ header: during.headers['MAI-Signature'], rawBody: during.body, secret: newSecret }));
  assert.ok(verifySignature({ header: during.headers['MAI-Signature'], rawBody: during.body, secret: oldSecret }));
  await query(`UPDATE outbound_destinations SET previous_secret_expires_at = now() - interval '1 second' WHERE id = $1`, [d.body.destination.id]);
  const afterGrace = await emitOne('after');
  assert.equal(afterGrace.headers['MAI-Signature'].split(',').filter((p) => p.startsWith('v1=')).length, 1);
  assert.ok(verifySignature({ header: afterGrace.headers['MAI-Signature'], rawBody: afterGrace.body, secret: newSecret }));
  assert.ok(!verifySignature({ header: afterGrace.headers['MAI-Signature'], rawBody: afterGrace.body, secret: oldSecret }), 'previous secret rejected after the grace period');
  const view = await call(R.destination.GET, 'GET', { ...C, destinationId: d.body.destination.id });
  assert.equal(view.body.previous_secret_expires_at, null);
});

test('pause / resume: resuming an auto-paused destination clears the streak (manual only)', async () => {
  asUser(who.owner);
  const d = await call(R.destinations.POST, 'POST', A(), { name: 'pr', url: 'https://pr.example.com/x' });
  const id = d.body.destination.id;
  await query(`UPDATE outbound_destinations SET status = 'auto_paused', consecutive_failures = 20, auto_paused_at = now(), auto_paused_reason = '20 intentos fallidos seguidos.' WHERE id = $1`, [id]);
  const r = await call(R.destinationAction.POST, 'POST', { ...A(), destinationId: id, action: 'resume' });
  assert.equal(r.status, 200);
  assert.equal(r.body.status, 'active');
  assert.equal(r.body.consecutive_failures, 0);
  assert.equal(r.body.auto_paused_reason, null);
  const p = await call(R.destinationAction.POST, 'POST', { ...A(), destinationId: id, action: 'pause' });
  assert.equal(p.body.status, 'paused');
  const audit = await query<{ action: string }>(`SELECT action FROM outbound_config_audit WHERE target_id = $1 ORDER BY created_at`, [id]);
  assert.deepEqual(audit.rows.map((a) => a.action), ['destination.created', 'destination.resumed', 'destination.paused']);
});
