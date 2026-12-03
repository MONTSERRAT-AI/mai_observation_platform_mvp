import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { resolve as resolvePath } from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, before, mock, test } from 'node:test';
import { query } from '../../src/db/client.js';
import { cleanupTenant, closeDb, seedMember, seedScenario, seedWorkflow, type Scenario } from './fixtures.js';
import { setClientModuleEnabled } from '../../src/db/repositories/clientModules.js';
import { createAccessRole } from '../../src/db/repositories/accessRoles.js';
import { ensureClientPaymentMethods } from '../../src/db/repositories/scheduling/paymentMethods.js';
import { recordPaymentForCompleted } from '../../src/scheduling/payments.js';
import { SYSTEM_ROLE_PERMISSIONS } from '../../web/lib/permissions/catalog.js';

/**
 * ux-4 B — WHAT THE SERVER RETURNS, per role, for the Agenda's appointment ficha
 * (loadAppointmentFichaAction → lib/ficha/load loadAppointmentRaw → lib/ficha/build). Every
 * hidden field is null before it leaves the server.
 *
 * Roles: agency (tenant owner), Dueño, Recepción (the «setter» system role), Profesional (a login
 * bound to a staff column), a custom role, and Recepción without «Ver cobros».
 *
 * Checked per role: the list price (agenda.view, unchanged — docs/ux/ficha-system.md), Cobro
 * (payments.view only), the origin chip (campaigns.view only), the person and «Conversación» for
 * a MANUAL booking (not only the agent's), the sale (its id, so it opens in the Pipeline ficha),
 * the professional's photo, and who may change the appointment.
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

const { loadAppointmentFichaAction } = await import('../../web/lib/schedulingActions.js');

const one = async <T>(sql: string, params: unknown[]): Promise<T> => (await query<T>(sql, params)).rows[0];

let s: Scenario;
let contactId: string;
let conversationId: string;
let saleId: string;
let manualId: string; // a manual (Mostrador) booking, future, confirmed — no source conversation
let paidId: string; // completed, with a recorded payment
let otherStaffId: string; // another professional's appointment
const who: Record<string, string> = {};

after(async () => {
  if (s) await cleanupTenant(s.tenantId);
  await closeDb();
});

async function login(kind: 'staff' | 'custom', accessRoleId?: string): Promise<string> {
  const id = randomUUID();
  await query(`INSERT INTO "user" (id, name, email, "emailVerified") VALUES ($1,$2,$3,true)`, [id, `U ${id.slice(0, 6)}`, `${id.slice(0, 8)}@test.local`]);
  if (kind === 'staff')
    await query(`INSERT INTO tenant_members (tenant_id, user_id, role, member_client_id, client_role, scheduling_site_id, scheduling_staff_id) VALUES ($1,$2,'member',$3,'staff',$4,$5)`, [s.tenantId, id, s.clientId, s.siteId, s.staffA]);
  else
    await query(`INSERT INTO tenant_members (tenant_id, user_id, role, member_client_id, client_role, access_role_id) VALUES ($1,$2,'member',$3,'custom',$4)`, [s.tenantId, id, s.clientId, accessRoleId]);
  return id;
}
async function customRole(name: string, permissions: string[]): Promise<string> {
  const r = await createAccessRole({ tenantId: s.tenantId, clientId: s.clientId, name, description: name, permissions, actorUserId: who.agency, actorEmail: null, auditChanges: {} });
  assert.ok(r.ok, JSON.stringify(r));
  return r.ok ? r.id : '';
}
async function appt(o: { hours: number; status: string; origin: string; staffId?: string; opportunityId?: string }): Promise<string> {
  const r = await one<{ id: string }>(
    `INSERT INTO appointments (tenant_id, client_id, site_id, staff_id, service_id, contact_id, opportunity_id,
        start_at, service_end_at, blocked_from, blocked_until,
        service_name_snapshot, duration_min_snapshot, price_snapshot, buffer_before_min_snapshot, buffer_after_min_snapshot,
        status, origin, created_by_type)
     VALUES ($1,$2,$3,$4,$5,$6,$7,
        now() + make_interval(hours => $8::int), now() + make_interval(hours => $8::int) + interval '60 min',
        now() + make_interval(hours => $8::int), now() + make_interval(hours => $8::int) + interval '60 min',
        'Corte clásico', 60, '45000', 0, 0, $9, $10, 'agent')
     RETURNING id`,
    [s.tenantId, s.clientId, s.siteId, o.staffId ?? s.staffA, s.serviceHaircut, contactId, o.opportunityId ?? null, o.hours, o.status, o.origin],
  );
  return r.id;
}

before(async () => {
  s = await seedScenario({ enableScheduling: true, enableCrm: true, enableCampaigns: true });
  await setClientModuleEnabled({ tenantId: s.tenantId, clientId: s.clientId, moduleKey: 'inbox', enabled: true });
  who.agency = await seedMember(s.tenantId, { role: 'owner' });
  who.owner = await seedMember(s.tenantId, { role: 'member', clientId: s.clientId, clientRole: 'owner' });
  who.setter = await seedMember(s.tenantId, { role: 'member', clientId: s.clientId, clientRole: 'setter' });
  who.staff = await login('staff');
  who.custom = await login('custom', await customRole('Agenda sin campañas', ['agenda.view', 'agenda.book', 'contacts.view']));
  who.setterNoMoney = await login('custom', await customRole('Recepción sin cobros', [...SYSTEM_ROLE_PERMISSIONS.setter].filter((k) => k !== 'payments.view' && k !== 'payments.record')));

  await query(`UPDATE staff SET public_photo_url = 'https://cdn.example.com/ana.jpg' WHERE id = $1`, [s.staffA]);
  contactId = (await one<{ id: string }>(
    `INSERT INTO contacts (tenant_id, client_id, channel, channel_user_id, name, phone_e164, whatsapp_username, origin_kind)
       VALUES ($1,$2,'whatsapp','CO.STGA1B2C3D4E','Laura Gómez','+573001234567','laura.g','organic_whatsapp') RETURNING id`,
    [s.tenantId, s.clientId],
  )).id;
  await seedWorkflow(s.tenantId, s.clientId, 'wf-appt-ficha');
  conversationId = (await one<{ id: string }>(
    `INSERT INTO conversations (tenant_id, n8n_workflow_id, conversation_ref, contact_id) VALUES ($1,'wf-appt-ficha','CO.STGA1B2C3D4E',$2) RETURNING id`,
    [s.tenantId, contactId],
  )).id;
  saleId = (await one<{ id: string }>(
    `INSERT INTO opportunities (tenant_id, client_id, contact_id, conversation_id, status, stage, lead_at, booked_at)
       VALUES ($1,$2,$3,$4,'open','booked', now() - interval '2 days', now() - interval '1 day') RETURNING id`,
    [s.tenantId, s.clientId, contactId, conversationId],
  )).id;
  manualId = await appt({ hours: 48, status: 'confirmed', origin: 'internal', opportunityId: saleId });
  await ensureClientPaymentMethods(s.tenantId, s.clientId);
  paidId = await appt({ hours: -72, status: 'completed', origin: 'internal' });
  const rec = await recordPaymentForCompleted({ tenantId: s.tenantId, clientId: s.clientId, appointmentId: paidId, draft: { methodKey: 'efectivo', service: {} }, actor: { userId: who.owner } });
  assert.ok(rec.ok, rec.ok ? '' : rec.error);
  otherStaffId = await appt({ hours: 30, status: 'scheduled', origin: 'internal', staffId: s.staffB });
});

async function as(user: string, appointmentId: string) {
  CURRENT = { id: user, email: `${user.slice(0, 8)}@test.local` };
  return loadAppointmentFichaAction(s.clientId, appointmentId);
}
async function view(user: string, appointmentId: string) {
  const r = await as(user, appointmentId);
  assert.ok(r.ok, r.ok ? '' : r.error);
  return r.ok ? r.view : (null as never);
}
const quick = (v: Awaited<ReturnType<typeof view>>) => v.person?.actions.map((a) => `${a.key}:${a.href ? 'on' : 'off'}`) ?? [];

test('agency: price, Cobro, origin, the sale, «Conversación» for a MANUAL booking, photo, «Detalles técnicos»', async () => {
  const v = await view(who.agency, manualId);
  assert.equal(v.rows.bookedVia, 'Mostrador', 'a manual booking');
  assert.match(v.rows.service.price ?? '', /45\.000/, 'list price');
  assert.ok(v.payment, 'Cobro (payments.view)');
  assert.equal(v.rows.origin?.label, 'WhatsApp', 'the person\'s origin chip (campaigns.view)');
  assert.equal(v.rows.staff.staff?.photoUrl, 'https://cdn.example.com/ana.jpg', 'the professional with photo');
  assert.equal(v.person?.identity.identityLine, '+57 300 1234567', 'the formatted phone, never the raw id');
  assert.ok(!JSON.stringify(v.person?.identity).includes('CO.STGA'), 'no raw channel id in the identity');
  // «Conversación» is the first quick action and opens the person's conversation — no agent needed.
  const conv = v.person?.actions[0];
  assert.equal(conv?.key, 'conversation');
  assert.ok(conv?.href?.includes(`c=${conversationId}`), 'the person\'s latest conversation');
  assert.equal(v.person?.sale?.id, saleId, 'the sale, so it opens in the Pipeline ficha');
  assert.ok(v.person?.sale?.href?.includes(`pipeline?opp=${saleId}`), '«Abrir venta» → the Pipeline ficha');
  assert.ok(v.technical, 'agency: «Detalles técnicos»');
  assert.ok(v.stateOptions, 'may change the state');
  assert.deepEqual(v.overflow.map((o) => o.key), ['cancel', 'no_show'], 'cancel / no-show in «Más acciones»');
});

test('Dueño: everything but «Detalles técnicos»; the paid lock says how to unlock (payments.void)', async () => {
  const v = await view(who.owner, manualId);
  assert.ok(v.payment && v.rows.origin && v.person?.sale);
  assert.equal(v.technical, null);
  const paid = await view(who.owner, paidId);
  assert.equal(paid.payment?.stateLabel, 'Cobro registrado');
  assert.match(paid.payment?.total ?? '', /45\.000/);
  assert.match(paid.rows.lockedHint ?? '', /anúlalo para cambiarlos/);
  assert.equal(paid.rows.service.editable, false, 'service locked by the recorded payment');
});

test('Recepción (Setter): price and Cobro (its role has «Ver cobros»), origin, the sale; the lock tells it to ask', async () => {
  const v = await view(who.setter, manualId);
  assert.ok(v.rows.service.price && v.payment && v.rows.origin && v.person?.sale);
  assert.equal(v.technical, null);
  const paid = await view(who.setter, paidId);
  assert.match(paid.rows.lockedHint ?? '', /Pídele al dueño que lo anule/);
});

test('Recepción without «Ver cobros»: no Cobro and no sale amount — not even in the payload', async () => {
  const v = await view(who.setterNoMoney, paidId);
  assert.equal(v.payment, null, 'no Cobro section');
  assert.ok(v.rows.service.price, 'the list price stays at agenda.view (docs/ux/ficha-system.md)');
  assert.equal(v.rows.lockedHint, null, 'it never learns a payment exists');
  const json = JSON.stringify(v);
  assert.ok(!/registrado por|Cobro registrado/.test(json), 'no payment fact anywhere');
  const m = await view(who.setterNoMoney, manualId);
  assert.equal(m.person?.sale?.payment ?? null, null, 'the sale arrives without money');
});

test('Profesional: its own appointment only; no phone, no Inbox or CRM doors, cannot change the professional', async () => {
  const v = await view(who.staff, manualId);
  assert.equal(v.rows.staff.editable, false, 'cannot change the professional');
  assert.equal(v.person?.identity.identityLine ?? null, null, 'no contact point');
  assert.ok(!quick(v).some((q) => q.startsWith('conversation')), 'no Inbox door');
  assert.equal(v.person?.sale ?? null, null, 'no CRM sale');
  assert.equal(v.technical, null);
  assert.equal((await as(who.staff, otherStaffId)).ok, false, 'another professional\'s appointment is refused');
});

test('custom role (agenda + contactos, no campañas, no cobros, no Inbox): no origin, no Cobro, no «Conversación»', async () => {
  const v = await view(who.custom, manualId);
  assert.equal(v.rows.origin, null, 'origin only with campaigns.view');
  assert.equal(v.payment, null, 'Cobro only with payments.view');
  assert.ok(!quick(v).some((q) => q.startsWith('conversation')), 'no Inbox');
  assert.equal(v.person?.sale ?? null, null, 'no pipeline.view → no sale');
  assert.ok(v.rows.service.price, 'list price (agenda.view)');
  assert.ok(v.stateOptions, 'agenda.book: may change the state');
});

test('confirmations say what happens; the «Sin cerrar» notice offers the two outcomes inline', async () => {
  const v = await view(who.owner, manualId);
  const cancel = v.overflow.find((o) => o.key === 'cancel')!;
  assert.match(cancel.confirm.body, /No se le avisa a nadie, salvo que una automatización del negocio lo haga\./);
  assert.deepEqual([...(cancel.confirm.reasons ?? [])], ['Cliente canceló', 'Reprogramará', 'Profesional no disponible', 'Otro']);
  const noShow = v.overflow.find((o) => o.key === 'no_show')!;
  assert.match(noShow.confirm.body, /la venta se marca perdida con el motivo «No asistió»/);
  const late = await appt({ hours: -3, status: 'scheduled', origin: 'public' });
  const lv = await view(who.owner, late);
  assert.equal(lv.notice?.text, 'Sin cerrar: ya terminó y nadie marcó qué pasó. No cuenta como atendida ni como próxima hasta que la cierres.');
  assert.equal(lv.statusLabel, 'Sin cerrar', 'D3');
  assert.deepEqual(lv.notice?.actions, ['completed', 'no_show']);
  assert.equal(lv.rows.bookedVia, 'Reserva en línea', 'a booking-page appointment');
  assert.ok(lv.person?.actions[0]?.href?.includes(`c=${conversationId}`), '«Conversación» for a booking-page appointment too');
});

test('another client\'s or an unknown appointment is refused, indistinguishably', async () => {
  CURRENT = { id: who.agency, email: 'a@test.local' };
  const r = await loadAppointmentFichaAction(s.otherClientId, manualId);
  assert.equal(r.ok, false);
  const u = await loadAppointmentFichaAction(s.clientId, randomUUID());
  assert.equal(u.ok, false);
  assert.equal(r.ok ? '' : r.error, u.ok ? '' : u.error, 'the same answer');
});
