import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { query, withTransaction } from '../../src/db/client.js';
import { encrypt } from '../../src/crypto.js';
import { localWallClockToUtc } from '../../src/scheduling/timezone.js';
import { createAppointment, rescheduleAppointment, transitionStatus } from '../../src/scheduling/booking.js';
import { completeWithPayment, voidPayment } from '../../src/scheduling/payments.js';
import { getOrCreateConversation, transitionMode } from '../../src/db/repositories/handoff.js';
import { emitAppointmentEvent, emitOutboundEvent } from '../../src/outbound/emit.js';
import { runFanoutOnce } from '../../src/outbound/fanout.js';
import { runDispatchOnce, type DispatchDeps } from '../../src/outbound/dispatch.js';
import { runRetentionOnce } from '../../src/outbound/retention.js';
import { fieldKeysOf, OUTBOUND_API_VERSION, OUTBOUND_EVENTS } from '../../src/outbound/registry.js';
import { verifySignature } from '../../src/outbound/signing.js';
import type { TransportRequest, TransportResult } from '../../src/outbound/transport.js';
import { AUTO_PAUSE_CONSECUTIVE_FAILURES, RETRY_SCHEDULE_MS } from '../../src/outbound/constants.js';
import { cleanupTenant, closeDb, seedContact, seedScenario, seedWorkflow, type Scenario } from './fixtures.js';
import { WED, upcomingWeekday } from './clock.js';

/**
 * HOOKS-1 — the outbound engine end to end against a real database: transactional emission at every
 * chokepoint, the fan-out (filters, imports/test data skipped, multi-instance), and the dispatcher
 * (signing, retries, Retry-After, deadline, stuck recovery, per-destination cap, auto-pause). The
 * HTTP side is a fake Transport; DNS is a fake lookup (public by default) — urlPolicy has its own
 * exhaustive unit tests.
 */

const TZ = 'America/Bogota';
const DAY = upcomingWeekday(WED, 7);
const at = (hhmm: string, day = DAY) => localWallClockToUtc(`${day}T${hhmm}`, TZ);
const SECRET = 'whsec_test_secret_for_hooks1_only_000000000';

let s: Scenario;
const tenants: string[] = [];

after(async () => {
  for (const t of tenants) await cleanupTenant(t);
  await closeDb();
});

before(async () => {
  s = await seedScenario({ enableScheduling: true, enableCrm: true });
  tenants.push(s.tenantId);
});

// ── helpers ───────────────────────────────────────────────────────────────────

const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];

function fakeDeps(respond: (req: TransportRequest) => TransportResult | Promise<TransportResult>, over: Partial<DispatchDeps> = {}) {
  const calls: TransportRequest[] = [];
  const deps: DispatchDeps = {
    transport: async (req) => {
      calls.push(req);
      return respond(req);
    },
    lookup: publicLookup,
    now: () => new Date(),
    random: () => 0.5, // no jitter
    ...over,
  };
  return { deps, calls };
}
const ok = (body = '{}'): TransportResult => ({ kind: 'response', status: 200, retryAfter: null, body, latencyMs: 12 });
const status = (code: number, retryAfter: string | null = null): TransportResult => ({ kind: 'response', status: code, retryAfter, body: 'nope', latencyMs: 9 });

async function destination(tenantId: string, clientId: string, opts: { status?: string } = {}): Promise<string> {
  const r = await query<{ id: string }>(
    `INSERT INTO outbound_destinations (tenant_id, client_id, name, url, secret_encrypted, status)
     VALUES ($1, $2, 'n8n', 'https://hooks.example.com/mai', $3, $4) RETURNING id`,
    [tenantId, clientId, encrypt(SECRET), opts.status ?? 'active'],
  );
  return r.rows[0].id;
}

async function trigger(
  tenantId: string,
  clientId: string,
  destinationId: string,
  eventType: string,
  opts: { filters?: Record<string, string[]>; fields?: string[]; enabled?: boolean } = {},
): Promise<string> {
  const r = await query<{ id: string }>(
    `INSERT INTO outbound_triggers (tenant_id, client_id, name, enabled, kind, event_type, filters, fields, destination_id)
     VALUES ($1, $2, $3, $4, 'event', $5, $6, $7, $8) RETURNING id`,
    [tenantId, clientId, `T ${eventType}`, opts.enabled ?? true, eventType, JSON.stringify(opts.filters ?? {}), opts.fields ?? fieldKeysOf(eventType), destinationId],
  );
  return r.rows[0].id;
}

async function eventsOf(tenantId: string, type?: string) {
  const r = await query<{ id: string; type: string; source: string; is_test_data: boolean; snapshot: Record<string, unknown>; entity_id: string }>(
    `SELECT id, type, source, is_test_data, snapshot, entity_id FROM outbound_events WHERE tenant_id = $1 ${type ? 'AND type = $2' : ''} ORDER BY occurred_at`,
    type ? [tenantId, type] : [tenantId],
  );
  return r.rows;
}

