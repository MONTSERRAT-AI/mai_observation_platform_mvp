import './utcProcess.js';
import { strict as assert } from 'node:assert';
import { after, test } from 'node:test';
import { query } from '../../src/db/client.js';
import { cleanupTenant, closeDb, seedSiteForClient } from './fixtures.js';
import { authCases, call, day, raw, setupTools, ToolSnapshots, WA, type CallOpts, type ToolCtx } from './toolsContractHarness.js';

/**
 * saas-3.4-0 — CONTRACT test for POST /api/scheduling/v1/appointments/{id}/confirm, the call n8n's
 * «Confirmar cita (recordatorio)» makes when a client taps «Confirmo» on the reminder. Committed
 * passing on the route BEFORE its logic moved to src/tools (so the engine, a separate service, can
 * confirm too); it must pass unchanged after. Each call pins status + exact ordered body + EVERY
 * database effect (snapshot toolsContractConfirm.snapshot.json). The body is the n8n node's,
 * `{"source":"reminder"}`; the fields the workflow reads are `appointment.contact.name`,
 * `appointment.start_label` (200) and `error.code` (otherwise).
 */

const snaps = new ToolSnapshots(new URL('./toolsContractConfirm.snapshot.json', import.meta.url).pathname);
after(async () => { snaps.save(); await closeDb(); });

async function withCtx(fn: (c: ToolCtx) => Promise<void>): Promise<void> {
  const c = await setupTools();
  try { await fn(c); } finally { await cleanupTenant(c.s.tenantId); }
}
async function expectCall(c: ToolCtx, name: string, o: CallOpts, status: number): Promise<any> {
  const r = await call(c, 'confirm', o);
  snaps.record(c, name, r);
  assert.equal(r.status, status, `${name}: ${r.text}`);
  if (status >= 400) assert.deepStrictEqual(r.effects, {}, `${name}: a refused request writes nothing`);
  return r;
}
const err = (r: { json: any }): string => r.json?.error?.code;
const REMINDER = { source: 'reminder' };

/** Book through the real route (effects not asserted), as the bot would have. */
async function seedBooking(c: ToolCtx, key: string, time = '10:00'): Promise<string> {
  const r = await raw(c, 'appointments', {
    body: { site_id: c.s.siteId, service: 'Haircut', day: day(c, 0), time, channel: 'whatsapp', channel_user_id: WA, conversation_ref: WA, customer_name: 'Juan', staff: 'Ana' },
    headers: { 'idempotency-key': key },
  });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  c.labels[r.json.appointment.id] = `appt:${key}`;
  return r.json.appointment.id;
}
const setStatus = (c: ToolCtx, id: string, status: string) =>
  query(`UPDATE appointments SET status = $3 WHERE tenant_id = $1 AND id = $2`, [c.s.tenantId, id, status]);

// ── auth/scope matrix ─────────────────────────────────────────────────────────────────────────

for (const ac of authCases('scheduling.write', 'scheduling')) {
  const name = `confirm (scheduling.write) · auth · ${ac.name}`;
  test(name, () => withCtx(async (c) => {
    const id = await seedBooking(c, 'wamid.auth');
    const extra = await ac.prepare(c);
    const r = await call(c, 'confirm', { id, body: REMINDER, ...extra });
    snaps.record(c, name, r);
    assert.ok(r.status >= 400);
    assert.deepStrictEqual(r.effects, {});
  }));
}

// ── behavior ──────────────────────────────────────────────────────────────────────────────────

test('confirm · the reminder tap: scheduled → confirmed, with the fields the workflow reads', () => withCtx(async (c) => {
  const id = await seedBooking(c, 'wamid.r1');
  const r = await expectCall(c, 'confirm · reminder tap', { id, body: REMINDER }, 200);
  assert.equal(r.json.already_confirmed, false);
  assert.equal(r.json.appointment.status, 'confirmed');
  assert.equal(r.json.appointment.contact.name, 'Juan');
  assert.equal(r.json.appointment.start_label, '10:00 a. m.');
}));

test('confirm · a double tap → 200 already_confirmed, nothing written', () => withCtx(async (c) => {
  const id = await seedBooking(c, 'wamid.r2');
  assert.equal((await raw(c, 'confirm', { id, body: REMINDER })).status, 200);
  const r = await expectCall(c, 'confirm · double tap', { id, body: REMINDER }, 200);
  assert.equal(r.json.already_confirmed, true);
  assert.deepStrictEqual(r.effects, {});
}));

