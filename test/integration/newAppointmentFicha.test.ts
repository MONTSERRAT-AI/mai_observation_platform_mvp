import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { resolve as resolvePath } from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, before, mock, test } from 'node:test';
import { query } from '../../src/db/client.js';
import { cleanupTenant, closeDb, seedMember, seedScenario, type Scenario } from './fixtures.js';
import { listAppointments } from '../../src/db/repositories/scheduling/appointments.js';
import { listEventsSince } from '../../src/db/repositories/scheduling/events.js';

/**
 * ux-4 C — «Nueva cita» books through the EXISTING chokepoint, exactly as the drawer does it:
 *   1. the client rows come from the booking search, with the identity built on the server
 *      (formatted phone, else @usuario — never a raw channel id);
 *   2. the times come from the REAL availability engine (the internal availability route — the
 *      same engine the bot and the booking page use), and an empty day says why (explain=1);
 *   3. «Agendar» is createManualAppointmentAction: the appointment is in the agenda's own read,
 *      the realtime `appointment.created` event is recorded, and the outbound
 *      `appointment.created` event (what automations and reminders hang off) is emitted.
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

const { createManualAppointmentAction, searchSchedulingContactsAction } = await import('../../web/lib/schedulingActions.js');
const { GET: InternalAvailability } = await import('../../web/app/api/scheduling/internal/availability/route.js');

const OPEN = Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri', 'sat'].map((d) => [d, [{ start: '09:00', end: '18:00' }]]));
let s: Scenario;
let owner: string;
let contactId: string;
const one = async <T>(sql: string, params: unknown[]): Promise<T> => (await query<T>(sql, params)).rows[0];

after(async () => {
  if (s) await cleanupTenant(s.tenantId);
  await closeDb();
});
before(async () => {
  s = await seedScenario({ enableScheduling: true, enableCrm: true, openingHours: OPEN as never });
  owner = await seedMember(s.tenantId, { role: 'member', clientId: s.clientId, clientRole: 'owner' });
  CURRENT = { id: owner, email: 'owner@test.local' };
  contactId = (await one<{ id: string }>(
    `INSERT INTO contacts (tenant_id, client_id, channel, channel_user_id, name, phone_e164, whatsapp_username)
       VALUES ($1,$2,'whatsapp','CO.NUEVA1234567','Laura Gómez','+573001234567','laura.g') RETURNING id`,
    [s.tenantId, s.clientId],
  )).id;
  await query(
    `INSERT INTO contacts (tenant_id, client_id, channel, channel_user_id, name, whatsapp_username) VALUES ($1,$2,'whatsapp','CO.NUEVA7654321',NULL,'solo.usuario')`,
    [s.tenantId, s.clientId],
  );
});

/** The next weekday (Mon–Sat) at least two days out, as a site day key (the site is UTC in fixtures unless set). */
async function siteDay(offsetDays: number): Promise<{ from: string; to: string; day: string }> {
  const tz = (await one<{ timezone: string }>(`SELECT timezone FROM sites WHERE id = $1`, [s.siteId])).timezone;
  let d = new Date(Date.now() + offsetDays * 864e5);
  const dow = () => new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short' }).format(d);
  while (dow() === 'Sun') d = new Date(d.getTime() + 864e5);
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
  return { day, from: new Date(`${day}T00:00:00Z`).toISOString(), to: new Date(new Date(`${day}T00:00:00Z`).getTime() + 2 * 864e5).toISOString() };
}

async function availability(params: Record<string, string>) {
  const p = new URLSearchParams({ client_id: s.clientId, site_id: s.siteId, service_id: s.serviceHaircut, ...params });
  const r = await InternalAvailability(new Request(`http://t/api/scheduling/internal/availability?${p.toString()}`));
  assert.equal(r.status, 200, await r.clone().text());
  return (await r.json()) as { slots: Array<{ start_at: string; staff_id: string; available_staff_ids: string[] }>; days?: Array<{ date: string; summary: string }> };
}

