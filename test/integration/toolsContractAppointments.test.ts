import './utcProcess.js';
import { strict as assert } from 'node:assert';
import { after, test } from 'node:test';
import { query } from '../../src/db/client.js';
import { localWallClockToUtc } from '../../src/scheduling/timezone.js';
import { cleanupTenant, closeDb, seedSiteForClient } from './fixtures.js';
import { addDays } from './clock.js';
import {
  at, authCases, BSUID, call, day, one, pushInbound, raw, setupTools, ToolSnapshots, WA, WA_E164,
  type CallOpts, type RouteName, type ToolCtx,
} from './toolsContractHarness.js';

/**
 * saas-3.1 — CONTRACT tests for the APPOINTMENT tools: agendar_cita (POST /appointments),
 * ver_mis_citas (GET /appointments), cancelar_cita (POST /appointments/by-time/cancel) and
 * reprogramar_cita (POST /appointments/by-time/reschedule). Committed passing on the code BEFORE
 * the move to src/tools; they must pass unchanged after it. Each call pins status + exact ordered
 * body + EVERY database effect (snapshot toolsContractAppointments.snapshot.json). Bodies follow
 * the bot's n8n nodes (Idempotency-Key = the wamid; channel whatsapp; channel_user_id and
 * conversation_ref = the sender's wa_id).
 */

const snaps = new ToolSnapshots(new URL('./toolsContractAppointments.snapshot.json', import.meta.url).pathname);
after(async () => { snaps.save(); await closeDb(); });

async function withCtx(fn: (c: ToolCtx) => Promise<void>): Promise<void> {
  const c = await setupTools();
  try { await fn(c); } finally { await cleanupTenant(c.s.tenantId); }
}

async function expectCall(c: ToolCtx, name: string, route: RouteName, o: CallOpts, status: number, bodyTransform?: (b: any) => any): Promise<any> {
  const r = await call(c, route, o);
  snaps.record(c, name, r, {}, bodyTransform);
  assert.equal(r.status, status, `${name}: ${r.text}`);
  if (status >= 400 && status !== 409) assert.deepStrictEqual(r.effects, {}, `${name}: a refused request writes nothing`);
  return r;
}
const err = (r: { json: any }): string => r.json?.error?.code;

/** The agendar_cita body exactly as the n8n node builds it. */
const n8nBook = (c: ToolCtx, over: Record<string, unknown> = {}, ref = WA): Record<string, unknown> => ({
  site_id: c.s.siteId, service: 'Haircut', day: day(c, 0), time: '10:00', channel: 'whatsapp',
  channel_user_id: ref, conversation_ref: ref, customer_name: 'Juan', staff: 'Ana', ...over,
});
const bookOpts = (c: ToolCtx, key: string, over: Record<string, unknown> = {}, ref = WA): CallOpts => ({
  body: n8nBook(c, over, ref), headers: { 'idempotency-key': key },
});
/** Setup booking through the real route (effects not asserted). */
async function seedBooking(c: ToolCtx, key: string, over: Record<string, unknown> = {}, ref = WA): Promise<string> {
  const r = await raw(c, 'appointments', bookOpts(c, key, over, ref));
  assert.equal(r.status, 201, JSON.stringify(r.json));
  c.labels[r.json.appointment.id] = `appt:${key}`;
  return r.json.appointment.id;
}

// ── auth/scope matrices ───────────────────────────────────────────────────────────────────────

const MATRIX: Array<{ route: RouteName; cap: string; base: (c: ToolCtx) => CallOpts }> = [
  { route: 'appointments', cap: 'scheduling.write', base: (c) => bookOpts(c, 'wamid.auth') },
  { route: 'appointments', cap: 'scheduling.read', base: () => ({ query: { active: 'true', compact: 'true', phone: WA } }) },
  { route: 'cancel', cap: 'scheduling.write', base: (c) => ({ id: 'by-time', body: { phone: WA, current_day: day(c, 0), current_time: '10:00' } }) },
  { route: 'reschedule', cap: 'scheduling.write', base: (c) => ({ id: 'by-time', body: { phone: WA, current_day: day(c, 0), current_time: '10:00', day: day(c, 1), time: '11:00' } }) },
];
for (const { route, cap, base } of MATRIX) {
  for (const ac of authCases(cap, 'scheduling')) {
    const name = `${route} (${cap}) · auth · ${ac.name}`;
    test(name, () => withCtx(async (c) => {
      const extra = await ac.prepare(c);
      const r = await call(c, route, { ...base(c), ...extra });
      snaps.record(c, name, r);
      assert.ok(r.status >= 400);
      assert.deepStrictEqual(r.effects, {});
    }));
  }
}