test('confirm · without a body it is a plain confirmation (no reason)', () => withCtx(async (c) => {
  const id = await seedBooking(c, 'wamid.r3');
  await expectCall(c, 'confirm · no body', { id, method: 'POST' }, 200);
  await expectCall(c, 'confirm · empty body after confirm', { id, raw: '' }, 200);
}));

test('confirm · labels follow ?tz and ?locale like the other scheduling routes', () => withCtx(async (c) => {
  const id = await seedBooking(c, 'wamid.r4');
  await expectCall(c, 'confirm · en-US labels', { id, body: REMINDER, query: { locale: 'en-US' } }, 200);
  await expectCall(c, 'confirm · invalid tz', { id, body: REMINDER, query: { tz: 'Nope/Zone' } }, 400);
}));

test('confirm · cancelled / completed / no_show → 409 with a specific code; nothing changes', () => withCtx(async (c) => {
  for (const [st, code, t] of [['cancelled', 'appointment_cancelled', '10:00'], ['completed', 'appointment_completed', '12:00'], ['no_show', 'appointment_no_show', '14:00']] as const) {
    const id = await seedBooking(c, `wamid.${st}`, t);
    await setStatus(c, id, st);
    assert.equal(err(await expectCall(c, `confirm · ${st}`, { id, body: REMINDER }, 409)), code);
  }
}));

test('confirm · an appointment that already started → 409 appointment_in_past', () => withCtx(async (c) => {
  const id = await seedBooking(c, 'wamid.past');
  await query(
    `UPDATE appointments SET start_at = start_at - interval '21 days', service_end_at = service_end_at - interval '21 days',
            blocked_from = blocked_from - interval '21 days', blocked_until = blocked_until - interval '21 days'
      WHERE tenant_id = $1 AND id = $2`, [c.s.tenantId, id]);
  assert.equal(err(await expectCall(c, 'confirm · in the past', { id, body: REMINDER }, 409)), 'appointment_in_past');
}));

test("confirm · refusals: bad id, bad body, unknown id, another client's appointment", () => withCtx(async (c) => {
  const id = await seedBooking(c, 'wamid.ref');
  await expectCall(c, 'confirm · id not a uuid', { id: 'by-time', body: REMINDER }, 400);
  await expectCall(c, 'confirm · body not JSON', { id, raw: '{nope' }, 400);
  await expectCall(c, 'confirm · body an array', { id, body: [] }, 400);
  await expectCall(c, 'confirm · another source', { id, body: { source: 'manual' } }, 400);
  await expectCall(c, 'confirm · source null = plain', { id, body: { source: null } }, 200);
  await expectCall(c, 'confirm · unknown id', { id: '00000000-0000-4000-8000-000000000000', body: REMINDER }, 404);
  const other = await seedSiteForClient(c.s.tenantId, c.s.otherClientId);
  const contact = await query<{ id: string }>(
    `INSERT INTO contacts (tenant_id, client_id, channel, channel_user_id, name) VALUES ($1, $2, 'whatsapp', 'other-ref', 'Otro') RETURNING id`,
    [c.s.tenantId, c.s.otherClientId]);
  const foreign = await query<{ id: string }>(
    `INSERT INTO appointments (tenant_id, client_id, site_id, staff_id, service_id, contact_id, start_at, service_end_at, blocked_from, blocked_until,
                               service_name_snapshot, duration_min_snapshot, origin, created_by_type, status)
     SELECT $1, $2, $3, $4, $5, $6, a.start_at, a.service_end_at, a.start_at, a.service_end_at, 'Other Svc', 30, 'internal', 'agent', 'scheduled'
       FROM appointments a WHERE a.id = $7 RETURNING id`,
    [c.s.tenantId, c.s.otherClientId, other.siteId, other.staffId, other.serviceId, contact.rows[0].id, id]);
  c.labels[foreign.rows[0].id] = 'foreignAppt';
  assert.equal(err(await expectCall(c, "confirm · another client's appointment", { id: foreign.rows[0].id, body: REMINDER }, 404)), 'appointment_not_found');
}));
