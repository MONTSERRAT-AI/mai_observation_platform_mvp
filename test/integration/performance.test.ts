import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { query } from '../../src/db/client.js';
import { performanceReads, type PerformanceWindow } from '../../src/db/repositories/performance.js';
import {
  performanceDayBuckets,
  performanceServiceRows,
  performanceTeam,
  performanceTotals,
  performanceWeekBuckets,
} from '../../src/metrics/performance.js';
import { resolveMetricsPeriod } from '../../src/metrics/period.js';
import { zonedPartsToUtc } from '../../src/scheduling/timezone.js';
import { cleanupTenant, closeDb, seedScenario, type Scenario } from './fixtures.js';

/**
 * fase-4 — the professional's dashboard (docs/data/metrics.md §2.5) on a hand-built month with the
 * expected numbers written out:
 *   - cobrado en servicios follows the APPOINTMENT's professional (not the line's seller), never
 *     products, never a voided payment, never test data;
 *   - Σ per service = Σ per day = Σ per week = the professional's total;
 *   - Σ per professional = the business total, and that total = an independent SQL count;
 *   - occupancy = Σ booked ÷ Σ schedule (the rollup), the team's too;
 *   - a professional's own read (team: false) carries nothing about anyone else.
 */

const TZ = 'America/Bogota';
const bog = (y: number, m: number, d: number, h = 10) => zonedPartsToUtc(y, m, d, h, 0, TZ);
const NOW = new Date('2024-11-20T15:00:00Z'); // 20 Nov 2024, 10:00 Bogotá
const NOV = resolveMetricsPeriod({ period: '2024-11' }, NOW, TZ);
const win = (w: NonNullable<typeof NOV.window>): PerformanceWindow => ({ fromIso: w.fromIso, toIso: w.toIso, fromDay: w.fromDay, toDay: w.toDay });

let s: Scenario;
after(async () => {
  if (s) await cleanupTenant(s.tenantId);
  await closeDb();
});
const one = async <T>(sql: string, params: unknown[]): Promise<T> => (await query<T>(sql, params)).rows[0];