// ── agendar_cita: POST /appointments ───────────────────────────────────────────────────────────

test('create · refusals before any write: tz, Idempotency-Key, JSON, schema, placeholders, email', () => withCtx(async (c) => {
  await expectCall(c, 'create · invalid tz', 'appointments', { ...bookOpts(c, 'k1'), query: { tz: 'Nope/Zone' } }, 400);
  await expectCall(c, 'create · no Idempotency-Key', 'appointments', { body: n8nBook(c) }, 400);
  await expectCall(c, 'create · blank Idempotency-Key', 'appointments', { body: n8nBook(c), headers: { 'idempotency-key': '   ' } }, 400);
  await expectCall(c, 'create · body not JSON', 'appointments', { raw: '{nope', headers: { 'idempotency-key': 'k1' } }, 422);
  await expectCall(c, 'create · site_id not a uuid', 'appointments', bookOpts(c, 'k1', { site_id: 'gallery' }), 422);
  await expectCall(c, 'create · no site_id', 'appointments', bookOpts(c, 'k1', { site_id: undefined }), 422);
  await expectCall(c, 'create · customer_name too long', 'appointments', bookOpts(c, 'k1', { customer_name: 'x'.repeat(257) }), 422);
  await expectCall(c, 'create · bad messaging_consent', 'appointments', bookOpts(c, 'k1', { messaging_consent: 'yes' }), 422);
  await expectCall(c, 'create · placeholder channel_user_id', 'appointments', bookOpts(c, 'k1', { channel_user_id: '{{ $json.wa_id }}' }), 422);
  await expectCall(c, 'create · placeholder customer_phone', 'appointments', bookOpts(c, 'k1', { customer_phone: 'undefined' }), 422);
  await expectCall(c, 'create · placeholder identity', 'appointments', bookOpts(c, 'k1', { identities: [{ kind: 'phone', value: 'null' }] }), 422);
  await expectCall(c, 'create · malformed customer_email', 'appointments', bookOpts(c, 'k1', { customer_email: 'juan@' }), 422);
}));

test('create · refusals on the semantic params: site, service, staff, start', () => withCtx(async (c) => {
  const other = await seedSiteForClient(c.s.tenantId, c.s.otherClientId);
  Object.assign(c.labels, { [other.siteId]: 'otherSite', [other.staffId]: 'otherStaff', [other.serviceId]: 'otherService' });
  await expectCall(c, 'create · another client site', 'appointments', bookOpts(c, 'k1', { site_id: other.siteId }), 404);
  await expectCall(c, 'create · unknown service name', 'appointments', bookOpts(c, 'k1', { service: 'Masaje' }), 400);
  await expectCall(c, 'create · unknown staff name', 'appointments', bookOpts(c, 'k1', { staff: 'Falla' }), 400);
  await expectCall(c, 'create · no start', 'appointments', bookOpts(c, 'k1', { day: undefined, time: undefined }), 422);
  await expectCall(c, 'create · day without time', 'appointments', bookOpts(c, 'k1', { time: undefined }), 400);
  await expectCall(c, 'create · unreadable day', 'appointments', bookOpts(c, 'k1', { day: 'mañana' }), 400);
  await expectCall(c, 'create · unreadable time', 'appointments', bookOpts(c, 'k1', { time: 'tarde' }), 400);
  await expectCall(c, 'create · start_at not ISO', 'appointments', bookOpts(c, 'k1', { day: undefined, time: undefined, start_at: 'pronto' }), 422);
  await expectCall(c, 'create · start_at and day+time disagree', 'appointments', bookOpts(c, 'k1', { start_at: at(c, 0, '11:00').toISOString() }), 400);
  await expectCall(c, 'create · service_id and service disagree', 'appointments', bookOpts(c, 'k1', { service_id: c.s.serviceBeard }), 400);
  await query(`UPDATE sites SET active = false WHERE id = $1`, [c.s.siteId]);
  await expectCall(c, 'create · inactive site', 'appointments', bookOpts(c, 'k1'), 409);
}));

