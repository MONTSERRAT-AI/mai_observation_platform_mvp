import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { resolve as resolvePath } from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, mock, test } from 'node:test';
import { query, withTransaction } from '../../src/db/client.js';
import { insertAppointment } from '../../src/db/repositories/scheduling/appointments.js';
import { issueToken } from '../../src/db/repositories/handoffTokens.js';
import { rescheduleAppointment } from '../../src/scheduling/booking.js';
import { localWallClockToUtc } from '../../src/scheduling/timezone.js';
import { cleanupTenant, closeDb, seedMember, seedScenario, seedWorkflow } from './fixtures.js';
import { MON, upcomingWeekday } from './clock.js';

/**
 * FASE 3 · PR A — «Intervalo de horarios» through the REAL routes on PostgreSQL:
 *   - the bot (machine API) and the public page book only on the site's grid; an off-grid or
 *     taken time is refused (same code + status as before) WITH the nearest valid starts
 *     before / after, for the asked professional or any;
 *   - the availability `exact_time` keeps every field it had and only ADDS on_grid /
 *     step_minutes / alternatives;
 *   - the team (agenda «Nueva cita», reschedule) books any minute;
 *   - the setting accepts 15 · 20 · 30 · 60 (or the value already stored).
 * Fixture: Bogotá, open 09:00–18:00 Mon–Sat, grid 30 min, Haircut 60 min, two barbers.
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
const { POST: ReschedulePOST } = await import('../../web/app/api/scheduling/v1/appointments/[id]/reschedule/route.js');
const { POST: PublicPOST } = (await import('../../web/app/api/booking/[slug]/route.js')) as { POST: (req: Request, ctx: { params: Promise<{ slug: string }> }) => Promise<Response> };
const { createManualAppointmentAction } = await import('../../web/lib/schedulingActions.js');
const { updateSiteAction } = await import('../../web/lib/schedulingAdminActions.js');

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

async function fx() {
  const s = await seedScenario({ enableScheduling: true, enableCrm: true });
  tenants.push(s.tenantId);
  await query(`UPDATE staff SET name = 'Falla' WHERE id = $1`, [s.staffA]);
  await query(`UPDATE staff SET name = 'Federico' WHERE id = $1`, [s.staffB]);
  const wfRef = `wf-${s.tenantId.slice(0, 6)}`;
  const { connectionId } = await seedWorkflow(s.tenantId, s.clientId, wfRef);
  const { rawToken } = await issueToken(s.tenantId, connectionId, ['scheduling.read', 'scheduling.write']);
  const owner = await seedMember(s.tenantId, { role: 'member', clientId: s.clientId, clientRole: 'owner' });
  return { ...s, owner, hdr: { Authorization: `Bearer ${rawToken}`, 'x-workflow-ref': wfRef } };
}
type Fx = Awaited<ReturnType<typeof fx>>;

const occupy = (s: Fx, staffId: string, from: string, until: string) =>
  withTransaction(async (client) => {
    const a = at(from);
    const b = at(until);
    return insertAppointment(client, {
      tenantId: s.tenantId, clientId: s.clientId, siteId: s.siteId, contactId: null, sourceConversationId: null,
      staffId, serviceId: s.serviceHaircut, startAt: a, serviceEndAt: b, blockedFrom: a, blockedUntil: b,
      serviceNameSnapshot: 'Haircut', durationMinSnapshot: Math.round((b.getTime() - a.getTime()) / 60000),
      priceSnapshot: '0', bufferBeforeMinSnapshot: 0, bufferAfterMinSnapshot: 0,
      status: 'confirmed', origin: 'internal', createdByType: 'agent', createdByUserId: null, idempotencyKey: null, guest: null,
    });
  });

async function botBook(s: Fx, body: Record<string, unknown>) {
  const res = await BookPOST(new Request('http://t/api/scheduling/v1/appointments', {
    method: 'POST',
    headers: { ...s.hdr, 'content-type': 'application/json', 'idempotency-key': randomUUID() },
    body: JSON.stringify({ site_id: s.siteId, service_id: s.serviceHaircut, customer_name: 'Cliente', customer_phone: '+573005550123', ...body }),
  }));
  return { status: res.status, json: JSON.parse(await res.text()) };
}
const activeAt = async (s: Fx, hhmm: string) =>
  (await query(`SELECT id FROM appointments WHERE tenant_id = $1 AND start_at = $2 AND status IN ('scheduled','confirmed')`, [s.tenantId, at(hhmm)])).rowCount;

test('bot books off the grid (14:15) → 409 unavailable with the nearest 14:00 / 14:30 for that barber', async () => {
  const s = await fx();
  const r = await botBook(s, { day: D, time: '14:15', staff: 'Falla' });
  assert.equal(r.status, 409);
  // Existing fields — unchanged code, a readable message.
  assert.equal(r.json.error.code, 'unavailable');
  assert.match(r.json.error.message, /booking grid: appointments start every 30 minutes/);
  assert.match(r.json.error.message, /Nearest valid times: 14:00 and 14:30/);
  // Additive block.
  const alt = r.json.alternatives;
  assert.equal(alt.on_grid, false);
  assert.equal(alt.step_minutes, 30);
  assert.deepEqual(alt.requested, { day: D, time: '14:15', start_label: alt.requested.start_label });
  assert.equal(alt.before.time, '14:00');
  assert.equal(alt.after.time, '14:30');
  assert.equal(alt.before.day, D);
  assert.equal(alt.before.start_at, at('14:00').toISOString());
  assert.deepEqual(alt.before.staff, [{ id: s.staffA, name: 'Falla' }]);
  assert.equal(await activeAt(s, '14:15'), 0, 'nothing was booked');
  // On the grid it books, exactly as before.
  const ok = await botBook(s, { day: D, time: '14:30', staff: 'Falla' });
  assert.equal(ok.status, 201, JSON.stringify(ok.json));
});

test('a taken on-grid time → alternatives around the appointment; any barber vs the one asked', async () => {
  const s = await fx();
  await occupy(s, s.staffA, '14:00', '15:00');
  const falla = await botBook(s, { day: D, time: '14:00', staff: 'Falla' });
  assert.equal(falla.status, 409);
  assert.equal(falla.json.alternatives.on_grid, true);
  assert.equal(falla.json.alternatives.before.time, '13:00', 'the 60-min service must end by 14:00');
  assert.equal(falla.json.alternatives.after.time, '15:00');
  // Any professional: Federico is free at the neighbouring ticks.
  const any = await botBook(s, { day: D, time: '14:15' });
  assert.equal(any.status, 409);
  assert.equal(any.json.alternatives.before.time, '14:00');
  assert.deepEqual(any.json.alternatives.before.staff.map((x: { name: string }) => x.name), ['Federico']);
});

test('alternatives at the edges of the day: before opening and after the last start', async () => {
  const s = await fx();
  const early = await botBook(s, { day: D, time: '08:10', staff: 'Falla' });
  assert.equal(early.status, 409);
  assert.equal(early.json.alternatives.before, null);
  assert.equal(early.json.alternatives.after.time, '09:00');
  const late = await botBook(s, { day: D, time: '17:15', staff: 'Falla' });
  assert.equal(late.json.alternatives.before.time, '17:00', 'last start that ends by 18:00');
  assert.equal(late.json.alternatives.after, null);
});

test('availability ?at keeps its fields and adds on_grid / step_minutes / alternatives', async () => {
  const s = await fx();
  const p = new URLSearchParams({ site_id: s.siteId, service_id: s.serviceHaircut, staff: 'Falla', from: at('00:00').toISOString(), to: at('23:59').toISOString(), compact: 'true', at: '14:15' });
  const res = await AvailGET(new Request(`http://t/api/scheduling/v1/availability?${p}`, { headers: s.hdr }));
  assert.equal(res.status, 200);
  const json = JSON.parse(await res.text());
  // The response shape the bot reads today is intact.
  for (const k of ['site', 'has_availability', 'free_blocks', 'start_windows', 'start_windows_truncated', 'exact_time', 'slots']) assert.ok(k in json, k);
  for (const k of ['at', 'at_label', 'at_start_at', 'can_start', 'staff']) assert.ok(k in json.exact_time, k);
  assert.equal(json.exact_time.can_start, false);
  assert.deepEqual(json.exact_time.staff, []);
  // Additive.
  assert.equal(json.exact_time.on_grid, false);
  assert.equal(json.exact_time.step_minutes, 30);
  assert.equal(json.exact_time.alternatives.before.time, '14:00');
  assert.equal(json.exact_time.alternatives.after.time, '14:30');
  // Every offered slot is on the grid.
  assert.ok(json.slots.every((x: { time: string }) => /:(00|30)$/.test(x.time)));
  // An on-grid free time can start, as before.
  p.set('at', '14:30');
  const ok = JSON.parse(await (await AvailGET(new Request(`http://t/api/scheduling/v1/availability?${p}`, { headers: s.hdr }))).text());
  assert.equal(ok.exact_time.can_start, true);
  assert.equal(ok.exact_time.on_grid, true);
});

test('bot reschedule off the grid → 409 with alternatives for that move (its own time stays free)', async () => {
  const s = await fx();
  const appt = await occupy(s, s.staffA, '10:00', '11:00');
  const res = await ReschedulePOST(
    new Request(`http://t/api/scheduling/v1/appointments/${appt.id}/reschedule`, {
      method: 'POST', headers: { ...s.hdr, 'content-type': 'application/json' }, body: JSON.stringify({ day: D, time: '10:15' }),
    }),
    { params: Promise.resolve({ id: appt.id }) },
  );
  assert.equal(res.status, 409);
  const json = JSON.parse(await res.text());
  assert.equal(json.error.code, 'unavailable');
  assert.equal(json.alternatives.on_grid, false);
  assert.equal(json.alternatives.before.time, '10:00', 'its own current time is a valid alternative');
  assert.equal(json.alternatives.after.time, '10:30');
  // On the grid the bot moves it.
  const moved = await ReschedulePOST(
    new Request(`http://t/api/scheduling/v1/appointments/${appt.id}/reschedule`, {
      method: 'POST', headers: { ...s.hdr, 'content-type': 'application/json' }, body: JSON.stringify({ day: D, time: '10:30' }),
    }),
    { params: Promise.resolve({ id: appt.id }) },
  );
  assert.equal(moved.status, 200, await moved.clone().text());
});

test('the public booking page refuses an off-grid time with times-only alternatives', async () => {
  const s = await fx();
  CURRENT = null;
  const slug = (await query<{ slug: string }>(`SELECT slug FROM sites WHERE id = $1`, [s.siteId])).rows[0].slug;
  const res = await PublicPOST(
    new Request(`http://localhost/api/booking/${slug}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': `10.7.${Math.floor(Math.random() * 250)}.9`, 'idempotency-key': randomUUID() },
      body: JSON.stringify({ service_id: s.serviceHaircut, staff_id: s.staffA, start_at: at('14:15').toISOString(), customer_name: 'Visitante', customer_phone: `300${String(Date.now()).slice(-7)}`, privacy_accepted: true }),
    }),
    { params: Promise.resolve({ slug }) },
  );
  assert.equal(res.status, 409);
  const json = JSON.parse(await res.text());
  assert.equal(json.error.code, 'slot_taken', 'same code the page already handles');
  assert.match(json.error.message, /cada 30 minutos/);
  assert.equal(json.alternatives.before.time, '14:00');
  assert.equal(json.alternatives.after.time, '14:30');
  assert.deepEqual(Object.keys(json.alternatives.before).sort(), ['day', 'start_at', 'start_label', 'time'], 'no staff ids on the public page');
  assert.equal(await activeAt(s, '14:15'), 0);
});

test('the team books and moves any minute: «Nueva cita» at 14:15, reschedule to 15:10', async () => {
  const s = await fx();
  CURRENT = { id: s.owner, email: `${s.owner.slice(0, 8)}@test.local` };
  const r = await createManualAppointmentAction(s.clientId, {
    siteId: s.siteId, serviceId: s.serviceHaircut, staffId: s.staffA, startAt: at('14:15').toISOString(),
    customerName: 'En recepción', contactMode: 'guest', idempotencyKey: randomUUID(),
  });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(await activeAt(s, '14:15'), 1);
  const id = (await query<{ id: string }>(`SELECT id FROM appointments WHERE tenant_id = $1 AND start_at = $2`, [s.tenantId, at('14:15')])).rows[0].id;
  const moved = await rescheduleAppointment({ tenantId: s.tenantId, appointmentId: id, startAt: at('15:10'), actorType: 'agent', scopeClientId: s.clientId });
  assert.equal(moved.ok, true, JSON.stringify(moved));
  // …but never into what the engine refuses: past closing.
  const late = await rescheduleAppointment({ tenantId: s.tenantId, appointmentId: id, startAt: at('17:10'), actorType: 'agent', scopeClientId: s.clientId });
  assert.equal(late.ok, false);
  CURRENT = null;
});

test('«Intervalo de horarios» accepts 15 · 20 · 30 · 60 or the value already stored', async () => {
  const s = await fx();
  CURRENT = { id: s.owner, email: `${s.owner.slice(0, 8)}@test.local` };
  const cfg = async () => (await query<{ c: Record<string, number> }>(`SELECT scheduling_config c FROM sites WHERE id = $1`, [s.siteId])).rows[0].c;
  const base = await cfg();
  const bad = await updateSiteAction(s.clientId, s.siteId, { schedulingConfig: { ...base, slot_interval_min: 45 } as never });
  assert.equal(bad.ok, false);
  assert.equal((await cfg()).slot_interval_min, 30);
  const ok = await updateSiteAction(s.clientId, s.siteId, { schedulingConfig: { ...base, slot_interval_min: 20 } as never });
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal((await cfg()).slot_interval_min, 20);
  // A site that stores an older value keeps it while another rule is saved.
  await query(`UPDATE sites SET scheduling_config = jsonb_set(scheduling_config, '{slot_interval_min}', '25') WHERE id = $1`, [s.siteId]);
  const keep = await updateSiteAction(s.clientId, s.siteId, { schedulingConfig: { ...(await cfg()), min_notice_min: 60 } as never });
  assert.equal(keep.ok, true, JSON.stringify(keep));
  assert.equal((await cfg()).slot_interval_min, 25);
  CURRENT = null;
});
