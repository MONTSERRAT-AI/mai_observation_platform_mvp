import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { after, test } from 'node:test';
import type { PoolClient } from 'pg';
import { pool, query } from '../../src/db/client.js';
import { cleanupTenant, closeDb, seedScenario, seedWorkflow } from './fixtures.js';
import { getValueDashboardContext, loadValueDashboard } from '../../src/db/repositories/valueDashboard.js';
import { resolveValuePeriod } from '../../src/analytics/valueDashboardModel.js';
import { appointmentOutcomes, appointmentTotals, countBridge, moneyBridge } from '../../src/db/repositories/metrics.js';
import { AUTOMATION_ORIGINS } from '../../src/metrics/sql.js';
import { loadRecountInput, recountConversations } from '../../src/metrics/conversationRecount.js';
import { listAiClientActivity } from '../../src/db/repositories/llmUsage.js';
import { preferredChannelSelect } from '../../src/db/repositories/contacts.js';
import { getContactTimeline } from '../../src/db/repositories/contactTimeline.js';
import { listConversationSchedulingEvents } from '../../src/db/repositories/handoff.js';
import { botKey } from '../../src/scheduling/botValues.js';
import { up, down } from '../../migrations/1851700000000_bot-origin-actor.js';

/**
 * saas-3.2 — every DB-backed reader of the bot's origin/actor gives the SAME result whether the bot's
 * rows carry 'n8n' (the history), a MIX of 'n8n' and 'bot', or only 'bot' (what the engine writes).
 * One scenario, measured three times; the second and third flip the rows in place (no other change).
 * The fixed clock is in a past year: nothing here is compared with the real now.
 */

after(closeDb);

const NOW = new Date('2025-10-19T17:00:00Z'); // 12:00 in Bogotá
const TZ = 'America/Bogota';

