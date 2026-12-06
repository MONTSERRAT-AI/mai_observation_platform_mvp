import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { resolve as resolvePath } from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, mock, test } from 'node:test';
import { query } from '../../src/db/client.js';
import { issueToken } from '../../src/db/repositories/handoffTokens.js';
import { rescheduleAppointment } from '../../src/scheduling/booking.js';
import { localWallClockToUtc } from '../../src/scheduling/timezone.js';
import { cleanupTenant, closeDb, seedMember, seedScenario, seedWorkflow } from './fixtures.js';
import { MON, upcomingWeekday } from './clock.js';

/**
 * FASE 3 · PR B — the closing margin per professional, through the REAL paths on PostgreSQL:
 * the bot (availability ?at + booking), the public booking page, the agenda («Nueva cita»,
 * reschedule) and the settings actions (one professional, «Aplicar a todos», permissions).
 *
 * Fixture: Bogotá, site open 09:00–18:00, Falla works 09:00–17:00, grid 30, Haircut 60 min.
 * Margin 30 → a Haircut at 16:30 ends 17:30 (allowed); 17:00 starts at the end of shift (never).
 */
let CURRENT: { id: string; email: string } | null = null;
mock.module('../../web/lib/session.ts', { namedExports: { getServerSession: async () => (CURRENT ? { user: { id: CURRENT.id, email: CURRENT.email }, session: {} } : null) } });
const reqFromWeb = createRequire(pathToFileURL(resolvePath(process.cwd(), 'web/lib/access.ts')));
const urlOf = (spec: string) => pathToFileURL(reqFromWeb.resolve(spec)).href;
mock.module(urlOf('next/navigation'), { namedExports: { redirect: () => { throw new Error('redirect'); }, notFound: () => { throw new Error('notFound'); } } });
mock.module(urlOf('next/headers'), { namedExports: { headers: async () => new Headers(), cookies: async () => ({ get: () => undefined, getAll: () => [] }) } });
mock.module(urlOf('next/cache'), { namedExports: { revalidatePath: () => {}, revalidateTag: () => {} } });

const { GET: AvailGET } = await import('../../web/app/api/scheduling/v1/availability/route.js');
const { POST: BookPOST } = await import('../../web/app/api/scheduling/v1/appointments/route.js');
const { POST: PublicPOST } = (await import('../../web/app/api/booking/[slug]/route.js')) as { POST: (req: Request, ctx: { params: Promise<{ slug: string }> }) => Promise<Response> };
const { createManualAppointmentAction } = await import('../../web/lib/schedulingActions.js');
const { setClosingMarginAction, applyClosingMarginToAllAction } = await import('../../web/lib/schedulingAdminActions.js');

const savedSecret = process.env.PUBLIC_BOOKING_HASH_SECRET;
process.env.PUBLIC_BOOKING_HASH_SECRET ??= 'test-public-booking-hash-secret-0123456789';
const TZ = 'America/Bogota';
const tenants: string[] = [];
after(async () => {
  if (savedSecret === undefined) delete process.env.PUBLIC_BOOKING_HASH_SECRET;
  for (const t of tenants) await cleanupTenant(t);
  await closeDb();
});

const D = upcomingWeekday(MON, 7);
const at = (hhmm: string) => localWallClockToUtc(`${D}T${hhmm}`, TZ);
const SHIFT = Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri', 'sat'].map((d) => [d, [{ start: '09:00', end: '17:00' }]]));