test('create · the n8n call for a first-time sender after the inbound push → 201 with every effect', () => withCtx(async (c) => {
  await pushInbound(c, { wamid: 'wamid.in1', profileName: 'Juan Perfil' });
  const r = await expectCall(c, 'create · n8n call after push', 'appointments', bookOpts(c, 'wamid.in1', { customer_name: 'Juan Pérez' }), 201);
  assert.equal(r.json.appointment.staff_name, 'Ana');
  assert.equal(r.json.appointment.origin, 'n8n');
  const a = await one<{ source_conversation_id: string | null; idempotency_key: string }>(`SELECT source_conversation_id, idempotency_key FROM appointments WHERE id = $1`, [r.json.appointment.id]);
  assert.ok(a.source_conversation_id, 'linked to the conversation');
  assert.equal(a.idempotency_key, 'wamid.in1');
  // replay (n8n retry of the same turn): same appointment, 200, nothing new written
  const again = await expectCall(c, 'create · same key same body → 200', 'appointments', bookOpts(c, 'wamid.in1', { customer_name: 'Juan Pérez' }), 200);
  assert.equal(again.json.appointment.id, r.json.appointment.id);
  // same key, different payload → 409 conflict_idempotency
  const conflict = await expectCall(c, 'create · same key other body → 409', 'appointments', bookOpts(c, 'wamid.in1', { time: '11:00' }), 409);
  assert.equal(err(conflict), 'conflict_idempotency');
}));

test('create · without a prior push, any staff, for someone else, with email + consent, BSUID sender', () => withCtx(async (c) => {
  await expectCall(c, 'create · no prior conversation', 'appointments', bookOpts(c, 'wamid.a', { staff: undefined }), 201);
  await expectCall(c, 'create · for someone else (customer_phone)', 'appointments', bookOpts(c, 'wamid.b', { time: '12:00', customer_name: 'Hijo', customer_phone: '3015550101' }), 201);
  await expectCall(c, 'create · email + consent + start_at', 'appointments', bookOpts(c, 'wamid.c', { day: undefined, time: undefined, start_at: at(c, 0, '14:00').toISOString(), customer_email: 'Juan@Example.com', messaging_consent: 'opted_in', consent_source: 'whatsapp' }), 201);
  await pushInbound(c, { ref: BSUID, wamid: 'wamid.bs' });
  await expectCall(c, 'create · BSUID sender', 'appointments', bookOpts(c, 'wamid.bs', { time: '15:00' }, BSUID), 201);
  await expectCall(c, 'create · by service_id + staff_id, tz + locale labels', 'appointments', { ...bookOpts(c, 'wamid.d', { service: undefined, staff: undefined, service_id: c.s.serviceBeard, staff_id: c.s.staffB, time: '16:00' }), query: { tz: 'America/New_York', locale: 'en-US' } }, 201);
}));

test('create · slot refusals carry the nearest times + alternatives: taken, off grid, closed hour, Sunday, past', () => withCtx(async (c) => {
  await seedBooking(c, 'seed-1', {}, '573009990001');
  const taken = await expectCall(c, 'create · slot taken (Ana 10:00)', 'appointments', bookOpts(c, 'wamid.x1'), 409);
  assert.ok(taken.json.alternatives);
  await expectCall(c, 'create · off grid 10:15', 'appointments', bookOpts(c, 'wamid.x2', { time: '10:15', staff: 'Beto' }), 409);
  await expectCall(c, 'create · after closing 19:00', 'appointments', bookOpts(c, 'wamid.x3', { time: '19:00' }), 409);
  await expectCall(c, 'create · Sunday', 'appointments', bookOpts(c, 'wamid.x4', { day: day(c, 4) }), 409);
  await expectCall(c, 'create · Beto does not do Color', 'appointments', bookOpts(c, 'wamid.x5', { service: 'Color', staff: 'Beto' }), 409);
  // A week back, not "today 00:00": today's refusal lists the times still left today, which depend
  // on the clock (the snapshot held for ~30 min a day). A past day has none, whatever the weekday.
  await expectCall(c, 'create · in the past', 'appointments', bookOpts(c, 'wamid.x6', { day: addDays(c.today, -7), time: '10:00' }), 409);
  await expectCall(c, 'create · any staff, both busy', 'appointments', bookOpts(c, 'wamid.x7', { staff: undefined, time: '10:00' }), 201);
  await expectCall(c, 'create · any staff, nobody left', 'appointments', bookOpts(c, 'wamid.x8', { staff: undefined, time: '10:00' }), 409);
}));