async function scenario() {
  const s = await seedScenario();
  await seedWorkflow(s.tenantId, s.clientId, 'wf-bot');
  const contact = async (name: string) =>
    (await query<{ id: string }>(`INSERT INTO contacts (tenant_id, client_id, channel, channel_user_id, name) VALUES ($1, $2, 'whatsapp', $3, $4) RETURNING id`, [s.tenantId, s.clientId, randomUUID(), name])).rows[0].id;
  const conv = async (ref: string, contactId: string | null) =>
    (await query<{ id: string }>(`INSERT INTO conversations (tenant_id, n8n_workflow_id, conversation_ref, contact_id) VALUES ($1, 'wf-bot', $2, $3) RETURNING id`, [s.tenantId, ref, contactId])).rows[0].id;
  const msg = (c: string, sender: string, at: string) =>
    query(`INSERT INTO handoff_messages (tenant_id, conversation_id, sender, text, status, occurred_at) VALUES ($1, $2, $3, 'x', $4, $5)`, [s.tenantId, c, sender, sender === 'user' ? 'received' : 'sent', at]);
  const appt = async (o: { origin: string; createdAt: string; startAt: string; status?: string; price?: string | null; conv?: string | null; contact?: string | null }) => {
    const start = new Date(o.startAt);
    const end = new Date(start.getTime() + 30 * 60000);
    const by = o.origin === 'n8n' ? 'n8n' : o.origin === 'public' ? 'public' : 'agent';
    return (await query<{ id: string }>(
      `INSERT INTO appointments (tenant_id, client_id, site_id, staff_id, service_id, source_conversation_id, contact_id, start_at, service_end_at, blocked_from, blocked_until,
         service_name_snapshot, duration_min_snapshot, price_snapshot, buffer_before_min_snapshot, buffer_after_min_snapshot, status, origin, created_by_type, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$8,$9,'Corte',30,$10,0,0,$11,$12,$13,$14) RETURNING id`,
      [s.tenantId, s.clientId, s.siteId, s.staffA, s.serviceHaircut, o.conv ?? null, o.contact ?? null, start, end,
        o.price === undefined ? '50000' : o.price, o.status ?? 'scheduled', o.origin, by, new Date(o.createdAt)],
    )).rows[0].id;
  };
  const event = (apptId: string, type: string, actor: string, at: string) =>
    query(`INSERT INTO appointment_events (tenant_id, appointment_id, event_type, actor_type, created_at) VALUES ($1,$2,$3,$4,$5)`, [s.tenantId, apptId, type, actor, at]);
  const pay = (apptId: string, total: string) =>
    query(`INSERT INTO payments (tenant_id, client_id, appointment_id, method_key, total, recorded_by) VALUES ($1,$2,$3,'efectivo',$4,'seed')`, [s.tenantId, s.clientId, apptId, total]);

  const k1 = await contact('Laura');
  const k2 = await contact('Diego');
  const c1 = await conv('c1', k1); await msg(c1, 'user', '2025-10-05T15:00:00Z'); await msg(c1, 'bot', '2025-10-05T15:00:10Z');
  const c2 = await conv('c2', k2); await msg(c2, 'user', '2025-10-06T08:00:00Z'); await msg(c2, 'bot', '2025-10-06T08:00:20Z');
  await msg(c2, 'user', '2025-10-06T16:00:00Z'); await msg(c2, 'human_agent', '2025-10-06T16:05:00Z');
  const c3 = await conv('c3', null); await msg(c3, 'user', '2025-10-08T15:00:00Z'); await msg(c3, 'bot', '2025-10-08T15:00:30Z');

  // The bot's appointments: every state, priced and unpriced, in and out of hours (03:00 local), linked or not.
  const bot = [
    await appt({ origin: 'n8n', createdAt: '2025-10-05T15:01:00Z', startAt: '2025-10-07T15:00:00Z', status: 'completed', conv: c1, contact: k1 }),
    await appt({ origin: 'n8n', createdAt: '2025-10-06T08:01:00Z', startAt: '2025-10-09T16:00:00Z', status: 'completed', price: null, conv: c2, contact: k2 }),
    await appt({ origin: 'n8n', createdAt: '2025-10-08T15:01:00Z', startAt: '2025-10-10T15:00:00Z', status: 'no_show', conv: c3 }),
    await appt({ origin: 'n8n', createdAt: '2025-10-09T08:30:00Z', startAt: '2025-10-11T15:00:00Z', status: 'cancelled', contact: k1 }),
    await appt({ origin: 'n8n', createdAt: '2025-10-10T15:00:00Z', startAt: '2025-10-12T15:00:00Z', status: 'scheduled', contact: k1 }), // past, unclosed
    await appt({ origin: 'n8n', createdAt: '2025-10-15T15:00:00Z', startAt: '2025-10-25T15:00:00Z', status: 'confirmed', contact: k2 }),
    await appt({ origin: 'n8n', createdAt: '2025-09-10T15:00:00Z', startAt: '2025-09-25T15:00:00Z', status: 'completed' }), // previous period
    await appt({ origin: 'n8n', createdAt: '2025-09-28T08:00:00Z', startAt: '2025-10-03T15:00:00Z', status: 'completed', price: '70000', contact: k2 }),
  ];
  await pay(bot[0], '55000');
  await pay(bot[7], '70000');
  // Others: the booking page and the team (never the bot).
  const pub = await appt({ origin: 'public', createdAt: '2025-10-07T15:00:00Z', startAt: '2025-10-08T16:00:00Z', status: 'completed', contact: k2 });
  await pay(pub, '50000');
  await appt({ origin: 'internal', createdAt: '2025-10-07T15:00:00Z', startAt: '2025-10-08T17:00:00Z', status: 'completed', contact: k1 });
  await appt({ origin: 'walk_in', createdAt: '2025-10-08T17:00:00Z', startAt: '2025-10-08T17:00:00Z', status: 'completed' });

  // The bot's changes (Q6, the timeline, the Inbox strip) beside the team's.
  await event(bot[0], 'appointment_created', 'n8n', '2025-10-05T15:01:00Z');
  await event(bot[0], 'appointment_confirmed', 'n8n', '2025-10-06T15:00:00Z');
  await event(bot[1], 'appointment_created', 'n8n', '2025-10-06T08:01:00Z');
  await event(bot[1], 'appointment_rescheduled', 'n8n', '2025-10-07T15:00:00Z');
  await event(bot[2], 'appointment_created', 'n8n', '2025-10-08T15:01:00Z');
  await event(bot[3], 'appointment_cancelled', 'n8n', '2025-10-10T15:00:00Z');
  await event(bot[4], 'appointment_confirmed', 'n8n', '2025-10-11T15:00:00Z');
  await event(bot[4], 'appointment_rescheduled', 'agent', '2025-10-11T16:00:00Z');
  await event(pub, 'appointment_created', 'public', '2025-10-07T15:00:00Z');
  return { s, k1, k2, c1, c2, c3, bot };
}