async function fx() {
  const s = await seedScenario({ enableScheduling: true, enableCrm: true });
  tenants.push(s.tenantId);
  await query(`UPDATE staff SET name = 'Falla', working_hours = $2 WHERE id = $1`, [s.staffA, JSON.stringify(SHIFT)]);
  await query(`UPDATE staff SET name = 'Federico', working_hours = $2 WHERE id = $1`, [s.staffB, JSON.stringify(SHIFT)]);
  const wfRef = `wf-${s.tenantId.slice(0, 6)}`;
  const { connectionId } = await seedWorkflow(s.tenantId, s.clientId, wfRef);
  const { rawToken } = await issueToken(s.tenantId, connectionId, ['scheduling.read', 'scheduling.write']);
  const owner = await seedMember(s.tenantId, { role: 'member', clientId: s.clientId, clientRole: 'owner' });
  const setter = await seedMember(s.tenantId, { role: 'member', clientId: s.clientId, clientRole: 'setter' });
  return { ...s, owner, setter, hdr: { Authorization: `Bearer ${rawToken}`, 'x-workflow-ref': wfRef } };
}
type Fx = Awaited<ReturnType<typeof fx>>;
const asUser = (id: string | null) => { CURRENT = id ? { id, email: `${id.slice(0, 8)}@test.local` } : null; };
const margin = async (s: Fx, id: string) =>
  (await query<{ e: boolean; m: number }>(`SELECT closing_margin_enabled e, closing_margin_min m FROM staff WHERE id = $1`, [id])).rows[0];

async function exactAt(s: Fx, time: string) {
  const p = new URLSearchParams({ site_id: s.siteId, service_id: s.serviceHaircut, staff: 'Falla', from: at('00:00').toISOString(), to: at('23:59').toISOString(), compact: 'true', at: time });
  return JSON.parse(await (await AvailGET(new Request(`http://t/api/scheduling/v1/availability?${p}`, { headers: s.hdr }))).text());
}
async function botBook(s: Fx, time: string) {
  const res = await BookPOST(new Request('http://t/api/scheduling/v1/appointments', {
    method: 'POST',
    headers: { ...s.hdr, 'content-type': 'application/json', 'idempotency-key': randomUUID() },
    body: JSON.stringify({ site_id: s.siteId, service_id: s.serviceHaircut, staff: 'Falla', day: D, time, customer_name: 'Cliente', customer_phone: '+573005550123' }),
  }));
  return { status: res.status, json: JSON.parse(await res.text()) };
}

test('a new professional has the margin OFF (default 20 min remembered) — today\'s behaviour', async () => {
  const s = await fx();
  assert.deepEqual(await margin(s, s.staffA), { e: false, m: 20 });
  const r = await exactAt(s, '16:30');
  assert.equal(r.exact_time.can_start, false, '16:30 + 60 min ends after the 17:00 shift');
  assert.equal(r.exact_time.alternatives.before.time, '16:00');
});

test('bot: with a 30-min margin 16:30 can start and books; 17:00 never; alternatives follow', async () => {
  const s = await fx();
  asUser(s.owner);
  assert.equal((await setClosingMarginAction(s.clientId, s.staffA, { enabled: true, minutes: 30 })).ok, true);
  asUser(null);
  assert.deepEqual(await margin(s, s.staffA), { e: true, m: 30 });
  const ok = await exactAt(s, '16:30');
  assert.equal(ok.exact_time.can_start, true);
  const end = await exactAt(s, '17:00');
  assert.equal(end.exact_time.can_start, false, 'a start at the end of shift is never offered');
  assert.equal(end.exact_time.alternatives.before.time, '16:30');
  assert.equal(end.exact_time.alternatives.after, null);
  const booked = await botBook(s, '16:30');
  assert.equal(booked.status, 201, JSON.stringify(booked.json));
  assert.equal(new Date(booked.json.appointment.service_end_at).getTime(), at('17:30').getTime());
});

test('even after the site closes: shift and site both end 17:00, the service ends 17:30', async () => {
  const s = await fx();
  await query(`UPDATE sites SET opening_hours = $2 WHERE id = $1`, [s.siteId, JSON.stringify(SHIFT)]);
  asUser(s.owner);
  await setClosingMarginAction(s.clientId, s.staffA, { enabled: true, minutes: 30 });
  asUser(null);
  assert.equal((await exactAt(s, '16:30')).exact_time.can_start, true);
});

