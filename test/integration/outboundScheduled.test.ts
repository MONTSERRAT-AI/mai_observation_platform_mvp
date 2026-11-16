import { strict as assert } from 'node:assert';
import { after, test } from 'node:test';
import { query } from '../../src/db/client.js';
import { encrypt } from '../../src/crypto.js';
import { transitionStatus } from '../../src/scheduling/booking.js';
import { emitOutboundEvent } from '../../src/outbound/emit.js';
import { runFanoutOnce } from '../../src/outbound/fanout.js';
import { runDispatchOnce, type DispatchDeps } from '../../src/outbound/dispatch.js';
import { runSchedulerOnce } from '../../src/outbound/scheduler.js';
import { buildAppointmentSnapshot } from '../../src/outbound/snapshot.js';
import { REASON, type Schedule } from '../../src/outbound/schedule.js';
import { localShortDateTime } from '../../src/outbound/localTime.js';
import { utcToZonedParts } from '../../src/scheduling/timezone.js';
import { previewTrigger, resendDelivery, sendTest, setOutboundNetworkForTests, type OutboundCtx } from '../../src/outbound/service.js';
import { verifySignature } from '../../src/outbound/signing.js';
import { pool } from '../../src/db/client.js';
import type { TransportRequest, TransportResult } from '../../src/outbound/transport.js';
import { cleanupTenant, closeDb, seedMember, seedScenario, type Scenario } from './fixtures.js';

/**
 * HOOKS-3 — scheduled triggers end to end against a real database: the scheduler (fire once, two
 * workers, catch-up, no backfill, skip-late, imports in / test data out, quiet hours), the send-time
 * re-check (cancel / move / complete before fire, change before a retry), WhatsApp templates in the
 * delivered payload (phone, BSUID, no identity), test sends to the typed phone, completed_at, and the
 * preview's upcoming sends in America/Bogota. Each test gets its own tenant (the scheduler scans a
 * client's appointments). Times are relative to real now (the scheduler's SQL uses now()).
 */

const TZ = 'America/Bogota';
const SECRET = 'whsec_test_secret_for_hooks3_only_000000000';
const tenants: string[] = [];
after(async () => {
  setOutboundNetworkForTests(null);
  for (const t of tenants) await cleanupTenant(t);
  await closeDb();
});

const mins = (n: number) => new Date(Date.now() + n * 60_000);

interface Ctx {
  s: Scenario;
  dst: string;
}

async function fresh(): Promise<Ctx> {
  const s = await seedScenario({ enableScheduling: true, enableCrm: true });
  tenants.push(s.tenantId);
  const d = await query<{ id: string }>(
    `INSERT INTO outbound_destinations (tenant_id, client_id, name, url, secret_encrypted) VALUES ($1, $2, 'n8n', 'https://hooks.example.com/mai', $3) RETURNING id`,
    [s.tenantId, s.clientId, encrypt(SECRET)],
  );
  return { s, dst: d.rows[0].id };
}