type Sc = Awaited<ReturnType<typeof scenario>>;

const sortRows = <T>(rows: T[]): T[] => [...rows].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));

/** Every DB-backed reader the piece touched, on the scenario. */
async function measure(sc: Sc) {
  const { s } = sc;
  const ctx = (await getValueDashboardContext(s.tenantId, s.clientId))!;
  const p = resolveValuePeriod({ period: 'last_30' }, NOW, ctx.tz);
  assert.ok(p.ok);
  const period = p.period;
  const w = { fromIso: period.startUtc, toIso: period.endUtc };
  const vd = await loadValueDashboard(ctx, period, NOW);
  return {
    valueDashboard: vd,
    outcomesByOrigin: sortRows(await appointmentOutcomes(s.tenantId, s.clientId, w, NOW, { basis: 'created', groupBy: ['origin', 'state'] })),
    outcomesByDayOrigin: sortRows(await appointmentOutcomes(s.tenantId, s.clientId, w, NOW, { basis: 'created', origins: AUTOMATION_ORIGINS, tz: ctx.tz, groupBy: ['day', 'origin'] })),
    autoTotalsStart: await appointmentTotals(s.tenantId, s.clientId, w, NOW, { basis: 'start', origins: AUTOMATION_ORIGINS }),
    autoTotalsCreated: await appointmentTotals(s.tenantId, s.clientId, w, NOW, { basis: 'created', origins: AUTOMATION_ORIGINS }),
    moneyBridge: await moneyBridge(s.tenantId, s.clientId, w),
    countBridge: await countBridge(s.tenantId, s.clientId, w),
    recount: recountConversations(await loadRecountInput(query, { tenantId: s.tenantId, clientId: s.clientId, fromIso: period.startUtc, toIso: period.endUtc, now: NOW })),
    aiActivity: await listAiClientActivity({ tenantId: s.tenantId, from: new Date(period.startUtc), to: new Date(period.endUtc), timeZone: TZ, clientId: s.clientId }),
    preferredChannel: (await query(`${preferredChannelSelect('ct.tenant_id = $1 AND ct.client_id = $2')} ORDER BY ct.id`, [s.tenantId, s.clientId])).rows,
    timelineActors: (await getContactTimeline(s.tenantId, s.clientId, sc.k1, { kinds: ['appointment'] })).items.map((i) => [i.kind, i.actor]),
    inboxStripActors: (await Promise.all([sc.c1, sc.c2, sc.c3].map((c) => listConversationSchedulingEvents(s.tenantId, s.clientId, c))))
      .flat().map((e) => [e.event_type, botKey(e.actor_type)]),
  };
}