test('step 1: the client rows carry the shared identity line, built on the server', async () => {
  const r = await searchSchedulingContactsAction(s.clientId, 'laura');
  assert.ok(r.ok);
  const laura = r.ok ? r.hits.find((h) => h.id === contactId) : undefined;
  assert.equal(laura?.title, 'Laura Gómez');
  assert.equal(laura?.identityLine, '+57 300 1234567', 'the phone formatted for reading');
  assert.equal(laura?.initials, 'LG');
  const handle = await searchSchedulingContactsAction(s.clientId, 'solo.usuario');
  assert.ok(handle.ok && handle.hits[0]?.title === '@solo.usuario', 'no name → @usuario, never a raw id');
  assert.ok(handle.ok && !JSON.stringify(handle.hits).includes('"title":"CO.'), 'a channel id is never the name');
});

test('step 2 → 3: a real slot from the engine books through the chokepoint, lands in the agenda and emits appointment.created', async () => {
  const { from, to } = await siteDay(2);
  const { slots } = await availability({ from, to });
  assert.ok(slots.length > 0, 'the engine offers times');
  const slot = slots[0];
  const before = await listEventsSince(s.tenantId, null, { siteId: s.siteId });
  const r = await createManualAppointmentAction(s.clientId, {
    siteId: s.siteId,
    serviceId: s.serviceHaircut,
    staffId: slot.staff_id,
    startAt: slot.start_at,
    contactId,
    idempotencyKey: randomUUID(),
  });
  assert.ok(r.ok, r.ok ? '' : r.error);
  if (!r.ok) return;
  // In the agenda's own read for that site.
  const agenda = await listAppointments(s.tenantId, { siteId: s.siteId, clientId: s.clientId, from: new Date(from), to: new Date(to) });
  const booked = agenda.find((a) => a.id === r.id);
  assert.ok(booked, 'it appears in the agenda');
  assert.equal(booked?.contact_id, contactId);
  assert.equal(booked?.origin, 'internal', 'a desk booking («Mostrador»)');
  // The realtime agenda event and the outbound event automations and reminders listen to.
  const events = await listEventsSince(s.tenantId, before[before.length - 1]?.seq ?? null, { siteId: s.siteId });
  assert.ok(events.some((e) => e.event_type === 'appointment.created'), 'realtime appointment.created');
  const outbound = await query<{ type: string }>(`SELECT type FROM outbound_events WHERE entity_type = 'appointment' AND entity_id = $1`, [r.id]);
  assert.ok(outbound.rows.some((e) => e.type === 'appointment.created'), 'outbound appointment.created');
  // The same slot is no longer offered for that professional.
  const again = await availability({ from, to, staff_id: slot.staff_id });
  assert.ok(!again.slots.some((x) => x.start_at === slot.start_at), 'the engine stops offering the taken time');
});

test('an empty day says why, in the engine\'s own codes: the site is closed on Sunday', async () => {
  const tz = (await one<{ timezone: string }>(`SELECT timezone FROM sites WHERE id = $1`, [s.siteId])).timezone;
  let d = new Date(Date.now() + 3 * 864e5);
  while (new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short' }).format(d) !== 'Sun') d = new Date(d.getTime() + 864e5);
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
  const r = await availability({ from: new Date(`${day}T00:00:00Z`).toISOString(), to: new Date(new Date(`${day}T00:00:00Z`).getTime() + 864e5).toISOString(), staff_id: s.staffA, explain: '1' });
  assert.equal(r.slots.length, 0);
  const summary = r.days?.find((x) => x.date === day)?.summary;
  assert.equal(summary, 'site_closed_day');
  const { newAppointmentEmptyReason } = await import('../../web/lib/rescheduleFlow.js');
  assert.equal(newAppointmentEmptyReason([summary!], 'Ana'), 'La sede está cerrada este día.');
});