before(async () => {
  s = await seedScenario({ enableScheduling: true });
  const contact = async (name: string) =>
    (await one<{ id: string }>(`INSERT INTO contacts (tenant_id, client_id, channel, channel_user_id, name) VALUES ($1,$2,'test',$3,$4) RETURNING id`, [s.tenantId, s.clientId, `wa:${randomUUID().slice(0, 10)}`, name])).id;
  const appt = async (o: { start: Date; staff: string; service: string; status: string; contact?: string | null }) =>
    (await one<{ id: string }>(
      `INSERT INTO appointments (tenant_id, client_id, site_id, staff_id, service_id, contact_id, start_at, service_end_at, blocked_from, blocked_until,
                                 service_name_snapshot, duration_min_snapshot, price_snapshot, buffer_before_min_snapshot, buffer_after_min_snapshot, status, origin, created_by_type, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$7::timestamptz + interval '30 minutes',$7,$7::timestamptz + interval '30 minutes','snap',30,50000,0,0,$8,'internal','agent',$7)
       RETURNING id`,
      [s.tenantId, s.clientId, s.siteId, o.staff, o.service, o.contact ?? null, o.start, o.status],
    )).id;
  const pay = async (apptId: string, lines: Array<{ kind: 'service' | 'product'; total: number; seller: string }>, voided = false) => {
    const total = lines.reduce((n, l) => n + l.total, 0);
    const p = (await one<{ id: string }>(
      `INSERT INTO payments (tenant_id, client_id, appointment_id, method_key, total, recorded_by, status, voided_at, voided_by, void_reason)
       VALUES ($1,$2,$3,'efectivo',$4,'seed',$5,$6,$7,$8) RETURNING id`,
      [s.tenantId, s.clientId, apptId, total, voided ? 'voided' : 'recorded', voided ? new Date() : null, voided ? 'seed' : null, voided ? 'error' : null],
    )).id;
    for (const l of lines) {
      await query(
        `INSERT INTO payment_lines (tenant_id, client_id, payment_id, kind, service_id, staff_id, description, quantity, unit_list_price, unit_charged, line_total)
         VALUES ($1,$2,$3,$4,$5,$6,'x',1,$7,$7,$7)`,
        [s.tenantId, s.clientId, p, l.kind, l.kind === 'service' ? s.serviceHaircut : null, l.seller, l.total],
      );
    }
  };
  const occ = (staff: string, day: string, available: number, booked: number) =>
    query(`INSERT INTO staff_day_occupancy (tenant_id, client_id, site_id, staff_id, day, available_min, booked_min) VALUES ($1,$2,$3,$4,$5,$6,$7)`, [s.tenantId, s.clientId, s.siteId, staff, day, available, booked]);

  const A = s.staffA;
  const B = s.staffB;
  const cTest = await contact(' Test');
  // Ana (A), November.
  await pay(await appt({ start: bog(2024, 11, 5), staff: A, service: s.serviceHaircut, status: 'completed' }), [{ kind: 'service', total: 50000, seller: A }, { kind: 'product', total: 10000, seller: A }]);
  // Charged by Beto (the line's seller), but the appointment is Ana's → Ana's cobrado.
  await pay(await appt({ start: bog(2024, 11, 6), staff: A, service: s.serviceBeard, status: 'completed' }), [{ kind: 'service', total: 30000, seller: B }]);
  await appt({ start: bog(2024, 11, 7), staff: A, service: s.serviceHaircut, status: 'completed' }); // attended, never charged
  await pay(await appt({ start: bog(2024, 11, 8), staff: A, service: s.serviceHaircut, status: 'completed' }), [{ kind: 'service', total: 40000, seller: A }], true); // voided
  await appt({ start: bog(2024, 11, 9), staff: A, service: s.serviceHaircut, status: 'no_show' });
  await pay(await appt({ start: bog(2024, 11, 12), staff: A, service: s.serviceHaircut, status: 'completed', contact: cTest }), [{ kind: 'service', total: 99000, seller: A }]); // test
  await appt({ start: bog(2024, 11, 25), staff: A, service: s.serviceHaircut, status: 'confirmed' }); // upcoming
  // Ana, October (the comparison).
  await pay(await appt({ start: bog(2024, 10, 15), staff: A, service: s.serviceHaircut, status: 'completed' }), [{ kind: 'service', total: 20000, seller: A }]);
  // Beto (B), November.
  await pay(await appt({ start: bog(2024, 11, 6, 15), staff: B, service: s.serviceBeard, status: 'completed' }), [{ kind: 'service', total: 45000, seller: B }, { kind: 'product', total: 5000, seller: B }]);
  await appt({ start: bog(2024, 11, 7, 15), staff: B, service: s.serviceHaircut, status: 'cancelled' });
  // Occupancy rollup rows.
  await occ(A, '2024-11-05', 480, 120);
  await occ(A, '2024-11-06', 480, 60);
  await occ(B, '2024-11-06', 300, 30);
  await occ(A, '2024-10-15', 480, 240);
});

const read = (staffId: string, team: boolean) =>
  performanceReads({ tenantId: s.tenantId, clientId: s.clientId, now: NOW, tz: TZ, window: win(NOV.window!), compare: win(NOV.compare!), staffId, team });

test('a professional: cobrado by the appointment, no products, no voided, no test; ticket; occupancy; the comparison', async () => {
  const r = await read(s.staffA, false);
  const t = performanceTotals(r.current, r.occupancy);
  assert.equal(t.cobrado, 80000, '50k + 30k charged by someone else; the 10k product, the voided 40k and the test 99k never count');
  assert.equal(t.atendidas, 4);
  assert.equal(t.paidVisits, 2);
  assert.equal(t.ticket, 40000);
  assert.deepEqual({ citas: t.citas, no: t.noLlegaron, up: t.proximas, unclosed: t.sinCerrar }, { citas: 6, no: 1, up: 1, unclosed: 0 });
  assert.deepEqual({ booked: t.bookedMin, available: t.availableMin, pct: t.ocupacion }, { booked: 180, available: 960, pct: 19 });
  const prev = performanceTotals(r.previous!, r.previousOccupancy);
  assert.deepEqual({ cobrado: prev.cobrado, atendidas: prev.atendidas, ocupacion: prev.ocupacion }, { cobrado: 20000, atendidas: 1, ocupacion: 50 });
  assert.equal(r.team, null, 'the own view never reads the team');
});