/** Flip the bot's rows to 'bot': `every` = all of them, else every other one (a mix). */
async function flip(sc: Sc, every: boolean) {
  const ids = every ? sc.bot : sc.bot.filter((_, i) => i % 2 === 1);
  await query(`UPDATE appointments SET origin = 'bot', created_by_type = 'bot' WHERE tenant_id = $1 AND id = ANY($2::uuid[])`, [sc.s.tenantId, ids]);
  const ev = await query<{ id: string }>(`SELECT id FROM appointment_events WHERE tenant_id = $1 AND actor_type = 'n8n' ORDER BY created_at, id`, [sc.s.tenantId]);
  const evIds = every ? ev.rows.map((r) => r.id) : ev.rows.filter((_, i) => i % 2 === 0).map((r) => r.id);
  await query(`UPDATE appointment_events SET actor_type = 'bot' WHERE tenant_id = $1 AND id = ANY($2::uuid[])`, [sc.s.tenantId, evIds]);
  const n = await query<{ o: string; e: string }>(
    `SELECT (SELECT count(*) FROM appointments WHERE tenant_id = $1 AND origin = 'bot') AS o, (SELECT count(*) FROM appointment_events WHERE tenant_id = $1 AND actor_type = 'bot') AS e`, [sc.s.tenantId]);
  return { appointments: Number(n.rows[0].o), events: Number(n.rows[0].e) };
}

test("every reader: a mix of 'n8n' and 'bot' rows (and all 'bot') gives exactly the all-'n8n' result", async () => {
  const sc = await scenario();
  try {
    const allN8n = await measure(sc);

    // Not vacuous: the scenario reaches every bot path of every reader.
    const vd = allN8n.valueDashboard;
    const botCreated = Object.values(vd.created.bot).reduce((n, b) => n + b.count, 0);
    assert.ok(botCreated >= 5, 'value dashboard: bot channel counted');
    assert.ok(vd.botActions.rescheduled + vd.botActions.cancelled + vd.botActions.confirmed >= 3, 'Q6: bot actions counted');
    assert.ok(Object.values(vd.outOfHours).reduce((n, v) => n + v, 0) > 0, 'Q5h: out-of-hours bot bookings counted');
    assert.ok(vd.conversations.classes.u2CitaBot + vd.conversations.classes.conIntervencionHumanaYCitaBot > 0, 'Q2d: conversations with a bot booking');
    assert.ok(allN8n.recount.citaBot + allN8n.recount.conIntervencionYCita > 0, 'recount: bot bookings');
    assert.ok(allN8n.outcomesByOrigin.some((r) => r.origin === 'bot'), "metrics: the bot groups under one key ('bot')");
    assert.ok(!allN8n.outcomesByOrigin.some((r) => r.origin === 'n8n'), 'metrics: no second bot key');
    assert.ok(allN8n.autoTotalsCreated.with_cancelled > 1, 'automation totals include the bot');
    assert.ok(allN8n.aiActivity[0]?.bot_appointments > 0, 'AI costs: bot appointments');
    assert.ok(allN8n.preferredChannel.some((r) => r.ch === 'whatsapp'), 'Canal preferido: the bot = WhatsApp');
    assert.ok(allN8n.inboxStripActors.some(([, a]) => a === 'bot'), 'Inbox strip: the bot');

    const mixed = await flip(sc, false);
    assert.ok(mixed.appointments > 0 && mixed.appointments < sc.bot.length && mixed.events > 0, 'a real mix');
    assert.deepEqual(await measure(sc), allN8n, "mix of 'n8n' and 'bot' = all 'n8n'");

    const all = await flip(sc, true);
    assert.equal(all.appointments, sc.bot.length);
    assert.deepEqual(await measure(sc), allN8n, "all 'bot' = all 'n8n'");
  } finally {
    await cleanupTenant(sc.s.tenantId);
  }
});

test("the metrics check script prints the same report for 'n8n', a mix and 'bot'", async () => {
  const sc = await scenario();
  try {
    const run = () => {
      const r = spawnSync(process.execPath, ['--import', 'tsx', 'src/scripts/metricsCheck.ts', '--tenant', sc.s.tenantId, '--client', sc.s.clientId, '--period', '2025-10', '--now', NOW.toISOString()], {
        env: { ...process.env, LOG_LEVEL: 'fatal' }, encoding: 'utf8',
      });
      return { status: r.status, out: r.stdout, err: r.stderr.slice(0, 600) };
    };
    const before = run();
    assert.ok(before.out.length > 0, `the script ran: status ${before.status} ${before.err}`);
    await flip(sc, false);
    assert.deepEqual(run(), before, 'mix');
    await flip(sc, true);
    assert.deepEqual(run(), before, "all 'bot'");
  } finally {
    await cleanupTenant(sc.s.tenantId);
  }
});