test('the public booking page applies the same margin', async () => {
  const s = await fx();
  asUser(s.owner);
  await setClosingMarginAction(s.clientId, s.staffA, { enabled: true, minutes: 30 });
  asUser(null);
  const slug = (await query<{ slug: string }>(`SELECT slug FROM sites WHERE id = $1`, [s.siteId])).rows[0].slug;
  const send = (start: string) =>
    PublicPOST(
      new Request(`http://localhost/api/booking/${slug}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': `10.8.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}`, 'idempotency-key': randomUUID() },
        body: JSON.stringify({ service_id: s.serviceHaircut, staff_id: s.staffA, start_at: at(start).toISOString(), customer_name: 'Visitante', customer_phone: `300${String(Date.now()).slice(-7)}`, privacy_accepted: true }),
      }),
      { params: Promise.resolve({ slug }) },
    );
  assert.equal((await send('17:00')).status, 409);
  const ok = await send('16:30');
  assert.equal(ok.status, 201, await ok.clone().text());
});

test('the agenda («Nueva cita», reschedule) applies the same margin at the exact minute', async () => {
  const s = await fx();
  asUser(s.owner);
  await setClosingMarginAction(s.clientId, s.staffA, { enabled: true, minutes: 30 });
  const book = (start: string) =>
    createManualAppointmentAction(s.clientId, {
      siteId: s.siteId, serviceId: s.serviceHaircut, staffId: s.staffA, startAt: at(start).toISOString(),
      customerName: 'En recepción', contactMode: 'guest', idempotencyKey: randomUUID(),
    });
  assert.equal((await book('16:45')).ok, false, 'ends 17:45, past the margin');
  const r = await book('16:25');
  assert.equal(r.ok, true, JSON.stringify(r));
  const id = (await query<{ id: string }>(`SELECT id FROM appointments WHERE tenant_id = $1 AND start_at = $2`, [s.tenantId, at('16:25')])).rows[0].id;
  assert.equal((await rescheduleAppointment({ tenantId: s.tenantId, appointmentId: id, startAt: at('17:00'), actorType: 'agent', scopeClientId: s.clientId })).ok, false);
  assert.equal((await rescheduleAppointment({ tenantId: s.tenantId, appointmentId: id, startAt: at('16:30'), actorType: 'agent', scopeClientId: s.clientId })).ok, true);
  // Turning it off restores today's rule for new bookings.
  await setClosingMarginAction(s.clientId, s.staffA, { enabled: false, minutes: 30 });
  assert.equal((await book('16:20')).ok, false);
  asUser(null);
});

test('«Aplicar este margen a todos los profesionales»: Dueño yes, Recepción no; bad minutes refused', async () => {
  const s = await fx();
  asUser(s.setter);
  assert.equal((await applyClosingMarginToAllAction(s.clientId, s.siteId, { enabled: true, minutes: 15 })).ok, false);
  assert.equal((await setClosingMarginAction(s.clientId, s.staffA, { enabled: true, minutes: 15 })).ok, false);
  assert.deepEqual(await margin(s, s.staffA), { e: false, m: 20 }, 'nothing written');
  asUser(s.owner);
  assert.equal((await setClosingMarginAction(s.clientId, s.staffA, { enabled: true, minutes: 200 })).ok, false);
  const all = await applyClosingMarginToAllAction(s.clientId, s.siteId, { enabled: true, minutes: 15 });
  assert.equal(all.ok, true, JSON.stringify(all));
  assert.equal(all.count, 2);
  assert.deepEqual(await margin(s, s.staffA), { e: true, m: 15 });
  assert.deepEqual(await margin(s, s.staffB), { e: true, m: 15 });
  // Another client's site is not reachable.
  const foreign = await query<{ id: string }>(`SELECT id FROM sites WHERE tenant_id = $1 AND client_id <> $2 LIMIT 1`, [s.tenantId, s.clientId]);
  if (foreign.rows[0]) assert.equal((await applyClosingMarginToAllAction(s.clientId, foreign.rows[0].id, { enabled: true, minutes: 15 })).ok, false);
  asUser(null);
});