// ── ver_mis_citas: GET /appointments ───────────────────────────────────────────────────────────

test('list · refusals: unknown/empty params, tz, status, active, from/to, site, ids', () => withCtx(async (c) => {
  const other = await seedSiteForClient(c.s.tenantId, c.s.otherClientId);
  Object.assign(c.labels, { [other.siteId]: 'otherSite', [other.staffId]: 'otherStaff', [other.serviceId]: 'otherService' });
  const q = (extra: Array<[string, string]>): CallOpts => ({ query: [['active', 'true'], ['compact', 'true'], ['phone', WA], ...extra] });
  await expectCall(c, 'list · unknown params', 'appointments', q([['phonee', '1'], ['zzz', '2']]), 400);
  await expectCall(c, 'list · empty phone', 'appointments', { query: [['active', 'true'], ['phone', '']] }, 400);
  await expectCall(c, 'list · empty values (two)', 'appointments', { query: [['status', ' '], ['phone', '']] }, 400);
  await expectCall(c, 'list · invalid tz', 'appointments', q([['tz', 'X/Y']]), 400);
  await expectCall(c, 'list · unknown status', 'appointments', q([['status', 'scheduled,done']]), 400);
  await expectCall(c, 'list · active=yes', 'appointments', { query: [['active', 'yes']] }, 400);
  await expectCall(c, 'list · from not ISO', 'appointments', q([['from', 'ayer']]), 400);
  await expectCall(c, 'list · to not ISO', 'appointments', q([['to', 'mañana']]), 400);
  await expectCall(c, 'list · another client site', 'appointments', q([['site_id', other.siteId]]), 404);
  await expectCall(c, 'list · malformed staff_id', 'appointments', q([['staff_id', 'x']]), 400);
  await expectCall(c, 'list · staff of another client', 'appointments', q([['staff_id', other.staffId]]), 404);
  await expectCall(c, 'list · contact_id nobody has', 'appointments', q([['contact_id', '00000000-0000-4000-8000-000000000000']]), 404);
}));

test('list · the n8n call (active + compact + phone): only the sender\'s still-actionable appointments', () => withCtx(async (c) => {
  await expectCall(c, 'list · n8n call, nobody known', 'appointments', { query: { active: 'true', compact: 'true', phone: WA } }, 200);
  await pushInbound(c, { wamid: 'wamid.l1' });
  const a1 = await seedBooking(c, 'l-1', { time: '11:00' });
  await seedBooking(c, 'l-2', { day: day(c, 1), time: '09:00', staff: 'Beto', service: 'Beard trim' });
  const a3 = await seedBooking(c, 'l-3', { day: day(c, 2), time: '09:00' });
  await seedBooking(c, 'l-other', { time: '12:00' }, '573009990009'); // someone else
  await raw(c, 'cancel', { id: a3, body: {} });
  // a past completed visit of the same contact (direct insert; the route refuses past starts)
  const contact = (await one<{ contact_id: string }>(`SELECT contact_id FROM appointments WHERE id = $1`, [a1])).contact_id;
  await query(
    `INSERT INTO appointments (tenant_id, client_id, site_id, contact_id, staff_id, service_id, start_at, service_end_at, blocked_from, blocked_until,
        service_name_snapshot, duration_min_snapshot, price_snapshot, buffer_before_min_snapshot, buffer_after_min_snapshot, status, origin, created_by_type)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $7::timestamptz + interval '1 hour', $7, $7::timestamptz + interval '1 hour', 'Haircut', 60, 30, 0, 0, 'completed', 'n8n', 'n8n')`,
    [c.s.tenantId, c.s.clientId, c.s.siteId, contact, c.s.staffA, c.s.serviceHaircut, localWallClockToUtc(`${addDays(c.today, -10)}T10:00`, 'America/Bogota')],
  );
  const r = await expectCall(c, 'list · n8n call', 'appointments', { query: { active: 'true', compact: 'true', phone: WA } }, 200);
  assert.equal(r.json.appointments.length, 2);
  await expectCall(c, 'list · n8n call with +57', 'appointments', { query: { active: 'true', compact: 'true', phone: WA_E164 } }, 200);
  await expectCall(c, 'list · full shape', 'appointments', { query: { phone: WA } }, 200);
  await expectCall(c, 'list · status repeated + comma', 'appointments', { query: [['status', 'cancelled'], ['status', 'completed,scheduled'], ['phone', WA]] }, 200);
  await expectCall(c, 'list · window + site + staff', 'appointments', { query: { from: at(c, 0, '00:00').toISOString(), to: at(c, 1, '23:00').toISOString(), site_id: c.s.siteId, staff_id: c.s.staffA, compact: 'true' } }, 200);
  await expectCall(c, 'list · contact_id + tz + locale', 'appointments', { query: { contact_id: contact, tz: 'America/New_York', locale: 'en-US', compact: 'true' } }, 200);
  await expectCall(c, 'list · active=false is a no-op', 'appointments', { query: { active: 'false', compact: 'true', phone: WA } }, 200);
}));