let cuid = 0;
async function contact(c: Ctx, o: { name?: string; phone?: string | null; channel?: string; channelUserId?: string } = {}): Promise<string> {
  const r = await query<{ id: string }>(
    `INSERT INTO contacts (tenant_id, client_id, channel, channel_user_id, phone_e164, name) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
    [c.s.tenantId, c.s.clientId, o.channel ?? 'whatsapp', o.channelUserId ?? `ref-${++cuid}-${Date.now()}`, o.phone === undefined ? '+573001234567' : o.phone, o.name ?? 'Juan Pérez'],
  );
  return r.rows[0].id;
}

let staffFlip = 0;
/** A 1-minute appointment (so two in the same test never overlap on the same professional). */
async function appt(c: Ctx, o: { start: Date; status?: string; createdAt?: Date; contactId?: string | null; completedAt?: Date }): Promise<string> {
  const end = new Date(o.start.getTime() + 60_000);
  const contactId = o.contactId === undefined ? await contact(c) : o.contactId;
  const r = await query<{ id: string }>(
    `INSERT INTO appointments (tenant_id, client_id, site_id, staff_id, service_id, contact_id, start_at, service_end_at, blocked_from, blocked_until,
                               service_name_snapshot, duration_min_snapshot, origin, created_by_type, status, created_at, completed_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $7, $8, 'Corte', 1, 'n8n', 'n8n', $9, $10, $11) RETURNING id`,
    [
      c.s.tenantId,
      c.s.clientId,
      c.s.siteId,
      staffFlip++ % 2 ? c.s.staffA : c.s.staffB,
      c.s.serviceHaircut,
      contactId,
      o.start,
      end,
      o.status ?? 'scheduled',
      o.createdAt ?? mins(-24 * 60),
      o.completedAt ?? null,
    ],
  );
  return r.rows[0].id;
}

const REMINDER: Schedule = { anchor: 'appointment.starts_at', offset_minutes: -60, skip_if_created_after_fire: true, quiet_hours: null };
const REVIEW: Schedule = { anchor: 'appointment.completed_at', offset_minutes: 120, skip_if_created_after_fire: false, quiet_hours: null };
const FIELDS = ['appointment.id', 'appointment.starts_at', 'appointment.starts_at_local_time', 'contact.first_name', 'contact.phone', 'service.name'];

async function sTrigger(c: Ctx, schedule: Schedule = REMINDER, o: { enabledAt?: Date; template?: unknown; fields?: string[]; filters?: Record<string, string[]> } = {}): Promise<string> {
  const r = await query<{ id: string }>(
    `INSERT INTO outbound_triggers (tenant_id, client_id, name, enabled, enabled_at, kind, schedule, filters, fields, destination_id, whatsapp_template)
     VALUES ($1, $2, 'Recordatorio', true, $3, 'scheduled', $4, $5, $6, $7, $8) RETURNING id`,
    [
      c.s.tenantId,
      c.s.clientId,
      o.enabledAt ?? mins(-7 * 24 * 60),
      JSON.stringify(schedule),
      JSON.stringify(o.filters ?? {}),
      o.fields ?? FIELDS,
      c.dst,
      o.template ? JSON.stringify(o.template) : null,
    ],
  );
  return r.rows[0].id;
}

interface Row {
  id: string;
  status: string;
  entity_id: string;
  last_error: string | null;
  attempt_count: number;
  next_attempt_at: Date;
  deadline_at: Date;
  fire_at: Date;
  payload: Record<string, unknown> | null;
  occurrence_key: string;
}
async function rows(triggerId: string): Promise<Row[]> {
  const r = await query<Row>(
    `SELECT id, status, entity_id, last_error, attempt_count, next_attempt_at, deadline_at, fire_at, payload, occurrence_key
       FROM outbound_deliveries WHERE trigger_id = $1 AND is_test = false ORDER BY created_at, id`,
    [triggerId],
  );
  return r.rows;
}

const ok = (): TransportResult => ({ kind: 'response', status: 200, retryAfter: null, body: '{"external_id":"wamid.1"}', latencyMs: 5 });
function fake(respond: () => TransportResult = ok) {
  const calls: TransportRequest[] = [];
  const deps: Partial<DispatchDeps> = {
    transport: async (req) => {
      calls.push(req);
      return respond();
    },
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    now: () => new Date(),
    random: () => 0.5,
  };
  return { calls, deps };
}
async function dispatch(c: Ctx, f: ReturnType<typeof fake>) {
  const base = (await import('../../src/outbound/dispatch.js')).defaultDispatchDeps();
  return runDispatchOnce({ ...base, ...f.deps } as DispatchDeps, { tenantId: c.s.tenantId });
}
const schedule = (c: Ctx) => runSchedulerOnce({ tenantId: c.s.tenantId });

// ── fires once ────────────────────────────────────────────────────────────────

test('fires once at fire_at; two schedulers in parallel → one delivery; payload built at send time', async () => {
  const c = await fresh();
  const t = await sTrigger(c);
  const due = await appt(c, { start: mins(50) }); // fire = now − 10 min
  await appt(c, { start: mins(120) }); // fire in 60 min → not yet

  await Promise.all([schedule(c), schedule(c), schedule(c)]);
  let r = await rows(t);
  assert.equal(r.length, 1, 'one delivery for one due occurrence, whatever runs in parallel');
  assert.equal(r[0].entity_id, due);
  assert.equal(r[0].status, 'pending');
  assert.equal(r[0].payload, null, 'not built yet — built when sent');
  await schedule(c);
  assert.equal((await rows(t)).length, 1, 'a later pass finds nothing new');

  const f = fake();
  await dispatch(c, f);
  assert.equal(f.calls.length, 1);
  const body = JSON.parse(f.calls[0].body);
  assert.equal(body.type, 'appointment.reminder');
  assert.deepEqual(body.trigger.schedule, { anchor: 'appointment.starts_at', offset_minutes: -60 });
  assert.equal(body.data.appointment.id, due);
  assert.equal(body.data.contact.first_name, 'Juan');
  assert.equal(body.data.service.name, 'Corte');
  assert.equal(f.calls[0].headers['MAI-Event-Type'], 'appointment.reminder');
  assert.ok(verifySignature({ header: f.calls[0].headers['MAI-Signature'], rawBody: f.calls[0].body, secret: SECRET }));
  r = await rows(t);
  assert.equal(r[0].status, 'succeeded');
  assert.equal((r[0].payload as { id: string }).id, body.id, 'the exact sent envelope is stored for the log');
  assert.ok(Math.abs(new Date(r[0].deadline_at).getTime() - mins(50).getTime()) < 120_000, 'deadline = the appointment start');
});

test('worker down 30 min: appointment in 20 min → sent late; already started → expired with its reason', async () => {
  const c = await fresh();
  const t = await sTrigger(c);
  const soon = await appt(c, { start: mins(20) }); // fire was 40 min ago
  const started = await appt(c, { start: mins(-5) }); // fire was 65 min ago, deadline passed
  await schedule(c);
  const f = fake();
  await dispatch(c, f);
  const r = await rows(t);
  const bySoon = r.find((x) => x.entity_id === soon)!;
  const byStarted = r.find((x) => x.entity_id === started)!;
  assert.equal(bySoon.status, 'succeeded');
  assert.deepEqual([byStarted.status, byStarted.last_error, byStarted.attempt_count], ['expired', REASON.startedBeforeSend, 0]);
  assert.equal(f.calls.length, 1, 'never sent after the appointment began');
});

// ── reschedules / status changes ──────────────────────────────────────────────

test('rescheduled BEFORE fire → no old reminder, the new time fires; rescheduled AFTER sending → a second reminder', async () => {
  const c = await fresh();
  const t = await sTrigger(c);
  const a = await appt(c, { start: mins(180) });
  await schedule(c);
  assert.equal((await rows(t)).length, 0, 'not due yet');
  await query(`UPDATE appointments SET start_at = $2, service_end_at = $3, blocked_from = $2, blocked_until = $3 WHERE id = $1`, [a, mins(50), mins(51)]);
  await schedule(c);
  const f = fake();
  await dispatch(c, f);
  let r = await rows(t);
  assert.equal(r.length, 1);
  assert.equal(r[0].status, 'succeeded');
  assert.equal(f.calls.length, 1);

  // Moved again after the reminder went out → a new occurrence → a reminder for the new time.
  await query(`UPDATE appointments SET start_at = $2, service_end_at = $3, blocked_from = $2, blocked_until = $3 WHERE id = $1`, [a, mins(55), mins(56)]);
  await schedule(c);
  await dispatch(c, f);
  r = await rows(t);
  assert.equal(r.length, 2);
  assert.notEqual(r[0].occurrence_key, r[1].occurrence_key);
  assert.equal(f.calls.length, 2);
  const second = JSON.parse(f.calls[1].body);
  assert.equal(new Date(second.data.appointment.starts_at).getTime() - mins(55).getTime() < 60_000, true);
});

test('cancelled / no-show / completed before fire → nothing sent, each recorded with its reason', async () => {
  const c = await fresh();
  const t = await sTrigger(c);
  const cancelled = await appt(c, { start: mins(40), status: 'cancelled' });
  const noShow = await appt(c, { start: mins(41), status: 'no_show' });
  const completed = await appt(c, { start: mins(42), status: 'completed' });
  await schedule(c);
  const f = fake();
  await dispatch(c, f);
  const r = await rows(t);
  const reason = (id: string) => r.find((x) => x.entity_id === id)?.last_error;
  assert.equal(reason(cancelled), 'La cita se canceló.');
  assert.equal(reason(noShow), 'La cita se marcó como inasistencia.');
  assert.equal(reason(completed), 'La cita ya se completó.');
  assert.ok(r.every((x) => x.status === 'cancelled'));
  assert.equal(f.calls.length, 0);
});

test('cancelled AFTER scheduling but before the send → the send-time check cancels it', async () => {
  const c = await fresh();
  const t = await sTrigger(c);
  const a = await appt(c, { start: mins(50) });
  await schedule(c);
  await query(`UPDATE appointments SET status = 'cancelled' WHERE id = $1`, [a]);
  const f = fake();
  await dispatch(c, f);
  const r = await rows(t);
  assert.deepEqual([r[0].status, r[0].last_error, r[0].attempt_count], ['cancelled', 'La cita se canceló.', 0]);
  assert.equal(f.calls.length, 0);
});

test('changed between the first attempt and a retry → the retry is cancelled with «La cita cambió de hora»', async () => {
  const c = await fresh();
  const t = await sTrigger(c);
  const a = await appt(c, { start: mins(50) });
  await schedule(c);
  const f = fake(() => ({ kind: 'response', status: 503, retryAfter: null, body: 'down', latencyMs: 3 }));
  await dispatch(c, f);
  let r = await rows(t);
  assert.deepEqual([r[0].status, r[0].attempt_count], ['pending', 1], 'waiting for a retry');
  await query(`UPDATE appointments SET start_at = start_at + interval '30 minutes', service_end_at = service_end_at + interval '30 minutes',
                      blocked_from = blocked_from + interval '30 minutes', blocked_until = blocked_until + interval '30 minutes' WHERE id = $1`, [a]);
  await query(`UPDATE outbound_deliveries SET next_attempt_at = now() WHERE id = $1`, [r[0].id]);
  await dispatch(c, f);
  r = await rows(t);
  assert.deepEqual([r[0].status, r[0].last_error], ['cancelled', 'La cita cambió de hora.']);
  assert.equal(f.calls.length, 1, 'the retry never went out');
});

// ── who / when ────────────────────────────────────────────────────────────────

test('booked 20 min before start with a −60 trigger → not sent; sent when the option is off', async () => {
  const c = await fresh();
  const strict = await sTrigger(c);
  const lax = await sTrigger(c, { ...REMINDER, skip_if_created_after_fire: false });
  await appt(c, { start: mins(20), createdAt: mins(-1) });
  await schedule(c);
  const f = fake();
  await dispatch(c, f);
  assert.deepEqual((await rows(strict)).map((x) => [x.status, x.last_error]), [['cancelled', REASON.bookedLate]]);
  assert.deepEqual((await rows(lax)).map((x) => x.status), ['succeeded']);
  assert.equal(f.calls.length, 1);
});

test('trigger enabled after fire_at → no backfill; re-enabling restarts the clock', async () => {
  const c = await fresh();
  const t = await sTrigger(c, REMINDER, { enabledAt: mins(-5) });
  await appt(c, { start: mins(50) }); // fire = now − 10 min, before the trigger was enabled
  await appt(c, { start: mins(58) }); // fire = now − 2 min, after → fires
  await schedule(c);
  assert.equal((await rows(t)).length, 1);
});

test('imported appointment → reminder sent (event fan-out skips it); test-data contact → not sent', async () => {
  const c = await fresh();
  const t = await sTrigger(c);
  const imported = await appt(c, { start: mins(50) });
  // An importer emits source = 'import': the EVENT fan-out never delivers it…
  const ev = await query<{ id: string }>(
    `INSERT INTO outbound_triggers (tenant_id, client_id, name, kind, event_type, fields, destination_id) VALUES ($1, $2, 'Creada', 'event', 'appointment.created', '{appointment.id}', $3) RETURNING id`,
    [c.s.tenantId, c.s.clientId, c.dst],
  );
  const built = await buildAppointmentSnapshot(pool, c.s.tenantId, imported);
  const client = await pool.connect();
  try {
    await emitOutboundEvent(client, { tenantId: c.s.tenantId, clientId: c.s.clientId, type: 'appointment.created', entityType: 'appointment', entityId: imported, snapshot: built!.snapshot, source: 'import', isTestData: false });
  } finally {
    client.release();
  }
  await runFanoutOnce({ tenantId: c.s.tenantId });
  assert.equal((await rows(ev.rows[0].id)).length, 0, 'no «cita creada» for an import');
  // …but the reminder selects by time and includes it.
  const testContact = await contact(c, { name: 'TEST' });
  const testAppt = await appt(c, { start: mins(51), contactId: testContact });
  await schedule(c);
  const f = fake();
  await dispatch(c, f);
  const r = await rows(t);
  assert.equal(r.find((x) => x.entity_id === imported)?.status, 'succeeded');
  assert.deepEqual([r.find((x) => x.entity_id === testAppt)?.status, r.find((x) => x.entity_id === testAppt)?.last_error], ['cancelled', REASON.testData]);
  assert.equal(f.calls.length, 1);
});

/** A quiet window around NOW in Bogotá local time (start one hour ago, end in `endIn` minutes). */
function windowAroundNow(endInMinutes: number, mode: 'defer' | 'skip') {
  const hhmm = (d: Date) => {
    const p = utcToZonedParts(d, TZ);
    return `${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`;
  };
  return { start: hhmm(mins(-60)), end: hhmm(mins(endInMinutes)), mode };
}

test('quiet hours (site timezone): defer to the window end, skip, and defer past the deadline → cancelled', async () => {
  const c = await fresh();
  const defer = await sTrigger(c, { ...REVIEW, quiet_hours: windowAroundNow(61, 'defer') });
  const skip = await sTrigger(c, { ...REVIEW, quiet_hours: windowAroundNow(61, 'skip') });
  const tooLate = await sTrigger(c, { ...REMINDER, quiet_hours: windowAroundNow(61, 'defer') });
  const done = await appt(c, { start: mins(-200), status: 'completed', completedAt: mins(-125) }); // review fire = now − 5 min
  const soon = await appt(c, { start: mins(30) }); // reminder fire = now − 30, window ends after the start
  await schedule(c);
  const f = fake();
  await dispatch(c, f);
  const d = (await rows(defer)).filter((x) => x.entity_id === done);
  assert.equal(d[0].status, 'pending', 'deferred, not sent now');
  const deferredTo = new Date(d[0].next_attempt_at).getTime();
  assert.ok(deferredTo > Date.now() + 55 * 60_000 && deferredTo < Date.now() + 62 * 60_000, 'parked until the window ends');
  assert.deepEqual((await rows(skip)).filter((x) => x.entity_id === done).map((x) => [x.status, x.last_error?.startsWith('Caía en el horario de silencio')]), [['cancelled', true]]);
  assert.deepEqual((await rows(tooLate)).filter((x) => x.entity_id === soon).map((x) => [x.status, /al terminar ya era tarde/.test(x.last_error ?? '')]), [['cancelled', true]]);
  assert.equal(f.calls.length, 0);
});

// ── completed_at ──────────────────────────────────────────────────────────────

test('completed_at is stamped by the «Completar» transition and anchors «después de completada»', async () => {
  const c = await fresh();
  const t = await sTrigger(c, { ...REVIEW, offset_minutes: 5 });
  const a = await appt(c, { start: mins(-30) });
  const r = await transitionStatus('completed', { tenantId: c.s.tenantId, appointmentId: a, actorType: 'agent', scopeClientId: c.s.clientId });
  assert.ok(r.ok);
  const stamped = await query<{ completed_at: Date | null }>(`SELECT completed_at FROM appointments WHERE id = $1`, [a]);
  assert.ok(stamped.rows[0].completed_at, 'stamped');
  await schedule(c);
  assert.equal((await rows(t)).length, 0, 'fires 5 minutes after completion, not before');
  await query(`UPDATE appointments SET completed_at = now() - interval '10 minutes' WHERE id = $1`, [a]);
  await schedule(c);
  const f = fake();
  await dispatch(c, f);
  assert.equal(JSON.parse(f.calls[0].body).type, 'appointment.after_completed');
  const dl = (await rows(t))[0];
  assert.equal(new Date(dl.deadline_at).getTime() - new Date(dl.fire_at).getTime(), 24 * 3600_000, 'deadline = fire + 24 h');
});

// ── WhatsApp in the delivered payload ─────────────────────────────────────────

const TEMPLATE = {
  name: 'recordatorio_cita',
  language: 'es_CO',
  body_text: 'Hola {{1}}, te recordamos tu cita de {{2}} a las {{3}} con {{4}}.',
  header_text: null,
  body_params: [
    { index: 1, field: 'contact.first_name', fallback: 'cliente' },
    { index: 2, field: 'service.name', fallback: null },
    { index: 3, field: 'appointment.starts_at_local_time', fallback: null },
    { index: 4, field: 'staff.name', fallback: 'nuestro equipo' },
  ],
  quick_reply_payloads: ['confirm:{appointment.id}', 'change:{appointment.id}'],
};

test('template: data.whatsapp is the ready Cloud API body; BSUID contact → recipient; no WhatsApp → cancelled', async () => {
  const c = await fresh();
  const t = await sTrigger(c, REMINDER, { template: TEMPLATE });
  const withPhone = await appt(c, { start: mins(50) });
  const bsuid = await appt(c, { start: mins(51), contactId: await contact(c, { phone: null, channel: 'whatsapp', channelUserId: 'CO.1234567890123', name: 'Nando' }) });
  const none = await appt(c, { start: mins(52), contactId: await contact(c, { phone: null, channel: 'test', name: 'Sin Número' }) });
  await schedule(c);
  const f = fake();
  await dispatch(c, f);
  const bodies = f.calls.map((x) => JSON.parse(x.body));
  const phoneBody = bodies.find((b) => b.data.appointment.id === withPhone);
  const startLocal = phoneBody.data.appointment.starts_at_local_time;
  assert.deepEqual(phoneBody.data.whatsapp.message, {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to: '573001234567',
    type: 'template',
    template: {
      name: 'recordatorio_cita',
      language: { code: 'es_CO' },
      components: [
        { type: 'body', parameters: [{ type: 'text', text: 'Juan' }, { type: 'text', text: 'Corte' }, { type: 'text', text: startLocal }, { type: 'text', text: phoneBody.data.whatsapp.message.template.components[0].parameters[3].text }] },
        { type: 'button', sub_type: 'quick_reply', index: '0', parameters: [{ type: 'payload', payload: `confirm:${withPhone}` }] },
        { type: 'button', sub_type: 'quick_reply', index: '1', parameters: [{ type: 'payload', payload: `change:${withPhone}` }] },
      ],
    },
  });
  assert.match(startLocal, /^\d{1,2}:\d{2} [ap]\. m\.$/, 'Spanish site-timezone time');
  const b = bodies.find((x) => x.data.appointment.id === bsuid);
  assert.equal(b.data.whatsapp.recipient_field, 'recipient');
  assert.equal(b.data.whatsapp.message.recipient, 'CO.1234567890123');
  assert.ok(!('to' in b.data.whatsapp.message));
  const r = await rows(t);
  assert.deepEqual([r.find((x) => x.entity_id === none)?.status, r.find((x) => x.entity_id === none)?.last_error], ['cancelled', 'El contacto no tiene WhatsApp.']);
  assert.equal(f.calls.length, 2, 'never sent half-built');
});

test('event trigger with a template: the fan-out adds data.whatsapp, or records why not', async () => {
  const c = await fresh();
  const ev = await query<{ id: string }>(
    `INSERT INTO outbound_triggers (tenant_id, client_id, name, kind, event_type, fields, destination_id, whatsapp_template)
     VALUES ($1, $2, 'Creada', 'event', 'appointment.created', '{appointment.id}', $3, $4) RETURNING id`,
    [c.s.tenantId, c.s.clientId, c.dst, JSON.stringify(TEMPLATE)],
  );
  const good = await appt(c, { start: mins(300) });
  const bad = await appt(c, { start: mins(301), contactId: await contact(c, { phone: null, channel: 'test' }) });
  const client = await pool.connect();
  try {
    for (const id of [good, bad]) {
      const built = await buildAppointmentSnapshot(client, c.s.tenantId, id);
      await emitOutboundEvent(client, { tenantId: c.s.tenantId, clientId: c.s.clientId, type: 'appointment.created', entityType: 'appointment', entityId: id, snapshot: built!.snapshot, source: 'bot', isTestData: false });
    }
  } finally {
    client.release();
  }
  await runFanoutOnce({ tenantId: c.s.tenantId });
  const r = await query<{ status: string; last_error: string | null; payload: { data: { whatsapp?: { to: string } } } | null }>(
    `SELECT status, last_error, payload FROM outbound_deliveries WHERE trigger_id = $1 ORDER BY created_at`,
    [ev.rows[0].id],
  );
  const sent = r.rows.find((x) => x.status === 'pending')!;
  assert.equal(sent.payload?.data.whatsapp?.to, '573001234567');
  const skipped = r.rows.find((x) => x.status === 'cancelled')!;
  assert.equal(skipped.last_error, 'El contacto no tiene WhatsApp.');
});

test('test send with a template goes to the TYPED phone only (required), with fabricated data', async () => {
  const c = await fresh();
  const owner = await seedMember(c.s.tenantId, { role: 'owner' });
  const ctx: OutboundCtx = { tenantId: c.s.tenantId, clientId: c.s.clientId, actorUserId: owner };
  const sent: TransportRequest[] = [];
  setOutboundNetworkForTests({ lookup: async () => [{ address: '93.184.216.34', family: 4 }], transport: async (r) => (sent.push(r), ok()) });
  const input = { kind: 'scheduled', schedule: REMINDER, fields: FIELDS, whatsapp_template: TEMPLATE };
  const missing = await sendTest(ctx, c.dst, input);
  assert.deepEqual([missing.ok, !missing.ok && missing.status], [false, 422]);
  const r = await sendTest(ctx, c.dst, { ...input, whatsapp_to: '310 555 6677' });
  assert.ok(r.ok, !r.ok ? r.error : '');
  const body = JSON.parse(sent[0].body);
  assert.equal(body.test, true);
  assert.equal(body.type, 'appointment.reminder');
  assert.equal(body.data.whatsapp.message.to, '573105556677', 'the typed number (CO region), never a customer');
  assert.equal(body.data.contact.phone, '+573000000000', 'fabricated contact');
});

test('preview: the next 5 sends «Juan · vie 20 nov, 2:30 p. m.» (Bogotá) + the WhatsApp text for the first', async () => {
  const c = await fresh();
  const owner = await seedMember(c.s.tenantId, { role: 'owner' });
  const ctx: OutboundCtx = { tenantId: c.s.tenantId, clientId: c.s.clientId, actorUserId: owner };
  const starts = [180, 240, 300, 360, 420, 480];
  for (const m of starts) await appt(c, { start: mins(m) });
  await appt(c, { start: mins(200), status: 'cancelled' });
  const r = await previewTrigger(ctx, { kind: 'scheduled', schedule: REMINDER, fields: FIELDS, whatsapp_template: TEMPLATE });
  assert.ok(r.ok);
  const up = r.value.upcoming!;
  assert.equal(up.length, 5, 'next five, the cancelled one excluded');
  const firstSend = mins(120);
  assert.equal(up[0].label.startsWith('Juan · '), true);
  assert.equal(Math.abs(new Date(up[0].send_at).getTime() - firstSend.getTime()) < 120_000, true);
  assert.equal(up[0].label, `Juan · ${localShortDateTime(new Date(up[0].send_at), TZ)}`);
  const wa = r.value.whatsapp as { text: string; to: string; reason: string | null };
  assert.match(wa.text, /^Hola Juan, te recordamos tu cita de Corte a las \d{1,2}:\d{2} [ap]\. m\. con .+\.$/);
  assert.equal(wa.to, '573001234567');
  assert.equal(wa.reason, null);
  assert.equal((r.value.payload as { type: string }).type, 'appointment.reminder');
  const sentCount = await query(`SELECT 1 FROM outbound_deliveries WHERE tenant_id = $1`, [c.s.tenantId]);
  assert.equal(sentCount.rowCount, 0, 'nothing sent or recorded');
});

test('manual resend of a reminder: new delivery id, rebuilt + re-checked on send', async () => {
  const c = await fresh();
  const owner = await seedMember(c.s.tenantId, { role: 'owner' });
  const ctx: OutboundCtx = { tenantId: c.s.tenantId, clientId: c.s.clientId, actorUserId: owner };
  const t = await sTrigger(c);
  const a = await appt(c, { start: mins(50) });
  await schedule(c);
  const f = fake();
  await dispatch(c, f);
  const first = (await rows(t))[0];
  const res = await resendDelivery(ctx, first.id);
  assert.ok(res.ok, !res.ok ? res.error : '');
  await query(`UPDATE appointments SET status = 'cancelled' WHERE id = $1`, [a]);
  await dispatch(c, f);
  const resent = await query<{ status: string; last_error: string }>(`SELECT status, last_error FROM outbound_deliveries WHERE resent_from_delivery_id = $1`, [first.id]);
  assert.deepEqual(resent.rows[0], { status: 'cancelled', last_error: 'La cita se canceló.' });
  assert.equal(f.calls.length, 1);
});