/** Run the migration MODULE's own statements on one client (same technique as setterMigration). */
async function runMigration(client: PoolClient, fn: (pgm: { sql: (s: string) => void }) => Promise<void>) {
  const sqls: string[] = [];
  await fn({ sql: (s: string) => sqls.push(s) });
  for (const s of sqls) await client.query(s);
}

test("1851700000000: 'bot' allowed in the three columns, 'n8n' still valid, nothing else; down refuses over 'bot' rows", async () => {
  const s = await seedScenario();
  const client = await pool.connect();
  const insert = (origin: string, by: string) =>
    client.query(
      `INSERT INTO appointments (tenant_id, client_id, site_id, staff_id, service_id, start_at, service_end_at, blocked_from, blocked_until,
         service_name_snapshot, duration_min_snapshot, status, origin, created_by_type, created_at)
       VALUES ($1,$2,$3,$4,$5, now() - interval '400 days', now() - interval '400 days' + interval '30 minutes', now() - interval '400 days', now() - interval '400 days' + interval '30 minutes',
         'Corte',30,'completed',$6,$7, now() - interval '400 days') RETURNING id`,
      [s.tenantId, s.clientId, s.siteId, s.staffA, s.serviceHaircut, origin, by]);
  const savepoint = async (fn: () => Promise<unknown>) => {
    await client.query('SAVEPOINT sp');
    try { await fn(); await client.query('RELEASE SAVEPOINT sp'); return null; } catch (e) { await client.query('ROLLBACK TO SAVEPOINT sp'); return (e as { code?: string }).code ?? 'error'; }
  };
  try {
    await client.query('BEGIN');
    // The live schema is already migrated: the new values are accepted; garbage is not.
    const id = (await insert('bot', 'bot')).rows[0].id;
    await client.query(`INSERT INTO appointment_events (tenant_id, appointment_id, event_type, actor_type) VALUES ($1,$2,'appointment_created','bot')`, [s.tenantId, id]);
    assert.equal(await savepoint(() => insert('n8n', 'n8n')), null, "'n8n' stays valid");
    assert.equal(await savepoint(() => insert('robot', 'bot')), '23514', 'origin: unknown value refused');
    assert.equal(await savepoint(() => insert('bot', 'robot')), '23514', 'created_by_type: unknown value refused');
    assert.equal(await savepoint(() => client.query(`INSERT INTO appointment_events (tenant_id, appointment_id, event_type, actor_type) VALUES ($1,$2,'manual_note','robot')`, [s.tenantId, id])), '23514', 'actor_type: unknown value refused');

    // down refuses while a 'bot' row exists (it never rewrites a row).
    assert.match(String(await savepoint(() => runMigration(client, down))), /^P0001$/, "down refused over 'bot' rows");

    // Without 'bot' rows: down restores the old lists exactly, up widens them again.
    await client.query(`DELETE FROM appointments WHERE id = $1`, [id]);
    assert.equal(await savepoint(() => runMigration(client, down)), null, 'down runs with no bot rows');
    assert.equal(await savepoint(() => insert('bot', 'agent')), '23514', "after down: origin 'bot' refused");
    assert.equal(await savepoint(() => insert('internal', 'bot')), '23514', "after down: created_by_type 'bot' refused");
    assert.equal(await savepoint(() => insert('n8n', 'n8n')), null, "after down: 'n8n' valid");
    await runMigration(client, up);
    assert.equal(await savepoint(() => insert('bot', 'bot')), null, 'after up again: bot accepted');
  } finally {
    await client.query('ROLLBACK');
    client.release();
    await cleanupTenant(s.tenantId);
  }
});