test('list · BSUID sender (external_id)', () => withCtx(async (c) => {
  await pushInbound(c, { ref: BSUID, wamid: 'wamid.b1' });
  await seedBooking(c, 'b-1', { time: '11:00' }, BSUID);
  const r = await expectCall(c, 'list · n8n call external_id', 'appointments', { query: { active: 'true', compact: 'true', external_id: BSUID } }, 200);
  assert.equal(r.json.appointments.length, 1);
}));

// ── cancelar_cita: POST /appointments/by-time/cancel ──────────────────────────────────────────

const n8nCancel = (c: ToolCtx, over: Record<string, unknown> = {}): CallOpts => ({ id: 'by-time', body: { phone: WA, current_day: day(c, 0), current_time: '10:00', ...over } });

test('cancel · target refusals: tz, path id, identity, day/time, no match (with and without listing), ambiguous', () => withCtx(async (c) => {
  await expectCall(c, 'cancel · invalid locale', 'cancel', { ...n8nCancel(c), query: { locale: 'zz-ZZ-x' } }, 400);
  await expectCall(c, 'cancel · path id neither uuid nor by-time', 'cancel', { id: 'cita-1', body: {} }, 400);
  await expectCall(c, 'cancel · by-time without identity', 'cancel', { id: 'by-time', body: { current_day: day(c, 0), current_time: '10:00' } }, 400);
  await expectCall(c, 'cancel · by-time without current_day', 'cancel', n8nCancel(c, { current_day: undefined }), 400);
  await expectCall(c, 'cancel · unreadable current_time', 'cancel', n8nCancel(c, { current_time: 'tardecita' }), 400);
  await expectCall(c, 'cancel · no match, unknown sender', 'cancel', n8nCancel(c), 404);
  await pushInbound(c, { wamid: 'wamid.c1' });
  await seedBooking(c, 'c-1', { time: '11:00' });
  await seedBooking(c, 'c-2', { day: day(c, 1), time: '15:30', staff: 'Beto' });
  const nm = await expectCall(c, 'cancel · no match, listing the active ones', 'cancel', n8nCancel(c), 404);
  assert.match(nm.json.error.message, /active appointments/);
  // two active appointments of the same person at the same time (with two professionals)
  await seedBooking(c, 'c-3', { time: '11:00', staff: 'Beto', customer_name: 'Juan' });
  // The two matches start at the same instant, so today's order is (start_at, id) — by RANDOM ids
  // here (fixed in production). The list is sorted before comparing; the rest is exact.
  const sortMatches = (b: any) => ({ ...b, error: { ...b.error, message: b.error.message.replace(/matches: (.*)\. Pass/, (_: string, l: string) => `matches: ${l.split('; ').sort().join('; ')}. Pass`) } });
  await expectCall(c, 'cancel · ambiguous', 'cancel', n8nCancel(c, { current_time: '11:00' }), 400, sortMatches);
  await expectCall(c, 'cancel · body not JSON on by-time', 'cancel', { id: 'by-time', raw: 'nope' }, 400);
}));