test('Σ per service = Σ per day = Σ per week = the professional total; only his rows', async () => {
  const r = await read(s.staffA, false);
  const total = performanceTotals(r.current, r.occupancy);
  const services = performanceServiceRows(r.services);
  assert.deepEqual(services.map((x) => [x.serviceId, x.atendidas, x.cobrado]), [[s.serviceHaircut, 3, 50000], [s.serviceBeard, 1, 30000]], 'Beto’s 45k beard is not Ana’s');
  const days = performanceDayBuckets(r.days, NOV.window!.fromDay, NOV.window!.toDay);
  const weeks = performanceWeekBuckets(days);
  assert.equal(days.length, 30);
  assert.deepEqual(weeks.map((w) => `${w.fromDay}…${w.toDay}`), ['2024-11-01…2024-11-03', '2024-11-04…2024-11-10', '2024-11-11…2024-11-17', '2024-11-18…2024-11-24', '2024-11-25…2024-11-30']);
  for (const list of [services, days, weeks]) {
    assert.equal(list.reduce((n, x) => n + x.cobrado, 0), total.cobrado);
    assert.equal(list.reduce((n, x) => n + x.atendidas, 0), total.atendidas);
  }
  assert.deepEqual(days.filter((d) => d.atendidas).map((d) => [d.fromDay, d.cobrado]), [['2024-11-05', 50000], ['2024-11-06', 30000], ['2024-11-07', 0], ['2024-11-08', 0]]);
});

test('the owner’s comparison: Σ per professional = the business total = an independent SQL count; team occupancy = Σ ÷ Σ', async () => {
  const r = await read(s.staffA, true);
  assert.ok(r.team);
  const team = performanceTeam([{ id: s.staffA, name: 'Ana' }, { id: s.staffB, name: 'Beto' }], r.team.outcomes, r.team.occupancy);
  assert.deepEqual(team.rows.map((x) => [x.name, x.totals.cobrado, x.totals.atendidas, x.totals.ocupacion]), [['Ana', 80000, 4, 19], ['Beto', 45000, 1, 10]]);
  assert.deepEqual({ cobrado: team.total.cobrado, atendidas: team.total.atendidas, ocupacion: team.total.ocupacion }, { cobrado: 125000, atendidas: 5, ocupacion: 17 });
  // Independent count: raw SQL, no metrics module.
  const ind = await one<{ cobrado: string; atendidas: number }>(
    `SELECT (SELECT COALESCE(SUM(l.line_total),0) FROM payment_lines l JOIN payments p ON p.id = l.payment_id JOIN appointments a ON a.id = p.appointment_id
              LEFT JOIN contacts c ON c.id = a.contact_id
             WHERE a.client_id = $1 AND p.status = 'recorded' AND l.kind = 'service' AND a.start_at >= $2 AND a.start_at < $3
               AND (c.name IS NULL OR upper(trim(c.name)) <> 'TEST'))::text AS cobrado,
            (SELECT count(*)::int FROM appointments a LEFT JOIN contacts c ON c.id = a.contact_id
             WHERE a.client_id = $1 AND a.status = 'completed' AND a.start_at >= $2 AND a.start_at < $3
               AND (c.name IS NULL OR upper(trim(c.name)) <> 'TEST')) AS atendidas`,
    [s.clientId, NOV.window!.fromIso, NOV.window!.toIso],
  );
  assert.equal(Number(ind.cobrado), team.total.cobrado);
  assert.equal(ind.atendidas, team.total.atendidas);
});

test('«Hoy» is today vs yesterday, in progress', () => {
  const p = resolveMetricsPeriod({ period: 'today' }, NOW, TZ);
  assert.equal(p.kind, 'day');
  assert.equal(p.window!.fromDay, '2024-11-20');
  assert.equal(p.compare!.fromDay, '2024-11-19');
  assert.equal(p.inProgress, true);
});