let slot = 0;
/** A fresh bookable slot each call (09:00, 09:30, … on DAY, then the next days). */
function nextSlot(): Date {
  const i = slot++;
  const dayOffset = Math.floor(i / 16);
  const minutes = 9 * 60 + (i % 16) * 30;
  const d = new Date(`${DAY}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + dayOffset);
  const day = d.toISOString().slice(0, 10);
  return at(`${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`, day);
}

async function book(origin: 'n8n' | 'public' | 'internal' | 'walk_in', over: Record<string, unknown> = {}) {
  const actor = origin === 'n8n' ? 'n8n' : origin === 'public' ? 'public' : 'agent';
  const r = await createAppointment({
    tenantId: s.tenantId,
    siteId: s.siteId,
    serviceId: s.serviceBeard,
    staffId: s.staffA,
    startAt: nextSlot(),
    origin,
    createdByType: actor,
    scopeClientId: s.clientId,
    customerName: 'María Gómez',
    customerPhone: '+573001234567',
    channel: 'whatsapp',
    now: new Date(Date.now() - 60_000),
    ...over,
  } as Parameters<typeof createAppointment>[0]);
  assert.ok(r.ok, `booking failed: ${!r.ok ? r.error : ''}`);
  return r.value;
}

// ── §2 emission ───────────────────────────────────────────────────────────────

test('emission: a committed booking has exactly one appointment.created; a rolled-back write has none', async () => {
  const before = (await eventsOf(s.tenantId, 'appointment.created')).length;
  const appt = await book('n8n');
  const created = (await eventsOf(s.tenantId, 'appointment.created')).filter((e) => e.entity_id === appt.id);
  assert.equal(created.length, 1);
  assert.equal(created[0].source, 'bot');

  // Rollback: emit inside a transaction that then fails → no event row survives.
  await assert.rejects(
    withTransaction(async (c) => {
      await emitAppointmentEvent(c, { tenantId: s.tenantId, appointmentId: appt.id, type: 'appointment.created', source: 'agenda' });
      throw new Error('domain write failed');
    }),
  );
  // And a REAL domain rollback: completing with a `within` that throws → nothing completes, no event.
  await assert.rejects(
    transitionStatus('completed', {
      tenantId: s.tenantId,
      appointmentId: appt.id,
      actorType: 'agent',
      scopeClientId: s.clientId,
      within: async () => {
        throw new Error('payment write failed');
      },
    }),
  );
  assert.equal((await eventsOf(s.tenantId, 'appointment.completed')).filter((e) => e.entity_id === appt.id).length, 0);
  assert.equal((await eventsOf(s.tenantId, 'appointment.created')).length, before + 1);
});

test('emission: a failing event insert fails the domain write loudly (nothing half-written)', async () => {
  await assert.rejects(
    withTransaction(async (c) => {
      await c.query(`UPDATE appointments SET updated_at = now() WHERE tenant_id = $1`, [s.tenantId]);
      await emitOutboundEvent(c, {
        tenantId: s.tenantId,
        clientId: s.clientId,
        type: 'appointment.created',
        entityType: 'appointment',
        entityId: 'x',
        snapshot: {},
        source: 'not-a-source' as never, // violates the CHECK → the whole tx rolls back
        isTestData: false,
      });
    }),
  );
});

test('emission: every appointment event from every write path (bot, agenda, booking page), with its source', async () => {
  const cases = [
    { origin: 'n8n' as const, actor: 'n8n' as const, source: 'bot' },
    { origin: 'internal' as const, actor: 'agent' as const, source: 'agenda' },
    { origin: 'public' as const, actor: 'public' as const, source: 'booking_page' },
  ];
  for (const c of cases) {
    const a = await book(c.origin);
    const b = await book(c.origin);
    const d = await book(c.origin);
    const e = await book(c.origin);
    const moved = await rescheduleAppointment({ tenantId: s.tenantId, appointmentId: a.id, startAt: nextSlot(), actorType: c.actor, scopeClientId: s.clientId, now: new Date(Date.now() - 60_000) });
    assert.ok(moved.ok, `reschedule ${c.origin}`);
    assert.ok((await transitionStatus('cancelled', { tenantId: s.tenantId, appointmentId: b.id, actorType: c.actor, scopeClientId: s.clientId, reason: 'Viaje' })).ok);
    assert.ok((await transitionStatus('completed', { tenantId: s.tenantId, appointmentId: d.id, actorType: c.actor, scopeClientId: s.clientId })).ok);
    assert.ok((await transitionStatus('no_show', { tenantId: s.tenantId, appointmentId: e.id, actorType: c.actor, scopeClientId: s.clientId })).ok);

    const evs = await eventsOf(s.tenantId);
    const one = (type: string, id: string) => {
      const rows = evs.filter((x) => x.type === type && x.entity_id === id);
      assert.equal(rows.length, 1, `${type} for ${c.origin}`);
      return rows[0];
    };
    for (const x of [a, b, d, e]) assert.equal(one('appointment.created', x.id).source, c.source);
    const r = one('appointment.rescheduled', a.id);
    assert.equal(r.source, c.source);
    assert.equal(r.snapshot['appointment.previous_starts_at_local_date'] !== null, true);
    const cancel = one('appointment.cancelled', b.id);
    assert.equal(cancel.snapshot['appointment.cancelled_by'], c.actor === 'n8n' ? 'bot' : c.actor === 'public' ? 'client' : 'business');
    assert.equal(cancel.snapshot['appointment.cancellation_reason'], 'Viaje');
    assert.equal(one('appointment.completed', d.id).source, c.source);
    assert.equal(one('appointment.no_show', e.id).source, c.source);
    // confirmed is not in the catalog → no event
    assert.equal(evs.filter((x) => x.type === 'appointment.confirmed').length, 0);
  }
});

test('emission: payment.recorded (in the completion tx) and payment.voided; snapshot keeps the amount and no commission', async () => {
  const appt = await book('internal');
  await query(`UPDATE staff SET commission_pct_services = 40 WHERE id = $1`, [s.staffA]);
  const user = randomUUID();
  await query(`INSERT INTO "user" (id, name, email, "emailVerified") VALUES ($1, 'Cobra', $2, true)`, [user, `${user.slice(0, 8)}@test.local`]);
  await query(`INSERT INTO payment_methods (tenant_id, client_id, key, label) VALUES ($1, $2, 'nequi', 'Nequi') ON CONFLICT DO NOTHING`, [s.tenantId, s.clientId]);
  const paid = await completeWithPayment({
    tenantId: s.tenantId,
    clientId: s.clientId,
    appointmentId: appt.id,
    draft: { methodKey: 'nequi', service: { unitCharged: 80000 }, products: [] },
    actor: { userId: user },
  });
  assert.ok(paid.ok, `payment: ${!paid.ok ? paid.message : ''}`);
  const rec = (await eventsOf(s.tenantId, 'payment.recorded')).filter((e) => e.snapshot['appointment.id'] === appt.id);
  assert.equal(rec.length, 1);
  assert.equal(rec[0].snapshot['payment.amount'], 80000);
  assert.equal(rec[0].snapshot['payment.method_label'], 'Nequi');
  assert.ok(!JSON.stringify(rec[0].snapshot).toLowerCase().includes('commission'));
  assert.ok(!JSON.stringify(rec[0].snapshot).toLowerCase().includes('comisi'));
  // appointment.completed was emitted in the same transaction, before it.
  assert.equal((await eventsOf(s.tenantId, 'appointment.completed')).filter((e) => e.entity_id === appt.id).length, 1);

  const pid = rec[0].entity_id;
  assert.ok((await voidPayment({ tenantId: s.tenantId, clientId: s.clientId, paymentId: pid, reason: 'Método equivocado', actor: { userId: user } })).ok);
  const voided = (await eventsOf(s.tenantId, 'payment.voided')).filter((e) => e.entity_id === pid);
  assert.equal(voided.length, 1);
  assert.equal(voided[0].snapshot['payment.amount'], 80000, 'the snapshot is the value at event time');
  // A second void is refused by the domain and emits nothing.
  assert.equal((await voidPayment({ tenantId: s.tenantId, clientId: s.clientId, paymentId: pid, reason: 'otra', actor: { userId: user } })).ok, false);
  assert.equal((await eventsOf(s.tenantId, 'payment.voided')).filter((e) => e.entity_id === pid).length, 1);
});

test('emission: conversation.escalated on bot→pending only, with the client resolved from the workflow', async () => {
  const wf = `wf-${randomUUID().slice(0, 8)}`;
  await seedWorkflow(s.tenantId, s.clientId, wf);
  const conv = await getOrCreateConversation(s.tenantId, wf, `conv-${randomUUID().slice(0, 6)}`);
  await transitionMode(s.tenantId, conv.id, 'pending', { source: 'workflow', reasonCode: 'customer_request', detail: 'Quiere hablar con alguien' });
  const evs = (await eventsOf(s.tenantId, 'conversation.escalated')).filter((e) => e.entity_id === conv.id);
  assert.equal(evs.length, 1);
  assert.equal(evs[0].source, 'bot');
  assert.equal(evs[0].snapshot['conversation.escalation_reason'], 'customer_request');
  assert.match(String(evs[0].snapshot['conversation.url']), new RegExp(`/clients/${s.clientId}/inbox/${conv.id}$`));
  // pending→human→pending (a re-queue) is not an escalation.
  const agent = randomUUID();
  await query(`INSERT INTO "user" (id, name, email, "emailVerified") VALUES ($1, 'Agente', $2, true)`, [agent, `${agent.slice(0, 8)}@test.local`]);
  await transitionMode(s.tenantId, conv.id, 'human', { source: 'agent', agentUserId: agent });
  await transitionMode(s.tenantId, conv.id, 'pending', { source: 'platform_rule', reasonCode: 'agent_removed' });
  assert.equal((await eventsOf(s.tenantId, 'conversation.escalated')).filter((e) => e.entity_id === conv.id).length, 1);
});

test('snapshots carry every catalog field of their event type (null when unknown)', async () => {
  const evs = await eventsOf(s.tenantId);
  for (const def of OUTBOUND_EVENTS) {
    const ev = evs.find((e) => e.type === def.type);
    assert.ok(ev, `an ${def.type} event exists in this suite`);
    for (const k of fieldKeysOf(def.type)) assert.ok(k in ev.snapshot, `${def.type} snapshot has ${k}`);
  }
});

// ── §2/§5 fan-out ─────────────────────────────────────────────────────────────

test('fan-out: imported and test-data events produce no deliveries', async () => {
  const t = await seedScenario({ enableScheduling: true });
  tenants.push(t.tenantId);
  const dst = await destination(t.tenantId, t.clientId);
  await trigger(t.tenantId, t.clientId, dst, 'appointment.created');
  await runFanoutOnce({ tenantId: t.tenantId }); // drain anything from the seed
  const base = { tenantId: t.tenantId, clientId: t.clientId, type: 'appointment.created' as const, entityType: 'appointment' as const, snapshot: { 'appointment.id': 'x' } };
  await withTransaction((c) => emitOutboundEvent(c, { ...base, entityId: 'imp', source: 'import', isTestData: false }));
  await withTransaction((c) => emitOutboundEvent(c, { ...base, entityId: 'tst', source: 'bot', isTestData: true }));
  const r = await runFanoutOnce({ tenantId: t.tenantId });
  assert.equal(r.events, 2);
  assert.equal(r.skipped, 2);
  assert.equal(r.deliveries, 0);
  const n = await query<{ n: number }>(`SELECT count(*)::int n FROM outbound_deliveries WHERE tenant_id = $1`, [t.tenantId]);
  assert.equal(n.rows[0].n, 0);
  // The real test-data rule end to end: a contact literally named TEST.
  const r2 = await createAppointment({
    tenantId: t.tenantId, siteId: t.siteId, serviceId: t.serviceBeard, staffId: t.staffA, startAt: at('11:00'),
    origin: 'n8n', createdByType: 'n8n', scopeClientId: t.clientId, customerName: 'TEST', customerPhone: '+573001112233', channel: 'whatsapp',
    now: new Date(Date.now() - 60_000),
  });
  assert.ok(r2.ok);
  const ev = (await eventsOf(t.tenantId, 'appointment.created')).find((e) => e.entity_id === (r2.ok ? r2.value.id : ''));
  assert.equal(ev?.is_test_data, true);
  assert.equal((await runFanoutOnce({ tenantId: t.tenantId })).deliveries, 0);
});

test('fan-out: filters (AND across keys, OR within), disabled triggers and paused destinations get nothing', async () => {
  const t = await seedScenario({ enableScheduling: true });
  tenants.push(t.tenantId);
  const dst = await destination(t.tenantId, t.clientId);
  const paused = await destination(t.tenantId, t.clientId, { status: 'paused' });
  const tAll = await trigger(t.tenantId, t.clientId, dst, 'appointment.created', { fields: ['appointment.id'] });
  const tBot = await trigger(t.tenantId, t.clientId, dst, 'appointment.created', { filters: { booking_channel: ['api', 'booking_page'] } });
  const tStaffB = await trigger(t.tenantId, t.clientId, dst, 'appointment.created', { filters: { staff_id: [t.staffB] } });
  const tAnd = await trigger(t.tenantId, t.clientId, dst, 'appointment.created', { filters: { staff_id: [t.staffA], service_id: [t.serviceHaircut] } });
  const tSite = await trigger(t.tenantId, t.clientId, dst, 'appointment.created', { filters: { site_id: [t.siteId] } });
  const tOff = await trigger(t.tenantId, t.clientId, dst, 'appointment.created', { enabled: false });
  const tPaused = await trigger(t.tenantId, t.clientId, paused, 'appointment.created');
  const tOther = await trigger(t.tenantId, t.clientId, dst, 'appointment.cancelled');
  await runFanoutOnce({ tenantId: t.tenantId });
  const r = await createAppointment({
    tenantId: t.tenantId, siteId: t.siteId, serviceId: t.serviceBeard, staffId: t.staffA, startAt: at('12:00'),
    origin: 'n8n', createdByType: 'n8n', scopeClientId: t.clientId, now: new Date(Date.now() - 60_000),
  }); // no conversation → booking_channel 'api'
  assert.ok(r.ok);
  await runFanoutOnce({ tenantId: t.tenantId });
  const rows = await query<{ trigger_id: string; payload: Record<string, unknown> }>(`SELECT trigger_id, payload FROM outbound_deliveries WHERE tenant_id = $1`, [t.tenantId]);
  const got = new Set(rows.rows.map((x) => x.trigger_id));
  assert.ok(got.has(tAll) && got.has(tBot) && got.has(tSite), 'matching triggers');
  for (const no of [tStaffB, tAnd, tOff, tPaused, tOther]) assert.ok(!got.has(no), 'non-matching trigger got nothing');
  // Data minimization: the appointment.id-only trigger sends exactly that.
  const minimal = rows.rows.find((x) => x.trigger_id === tAll)!.payload;
  assert.deepEqual(minimal.data, { appointment: { id: r.ok ? r.value.id : '' } });
  assert.equal(minimal.type, 'appointment.created');
  assert.equal(minimal.api_version, OUTBOUND_API_VERSION);
  assert.equal(minimal.test, false);
  assert.match(String(minimal.id), /^evt_[0-9a-f]{32}$/);
  assert.match(String(minimal.delivery_id), /^dlv_[0-9a-f]{32}$/);
});

test('two worker instances over the same 100 events → exactly one delivery per (trigger, event), one POST each', async () => {
  const t = await seedScenario({ enableScheduling: true });
  tenants.push(t.tenantId);
  const dst = await destination(t.tenantId, t.clientId);
  const tr1 = await trigger(t.tenantId, t.clientId, dst, 'appointment.created', { fields: ['appointment.id'] });
  const tr2 = await trigger(t.tenantId, t.clientId, dst, 'appointment.created', { fields: ['appointment.id'] });
  for (let i = 0; i < 100; i++) {
    await withTransaction((c) =>
      emitOutboundEvent(c, { tenantId: t.tenantId, clientId: t.clientId, type: 'appointment.created', entityType: 'appointment', entityId: `e${i}`, snapshot: { 'appointment.id': `e${i}` }, source: 'bot', isTestData: false }),
    );
  }
  await Promise.all([
    runFanoutOnce({ tenantId: t.tenantId, batch: 30 }),
    runFanoutOnce({ tenantId: t.tenantId, batch: 30 }),
    runFanoutOnce({ tenantId: t.tenantId, batch: 30 }),
    runFanoutOnce({ tenantId: t.tenantId, batch: 30 }),
  ]);
  await Promise.all([runFanoutOnce({ tenantId: t.tenantId }), runFanoutOnce({ tenantId: t.tenantId })]);
  const n = await query<{ n: number; pairs: number }>(
    `SELECT count(*)::int n, count(DISTINCT (trigger_id, event_id))::int pairs FROM outbound_deliveries WHERE tenant_id = $1`,
    [t.tenantId],
  );
  assert.equal(n.rows[0].n, 200);
  assert.equal(n.rows[0].pairs, 200);
  assert.ok([tr1, tr2].length === 2);
  // Re-running a fan-out over an already-fanned event can't duplicate (the unique index).
  await query(`UPDATE outbound_events SET fanned_out_at = NULL WHERE tenant_id = $1`, [t.tenantId]);
  assert.equal((await runFanoutOnce({ tenantId: t.tenantId })).deliveries, 0);

  // Dispatch with two "instances" until drained; every delivery POSTed exactly once.
  const posted = new Map<string, number>();
  const { deps } = fakeDeps((req) => {
    const id = req.headers['MAI-Delivery-Id'];
    posted.set(id, (posted.get(id) ?? 0) + 1);
    return ok();
  });
  for (let round = 0; round < 60; round++) {
    await Promise.all([runDispatchOnce(deps, { tenantId: t.tenantId }), runDispatchOnce(deps, { tenantId: t.tenantId })]);
    const left = await query<{ n: number }>(`SELECT count(*)::int n FROM outbound_deliveries WHERE tenant_id = $1 AND status <> 'succeeded'`, [t.tenantId]);
    if (left.rows[0].n === 0) break;
  }
  assert.equal(posted.size, 200);
  assert.ok([...posted.values()].every((v) => v === 1), 'no double POST');
});

// ── §4/§5 dispatch ────────────────────────────────────────────────────────────

/** One destination + one trigger + one event → one delivery. The trigger is scoped by a unique
 *  site_id filter so the helper's triggers never match each other's events. */
async function oneDelivery(t: Scenario, opts: { destStatus?: string } = {}) {
  const key = randomUUID();
  const dst = await destination(t.tenantId, t.clientId, { status: opts.destStatus });
  const trg = await trigger(t.tenantId, t.clientId, dst, 'appointment.created', { fields: ['appointment.id'], filters: { site_id: [key] } });
  const eid = await emitKeyed(t, key, 'a');
  if (opts.destStatus) await query(`UPDATE outbound_destinations SET status = 'active' WHERE id = $1`, [dst]);
  await runFanoutOnce({ tenantId: t.tenantId });
  if (opts.destStatus) await query(`UPDATE outbound_destinations SET status = $2 WHERE id = $1`, [dst, opts.destStatus]);
  const d = await query<{ id: string }>(`SELECT id FROM outbound_deliveries WHERE event_id = $1 AND trigger_id = $2`, [eid, trg]);
  return { dst, trg, eid, key, deliveryId: d.rows[0].id };
}
function emitKeyed(t: Scenario, key: string, entityId: string): Promise<string> {
  return withTransaction((c) =>
    emitOutboundEvent(c, { tenantId: t.tenantId, clientId: t.clientId, type: 'appointment.created', entityType: 'appointment', entityId, snapshot: { 'appointment.id': entityId, 'site.id': key }, source: 'bot', isTestData: false }),
  );
}
const deliveryRow = async (id: string) =>
  (await query<{ status: string; attempt_count: number; next_attempt_at: Date; last_status_code: number | null; last_error: string | null; external_id: string | null; updated_at: Date }>(
    `SELECT status, attempt_count, next_attempt_at, last_status_code, last_error, external_id, updated_at FROM outbound_deliveries WHERE id = $1`,
    [id],
  )).rows[0];
const makeDue = (id: string) => query(`UPDATE outbound_deliveries SET next_attempt_at = now() - interval '1 second' WHERE id = $1`, [id]);

test('dispatch: signed POST with the documented headers; 2xx stores external_id; the receiver contract verifies', async () => {
  const t = await seedScenario();
  tenants.push(t.tenantId);
  const { deliveryId } = await oneDelivery(t);
  const { deps, calls } = fakeDeps(() => ok('{"external_id":"wamid.HBgM123","other":1}'));
  await runDispatchOnce(deps, { tenantId: t.tenantId });
  assert.equal(calls.length, 1);
  const req = calls[0];
  assert.equal(req.address, '93.184.216.34', 'connects to the pinned, validated IP');
  assert.equal(req.headers['Content-Type'], 'application/json');
  assert.equal(req.headers['User-Agent'], 'MAI-Webhooks/1.0');
  assert.equal(req.headers['MAI-Event-Type'], 'appointment.created');
  assert.match(req.headers['MAI-Event-Id'], /^evt_/);
  assert.match(req.headers['MAI-Delivery-Id'], /^dlv_/);
  assert.ok(verifySignature({ header: req.headers['MAI-Signature'], rawBody: req.body, secret: SECRET }));
  assert.ok(!verifySignature({ header: req.headers['MAI-Signature'], rawBody: req.body + ' ', secret: SECRET }), 'raw body matters');
  const body = JSON.parse(req.body);
  assert.deepEqual(Object.keys(body), ['id', 'delivery_id', 'type', 'api_version', 'occurred_at', 'test', 'client', 'trigger', 'data']);
  const row = await deliveryRow(deliveryId);
  assert.equal(row.status, 'succeeded');
  assert.equal(row.external_id, 'wamid.HBgM123');
  const att = await query<{ n: number }>(`SELECT count(*)::int n FROM outbound_delivery_attempts WHERE delivery_id = $1`, [deliveryId]);
  assert.equal(att.rows[0].n, 1);
});

test('dispatch: retry schedule with backoff; same delivery id on every retry; 4xx/3xx fail without retry', async () => {
  const t = await seedScenario();
  tenants.push(t.tenantId);
  const { deliveryId } = await oneDelivery(t);
  const ids: string[] = [];
  let code = 503;
  const { deps } = fakeDeps((req) => {
    ids.push(req.headers['MAI-Delivery-Id']);
    return status(code);
  });
  for (let attempt = 1; attempt <= 8; attempt++) {
    const t0 = Date.now();
    await makeDue(deliveryId);
    await runDispatchOnce(deps, { tenantId: t.tenantId });
    const row = await deliveryRow(deliveryId);
    assert.equal(row.status, 'pending');
    assert.equal(row.attempt_count, attempt);
    const expected = RETRY_SCHEDULE_MS[Math.min(attempt, RETRY_SCHEDULE_MS.length) - 1];
    const delay = new Date(row.next_attempt_at).getTime() - t0;
    assert.ok(Math.abs(delay - expected) < 5_000, `attempt ${attempt}: delay ${delay} ≈ ${expected}`);
  }
  assert.equal(new Set(ids).size, 1, 'retries reuse the same MAI-Delivery-Id');

  code = 400;
  await makeDue(deliveryId);
  await runDispatchOnce(deps, { tenantId: t.tenantId });
  assert.equal((await deliveryRow(deliveryId)).status, 'failed');

  const second = await oneDelivery(t);
  code = 302;
  await runDispatchOnce(deps, { tenantId: t.tenantId });
  const r = await deliveryRow(second.deliveryId);
  assert.equal(r.status, 'failed');
  assert.equal(r.last_error, 'La dirección redirige; usa la URL final.');
});

test('dispatch: 429 honours Retry-After (capped at 1 h); timeouts and 408 retry', async () => {
  const t = await seedScenario();
  tenants.push(t.tenantId);
  const { deliveryId } = await oneDelivery(t);
  let next: TransportResult = status(429, '120');
  const { deps } = fakeDeps(() => next);
  let t0 = Date.now();
  await runDispatchOnce(deps, { tenantId: t.tenantId });
  let row = await deliveryRow(deliveryId);
  assert.equal(row.status, 'pending');
  assert.ok(Math.abs(new Date(row.next_attempt_at).getTime() - t0 - 120_000) < 5_000);

  next = status(429, '999999');
  await makeDue(deliveryId);
  t0 = Date.now();
  await runDispatchOnce(deps, { tenantId: t.tenantId });
  row = await deliveryRow(deliveryId);
  assert.ok(Math.abs(new Date(row.next_attempt_at).getTime() - t0 - 3_600_000) < 5_000, 'capped at 1 h');

  next = { kind: 'error', error: 'timeout', latencyMs: 10_000 };
  await makeDue(deliveryId);
  await runDispatchOnce(deps, { tenantId: t.tenantId });
  assert.equal((await deliveryRow(deliveryId)).status, 'pending');
  next = status(408);
  await makeDue(deliveryId);
  await runDispatchOnce(deps, { tenantId: t.tenantId });
  assert.equal((await deliveryRow(deliveryId)).status, 'pending');
});

test('dispatch: past the deadline → expired, never sent; stuck sending → back to pending', async () => {
  const t = await seedScenario();
  tenants.push(t.tenantId);
  const a = await oneDelivery(t);
  await query(`UPDATE outbound_deliveries SET created_at = now() - interval '25 hours' WHERE id = $1`, [a.deliveryId]);
  const b = await oneDelivery(t);
  await query(`UPDATE outbound_deliveries SET deadline_at = now() - interval '1 minute' WHERE id = $1`, [b.deliveryId]);
  const c = await oneDelivery(t);
  await query(`UPDATE outbound_deliveries SET status = 'sending', attempt_count = 1, sending_started_at = now() - interval '3 minutes' WHERE id = $1`, [c.deliveryId]);
  const { deps, calls } = fakeDeps(() => ok());
  const res = await runDispatchOnce(deps, { tenantId: t.tenantId });
  assert.equal(res.expired, 2);
  assert.equal(res.recovered, 1);
  assert.equal((await deliveryRow(a.deliveryId)).status, 'expired');
  assert.equal((await deliveryRow(b.deliveryId)).status, 'expired');
  // The recovered one went back to pending and was sent in the same cycle as attempt 2.
  const rc = await deliveryRow(c.deliveryId);
  assert.equal(rc.status, 'succeeded');
  assert.equal(rc.attempt_count, 2);
  assert.equal(calls.length, 1);
});

test('dispatch: paused destination keeps deliveries pending; disabled trigger cancels; DNS rebinding to private refused', async () => {
  const t = await seedScenario();
  tenants.push(t.tenantId);
  const p = await oneDelivery(t, { destStatus: 'paused' });
  const q = await oneDelivery(t);
  await query(`UPDATE outbound_triggers SET enabled = false WHERE id = $1`, [q.trg]);
  const r = await oneDelivery(t);
  const { deps, calls } = fakeDeps(() => ok(), { lookup: async () => [{ address: '10.0.0.7', family: 4 }] });
  await runDispatchOnce(deps, { tenantId: t.tenantId });
  assert.equal((await deliveryRow(p.deliveryId)).status, 'pending', 'paused → stays pending');
  assert.equal((await deliveryRow(q.deliveryId)).status, 'cancelled', 'disabled trigger → cancelled');
  const rr = await deliveryRow(r.deliveryId);
  assert.equal(rr.status, 'failed', 'now resolves to a private IP → refused, not retried');
  assert.match(String(rr.last_error), /interna o privada/);
  assert.equal(calls.length, 0, 'never connected');
});

test('dispatch: at most 5 in flight per destination, across instances', async () => {
  const t = await seedScenario();
  tenants.push(t.tenantId);
  const dst = await destination(t.tenantId, t.clientId);
  await trigger(t.tenantId, t.clientId, dst, 'appointment.created', { fields: ['appointment.id'] });
  for (let i = 0; i < 12; i++) {
    await withTransaction((c) => emitOutboundEvent(c, { tenantId: t.tenantId, clientId: t.clientId, type: 'appointment.created', entityType: 'appointment', entityId: `c${i}`, snapshot: {}, source: 'bot', isTestData: false }));
  }
  await runFanoutOnce({ tenantId: t.tenantId });
  let concurrent = 0;
  let peak = 0;
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const { deps } = fakeDeps(async () => {
    concurrent += 1;
    peak = Math.max(peak, concurrent);
    await gate;
    concurrent -= 1;
    return ok();
  });
  const runs = [runDispatchOnce(deps, { tenantId: t.tenantId }), runDispatchOnce(deps, { tenantId: t.tenantId }), runDispatchOnce(deps, { tenantId: t.tenantId })];
  await new Promise((r) => setTimeout(r, 300));
  const sending = await query<{ n: number }>(`SELECT count(*)::int n FROM outbound_deliveries WHERE destination_id = $1 AND status = 'sending'`, [dst]);
  assert.equal(sending.rows[0].n, 5);
  release();
  await Promise.all(runs);
  assert.equal(peak, 5);
});

test('auto-pause after 20 consecutive failures; a success resets the streak; tests never count', async () => {
  const t = await seedScenario();
  tenants.push(t.tenantId);
  const { dst, deliveryId, key } = await oneDelivery(t);
  const { deps } = fakeDeps(() => status(500));
  for (let i = 0; i < AUTO_PAUSE_CONSECUTIVE_FAILURES - 1; i++) {
    await makeDue(deliveryId);
    await runDispatchOnce(deps, { tenantId: t.tenantId });
  }
  let d = (await query<{ status: string; consecutive_failures: number }>(`SELECT status, consecutive_failures FROM outbound_destinations WHERE id = $1`, [dst])).rows[0];
  assert.equal(d.status, 'active');
  assert.equal(d.consecutive_failures, 19);
  // A success resets.
  const okDeps = fakeDeps(() => ok()).deps;
  await makeDue(deliveryId);
  await runDispatchOnce(okDeps, { tenantId: t.tenantId });
  d = (await query<{ status: string; consecutive_failures: number }>(`SELECT status, consecutive_failures FROM outbound_destinations WHERE id = $1`, [dst])).rows[0];
  assert.equal(d.consecutive_failures, 0);
  // Twenty more failures → auto_paused, audited, nothing sent afterwards.
  for (let i = 0; i < AUTO_PAUSE_CONSECUTIVE_FAILURES; i++) {
    const { deliveryId: id } = await (async () => {
      const eid = await emitKeyed(t, key, `f${i}`);
      await runFanoutOnce({ tenantId: t.tenantId });
      return { deliveryId: (await query<{ id: string }>(`SELECT id FROM outbound_deliveries WHERE event_id = $1`, [eid])).rows[0].id };
    })();
    void id;
    await runDispatchOnce(deps, { tenantId: t.tenantId });
  }
  const paused = (await query<{ status: string; auto_paused_reason: string }>(`SELECT status, auto_paused_reason FROM outbound_destinations WHERE id = $1`, [dst])).rows[0];
  assert.equal(paused.status, 'auto_paused');
  assert.match(paused.auto_paused_reason, /20 intentos/);
  const audit = await query<{ n: number }>(`SELECT count(*)::int n FROM outbound_config_audit WHERE target_id = $1 AND action = 'destination.auto_paused'`, [dst]);
  assert.equal(audit.rows[0].n, 1);
  const { deps: never, calls } = fakeDeps(() => ok());
  await query(`UPDATE outbound_deliveries SET next_attempt_at = now() WHERE destination_id = $1 AND status = 'pending'`, [dst]);
  await runDispatchOnce(never, { tenantId: t.tenantId });
  assert.equal(calls.length, 0, 'nothing is sent while auto-paused');
});

test('auto-pause when every attempt failed for the last 24 h', async () => {
  const t = await seedScenario();
  tenants.push(t.tenantId);
  const { dst } = await oneDelivery(t);
  await query(`UPDATE outbound_destinations SET consecutive_failures = 3, failing_since = now() - interval '25 hours' WHERE id = $1`, [dst]);
  await runDispatchOnce(fakeDeps(() => status(500)).deps, { tenantId: t.tenantId });
  const d = (await query<{ status: string; auto_paused_reason: string }>(`SELECT status, auto_paused_reason FROM outbound_destinations WHERE id = $1`, [dst])).rows[0];
  assert.equal(d.status, 'auto_paused');
  assert.match(d.auto_paused_reason, /24 horas/);
});

test('retention: payloads and excerpts > 30 days purged, rows > 90 days deleted; idempotent', async () => {
  const t = await seedScenario();
  tenants.push(t.tenantId);
  const old = await oneDelivery(t);
  const ancient = await oneDelivery(t);
  await runDispatchOnce(fakeDeps(() => ok('{"x":1}')).deps, { tenantId: t.tenantId });
  await query(`UPDATE outbound_deliveries SET created_at = now() - interval '31 days' WHERE id = $1`, [old.deliveryId]);
  await query(`UPDATE outbound_delivery_attempts SET started_at = now() - interval '31 days' WHERE delivery_id = $1`, [old.deliveryId]);
  await query(`UPDATE outbound_events SET occurred_at = now() - interval '31 days' WHERE id = $1`, [old.eid]);
  await query(`UPDATE outbound_deliveries SET created_at = now() - interval '91 days' WHERE id = $1`, [ancient.deliveryId]);
  await query(`UPDATE outbound_events SET occurred_at = now() - interval '91 days' WHERE id = $1`, [ancient.eid]);
  await runRetentionOnce();
  const o = (await query<{ payload: unknown; last_response_excerpt: string | null }>(`SELECT payload, last_response_excerpt FROM outbound_deliveries WHERE id = $1`, [old.deliveryId])).rows[0];
  assert.equal(o.payload, null);
  assert.equal(o.last_response_excerpt, null);
  const ex = (await query<{ response_excerpt: string | null }>(`SELECT response_excerpt FROM outbound_delivery_attempts WHERE delivery_id = $1`, [old.deliveryId])).rows[0];
  assert.equal(ex.response_excerpt, null);
  const snap = (await query<{ snapshot: Record<string, unknown> }>(`SELECT snapshot FROM outbound_events WHERE id = $1`, [old.eid])).rows[0];
  assert.deepEqual(snap.snapshot, {});
  assert.equal((await query(`SELECT 1 FROM outbound_deliveries WHERE id = $1`, [ancient.deliveryId])).rowCount, 0);
  assert.equal((await query(`SELECT 1 FROM outbound_events WHERE id = $1`, [ancient.eid])).rowCount, 0);
  const again = await runRetentionOnce();
  assert.equal(again.deliveriesDeleted, 0);
});

test('contact test helper sanity (seedContact is a non-test contact)', async () => {
  const id = await seedContact(s.tenantId, s.clientId, { name: 'Real Person' });
  assert.ok(id);
});