test('cancel · the n8n call (with and without motivo), the uuid path, twice, another client', () => withCtx(async (c) => {
  await pushInbound(c, { wamid: 'wamid.c1' });
  const a1 = await seedBooking(c, 'c-1', { time: '11:00' });
  const a2 = await seedBooking(c, 'c-2', { day: day(c, 1), time: '15:30', staff: 'Beto' });
  const r = await expectCall(c, 'cancel · n8n call with motivo', 'cancel', n8nCancel(c, { current_time: '11:00', reason: 'viaje' }), 200);
  assert.equal(r.json.appointment.status, 'cancelled');
  await expectCall(c, 'cancel · n8n call 12h clock, no motivo', 'cancel', n8nCancel(c, { current_day: day(c, 1), current_time: '3:30 pm' }), 200);
  await expectCall(c, 'cancel · uuid path, already cancelled → 409', 'cancel', { id: a1, body: {} }, 409);
  await expectCall(c, 'cancel · uuid of nothing → 404', 'cancel', { id: '00000000-0000-4000-8000-000000000000', body: {} }, 404);
  const a3 = await seedBooking(c, 'c-3', { day: day(c, 2), time: '09:00' });
  await expectCall(c, 'cancel · uuid path, no body', 'cancel', { id: a3, method: 'POST' }, 200);
  void a2;
}));

// ── reprogramar_cita: POST /appointments/by-time/reschedule ───────────────────────────────────

const n8nMove = (c: ToolCtx, over: Record<string, unknown> = {}): CallOpts => ({
  id: 'by-time', body: { phone: WA, current_day: day(c, 0), current_time: '11:00', day: day(c, 1), time: '11:00', ...over },
});

test('reschedule · refusals: JSON, schema, target, new start, staff', () => withCtx(async (c) => {
  await expectCall(c, 'reschedule · body not JSON', 'reschedule', { id: 'by-time', raw: '{x' }, 422);
  await expectCall(c, 'reschedule · staff_id not uuid', 'reschedule', n8nMove(c, { staff_id: 'ana' }), 422);
  await expectCall(c, 'reschedule · current_day too long', 'reschedule', n8nMove(c, { current_day: 'el martes que viene' }), 422);
  await expectCall(c, 'reschedule · path id neither uuid nor by-time', 'reschedule', { id: 'x', body: {} }, 400);
  await expectCall(c, 'reschedule · no identity', 'reschedule', n8nMove(c, { phone: undefined }), 400);
  await expectCall(c, 'reschedule · no match', 'reschedule', n8nMove(c), 404);
  await pushInbound(c, { wamid: 'wamid.r1' });
  await seedBooking(c, 'r-1', { time: '11:00' });
  await expectCall(c, 'reschedule · no new start', 'reschedule', n8nMove(c, { day: undefined, time: undefined }), 422);
  await expectCall(c, 'reschedule · new day without time', 'reschedule', n8nMove(c, { time: undefined }), 400);
  await expectCall(c, 'reschedule · unknown new staff', 'reschedule', n8nMove(c, { staff: 'Falla' }), 400);
  await expectCall(c, 'reschedule · uuid of nothing → 404', 'reschedule', { id: '00000000-0000-4000-8000-000000000000', body: { day: day(c, 1), time: '11:00' } }, 404);
}));

test('reschedule · the n8n call (same staff / new staff), conflicts with alternatives, uuid path', () => withCtx(async (c) => {
  await pushInbound(c, { wamid: 'wamid.r1' });
  const a1 = await seedBooking(c, 'r-1', { time: '11:00' });
  await seedBooking(c, 'r-other', { day: day(c, 1), time: '14:00' }, '573009990009'); // Ana busy D0+1 14:00
  const r = await expectCall(c, 'reschedule · n8n call, keeps the staff', 'reschedule', n8nMove(c), 200);
  assert.equal(r.json.appointment.id, a1);
  await expectCall(c, 'reschedule · slot taken → 409 + alternatives', 'reschedule', n8nMove(c, { current_day: day(c, 1), time: '14:00' }), 409);
  await expectCall(c, 'reschedule · off grid → 409', 'reschedule', n8nMove(c, { current_day: day(c, 1), time: '14:10' }), 409);
  await expectCall(c, 'reschedule · n8n call with a new staff', 'reschedule', n8nMove(c, { current_day: day(c, 1), day: day(c, 2), time: '10:00', staff: 'Beto' }), 200);
  await expectCall(c, 'reschedule · uuid path with start_at', 'reschedule', { id: a1, body: { start_at: at(c, 2, '12:00').toISOString() } }, 200);
  await raw(c, 'cancel', { id: a1, body: {} });
  await expectCall(c, 'reschedule · a cancelled appointment by uuid', 'reschedule', { id: a1, body: { day: day(c, 3), time: '10:00' } }, 409);
}));
