import { strict as assert } from 'node:assert';
import { after, test } from 'node:test';
import { query } from '../../src/db/client.js';
import { issueToken } from '../../src/db/repositories/handoffTokens.js';
import { transitionStatus } from '../../src/scheduling/booking.js';
import { cleanupTenant, closeDb, seedScenario, seedWorkflow, type Scenario } from './fixtures.js';

/**
 * rem-2 §2b — POST /api/scheduling/v1/appointments/{id}/confirm, the bot's «Confirmo» button.
 * scheduled → confirmed (with the reminder history entry); a repeat is a 200 that writes nothing;
 * cancelled / completed / no_show / already started → a 409 with a code the bot can phrase; another
 * client's appointment → 404; same machine auth as the bot's other scheduling routes.
 */
const { POST } = await import('../../web/app/api/scheduling/v1/appointments/[id]/confirm/route.js');

interface Ctx extends Scenario { wfRef: string; token: string; readOnly: string; }
const tenants: string[] = [];
after(async () => { for (const t of tenants) await cleanupTenant(t); await closeDb(); });

async function setup(): Promise<Ctx> {
  const s = await seedScenario({ enableScheduling: true, enableCrm: true });
  tenants.push(s.tenantId);
  const wfRef = `wf-${s.tenantId.slice(0, 8)}`;
  const { connectionId } = await seedWorkflow(s.tenantId, s.clientId, wfRef);
  const { rawToken } = await issueToken(s.tenantId, connectionId, ['scheduling.read', 'scheduling.write']);
  const ro = await issueToken(s.tenantId, connectionId, ['scheduling.read']);
  return { ...s, wfRef, token: rawToken, readOnly: ro.rawToken };
}
const mins = (n: number) => new Date(Date.now() + n * 60_000);
let flip = 0;
async function appt(s: Ctx, o: { start?: Date; status?: string; clientId?: string } = {}): Promise<string> {
  const start = o.start ?? mins(60);
  const c = await query<{ id: string }>(
    `INSERT INTO contacts (tenant_id, client_id, channel, channel_user_id, phone_e164, name) VALUES ($1, $2, 'whatsapp', $3, '+573001234567', 'María López') RETURNING id`,
    [s.tenantId, o.clientId ?? s.clientId, `ref-${Math.random()}`],
  );
  const r = await query<{ id: string }>(
    `INSERT INTO appointments (tenant_id, client_id, site_id, staff_id, service_id, contact_id, start_at, service_end_at, blocked_from, blocked_until,
                               service_name_snapshot, duration_min_snapshot, origin, created_by_type, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $7, $8, 'Corte', 1, 'internal', 'agent', $9) RETURNING id`,
    [s.tenantId, o.clientId ?? s.clientId, s.siteId, flip++ % 2 ? s.staffA : s.staffB, s.serviceHaircut, c.rows[0].id, start, new Date(start.getTime() + 60_000), o.status ?? 'scheduled'],
  );
  return r.rows[0].id;
}
async function confirm(s: Ctx, id: string, body?: string, token = s.token) {
  const res = await POST(
    new Request(`http://t/api/scheduling/v1/appointments/${id}/confirm`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'x-workflow-ref': s.wfRef, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      body,
    }),
    { params: Promise.resolve({ id }) },
  );
  return { status: res.status, json: (await res.json()) as Record<string, any> };
}
async function events(s: Ctx, id: string) {
  const r = await query<{ event_type: string; actor_type: string; detail: Record<string, unknown> }>(
    `SELECT event_type, actor_type, detail FROM appointment_events WHERE tenant_id = $1 AND appointment_id = $2 AND event_type = 'appointment_confirmed'`,
    [s.tenantId, id],
  );
  return r.rows;
}
const status = async (s: Ctx, id: string) =>
  (await query<{ status: string }>(`SELECT status FROM appointments WHERE tenant_id = $1 AND id = $2`, [s.tenantId, id])).rows[0].status;

test('scheduled → confirmed, with the reminder history entry; the reply carries what the bot needs to answer', async () => {
  const s = await setup();
  const id = await appt(s);
  const r = await confirm(s, id, '{"source":"reminder"}');
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.already_confirmed, false);
  assert.equal(r.json.appointment.status, 'confirmed');
  assert.equal(r.json.appointment.contact.name, 'María López');
  assert.match(r.json.appointment.start_label, /^\d{1,2}:\d{2}\s[ap]\.\sm\.$/);
  assert.ok(r.json.appointment.date_label);
  assert.equal(await status(s, id), 'confirmed');
  const ev = await events(s, id);
  assert.equal(ev.length, 1);
  assert.equal(ev[0].actor_type, 'n8n');
  assert.equal(ev[0].detail.reason, 'Confirmada por el cliente desde el recordatorio');
});

test('already confirmed → 200 already_confirmed, nothing written (a double tap is harmless)', async () => {
  const s = await setup();
  const id = await appt(s);
  assert.equal((await confirm(s, id, '{"source":"reminder"}')).status, 200);
  const again = await confirm(s, id, '{"source":"reminder"}');
  assert.equal(again.status, 200);
  assert.equal(again.json.already_confirmed, true);
  assert.equal(again.json.appointment.status, 'confirmed');
  assert.equal((await events(s, id)).length, 1, 'no second history entry');
});

test('without a body it is a plain confirmation (no reason) — the old contract', async () => {
  const s = await setup();
  const id = await appt(s);
  const r = await confirm(s, id);
  assert.equal(r.status, 200);
  assert.equal((await events(s, id))[0].detail.reason, null);
});

test('cancelled / completed / no_show → 409 with a specific code; nothing changes', async () => {
  const s = await setup();
  for (const [target, code] of [['cancelled', 'appointment_cancelled'], ['completed', 'appointment_completed'], ['no_show', 'appointment_no_show']] as const) {
    const id = await appt(s);
    const t = await transitionStatus(target, { tenantId: s.tenantId, appointmentId: id, actorType: 'agent', scopeClientId: s.clientId });
    assert.ok(t.ok);
    const r = await confirm(s, id, '{"source":"reminder"}');
    assert.deepEqual([r.status, r.json.error.code], [409, code]);
    assert.equal(await status(s, id), target);
  }
});

test('an appointment that already started → 409 appointment_in_past (even scheduled)', async () => {
  const s = await setup();
  const id = await appt(s, { start: mins(-1) });
  const r = await confirm(s, id, '{"source":"reminder"}');
  assert.deepEqual([r.status, r.json.error.code], [409, 'appointment_in_past']);
  assert.equal(await status(s, id), 'scheduled');
  assert.equal((await events(s, id)).length, 0);
});

test("another client's appointment → 404; a bad body → 400; a read-only token → 401", async () => {
  const s = await setup();
  const foreign = await appt(s, { clientId: s.otherClientId });
  const r = await confirm(s, foreign, '{"source":"reminder"}');
  assert.deepEqual([r.status, r.json.error.code], [404, 'appointment_not_found']);
  assert.equal(await status(s, foreign), 'scheduled');

  const id = await appt(s);
  assert.equal((await confirm(s, id, '{"source":"otra"}')).status, 400);
  assert.equal((await confirm(s, id, 'not json')).status, 400);
  assert.equal((await confirm(s, id, '{"source":"reminder"}', s.readOnly)).status, 401);
  assert.equal(await status(s, id), 'scheduled');
});
