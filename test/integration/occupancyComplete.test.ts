import { strict as assert } from 'node:assert';
import { after, test } from 'node:test';
import { query } from '../../src/db/client.js';
import { cleanupTenant, closeDb, seedScenario } from './fixtures.js';
import { zonedPartsToUtc } from '../../src/scheduling/timezone.js';
import { recomputeStaffDays } from '../../src/occupancy/compute.js';
import { localMidnightUtc, addDays } from '../../src/metrics/period.js';
import { occupancyDays, occupancyTotalsByStaff, sumOccupancyByStaff } from '../../src/db/repositories/scheduling/occupancyReads.js';
import { performanceReads } from '../../src/db/repositories/performance.js';

/**
 * fase-5 A — occupancy is COMPLETE and has ONE definition (docs/data/metrics.md, `ocupacion`):
 *   - a day the rollup lacks (a closed day, or a day never computed) is computed from the source, so a
 *     normal period has no «Sin dato»; a closed day is 0 minutes of schedule;
 *   - the computed day equals what the rollup stores for it once recomputed;
 *   - Σ days = the period, site = Σ professionals' minutes, and Rendimiento reads the same numbers;
 *   - days before a professional's profile existed are not invented.
 * June 2024 (a past month): the fixture's site is open Mon–Sat 09:00–18:00 (540 min), closed Sunday.
 */
const TZ = 'America/Bogota';
const FROM = '2024-06-01';
const TO = '2024-06-30';
const SUNDAYS = ['2024-06-02', '2024-06-09', '2024-06-16', '2024-06-23', '2024-06-30'];
const tenants: string[] = [];
after(async () => {
  for (const t of tenants) await cleanupTenant(t);
  await closeDb();
});

const at = (day: string, h: number, min = 0): Date => {
  const [y, m, d] = day.split('-').map(Number);
  return zonedPartsToUtc(y, m, d, h, min, TZ);
};
async function appt(s: Awaited<ReturnType<typeof seedScenario>>, staffId: string, start: Date, minutes: number, status: string): Promise<void> {
  const end = new Date(start.getTime() + minutes * 60000);
  await query(
    `INSERT INTO appointments (tenant_id, client_id, site_id, staff_id, service_id, start_at, service_end_at, blocked_from, blocked_until,
        service_name_snapshot, duration_min_snapshot, price_snapshot, buffer_before_min_snapshot, buffer_after_min_snapshot, status, origin, created_by_type)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$6,$7,'Haircut',$8,'50000',0,0,$9,'internal','system')`,
    [s.tenantId, s.clientId, s.siteId, staffId, s.serviceHaircut, start, end, minutes, status],
  );
}
function days(from: string, to: string): string[] {
  const out: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
  return out;
}

async function scenario() {
  const s = await seedScenario({ enableScheduling: true });
  tenants.push(s.tenantId);
  // Both profiles existed long before June 2024.
  await query(`UPDATE staff SET created_at = $2 WHERE tenant_id = $1`, [s.tenantId, '2024-01-01T12:00:00Z']);
  await appt(s, s.staffA, at('2024-06-04', 10), 60, 'completed');
  await appt(s, s.staffA, at('2024-06-05', 9), 120, 'scheduled'); // sin cerrar: the time was reserved
  await appt(s, s.staffA, at('2024-06-07', 17, 30), 60, 'completed'); // 30 min after closing
  await appt(s, s.staffB, at('2024-06-04', 11), 90, 'no_show');
  await appt(s, s.staffB, at('2024-06-06', 11), 60, 'cancelled'); // never counts
  return s;
}

test('a period with no rollup at all is complete: closed days are 0 minutes, open days are computed', async () => {
  const s = await scenario();
  const res = await occupancyDays(s.tenantId, s.clientId, FROM, TO, { siteId: s.siteId });
  assert.equal(res.unavailable.length, 0);
  assert.equal(res.rows.length, 60, 'every professional × every day of June');
  assert.ok(res.rows.every((r) => r.source === 'computed'));
  for (const sunday of SUNDAYS) {
    for (const r of res.rows.filter((x) => x.day === sunday)) assert.deepEqual([r.available_min, r.booked_min], [0, 0], `${sunday} is closed`);
  }
  const totals = new Map(sumOccupancyByStaff(res.rows).map((t) => [t.staff_id, t]));
  assert.equal(totals.get(s.staffA)!.available_min, 25 * 540);
  assert.equal(totals.get(s.staffA)!.booked_min, 60 + 120 + 30, 'only the minutes inside the schedule');
  assert.equal(totals.get(s.staffA)!.outside_hours_min, 30);
  assert.equal(totals.get(s.staffB)!.booked_min, 90, 'no-show counts, cancelled does not');
});

test('a computed day equals the stored day; a partial rollup is completed without double counting', async () => {
  const s = await scenario();
  const before = await occupancyTotalsByStaff(s.tenantId, s.clientId, FROM, TO, s.siteId);
  // Store only a few days (the rollup's holes are the rest), then everything.
  await recomputeStaffDays(s.tenantId, s.clientId, s.siteId, s.staffA, ['2024-06-04', '2024-06-05']);
  const partial = await occupancyDays(s.tenantId, s.clientId, FROM, TO, { siteId: s.siteId });
  assert.equal(partial.rows.length, 60, 'no day twice');
  assert.equal(partial.rows.filter((r) => r.source === 'stored').length, 2);
  assert.ok(partial.storedAt, 'the stored rows carry their calculation time');
  assert.deepEqual(sumOccupancyByStaff(partial.rows).sort((a, b) => a.staff_id.localeCompare(b.staff_id)), before.sort((a, b) => a.staff_id.localeCompare(b.staff_id)));

  for (const staff of [s.staffA, s.staffB]) await recomputeStaffDays(s.tenantId, s.clientId, s.siteId, staff, days(FROM, TO));
  const full = await occupancyDays(s.tenantId, s.clientId, FROM, TO, { siteId: s.siteId });
  // The rollup stores no row for an empty day: the closed Sundays are still computed (0 minutes).
  assert.equal(full.rows.filter((r) => r.source === 'computed').length, SUNDAYS.length * 2);
  const after = await occupancyTotalsByStaff(s.tenantId, s.clientId, FROM, TO, s.siteId);
  assert.deepEqual(after.sort((a, b) => a.staff_id.localeCompare(b.staff_id)), before.sort((a, b) => a.staff_id.localeCompare(b.staff_id)), 'stored = computed');
});

test('invariants: Σ days = the period, site = Σ professionals, Rendimiento = Ocupación', async () => {
  const s = await scenario();
  await recomputeStaffDays(s.tenantId, s.clientId, s.siteId, s.staffA, days('2024-06-01', '2024-06-10'));
  const { rows } = await occupancyDays(s.tenantId, s.clientId, FROM, TO, { siteId: s.siteId });
  const totals = sumOccupancyByStaff(rows);

  // The calendar's days add up to the period, per professional and for the site.
  for (const t of totals) {
    const mine = rows.filter((r) => r.staff_id === t.staff_id);
    assert.equal(mine.reduce((n, r) => n + r.booked_min, 0), t.booked_min);
    assert.equal(mine.reduce((n, r) => n + r.available_min, 0), t.available_min);
  }
  const byDay = new Map<string, { a: number; b: number }>();
  for (const r of rows) {
    const d = byDay.get(r.day) ?? { a: 0, b: 0 };
    d.a += r.available_min;
    d.b += r.booked_min;
    byDay.set(r.day, d);
  }
  const site = { a: totals.reduce((n, t) => n + t.available_min, 0), b: totals.reduce((n, t) => n + t.booked_min, 0) };
  assert.equal([...byDay.values()].reduce((n, d) => n + d.b, 0), site.b);
  assert.equal([...byDay.values()].reduce((n, d) => n + d.a, 0), site.a);
  assert.equal(byDay.size, 30);

  // «Mi rendimiento» reads the very same minutes, per professional and for the team.
  const w = { fromDay: FROM, toDay: TO, fromIso: localMidnightUtc(FROM, TZ).toISOString(), toIso: localMidnightUtc(addDays(TO, 1), TZ).toISOString() };
  const perf = await performanceReads({ tenantId: s.tenantId, clientId: s.clientId, now: new Date(), tz: TZ, window: w, compare: null, staffId: s.staffA, team: true });
  const mine = totals.find((t) => t.staff_id === s.staffA)!;
  assert.equal(perf.occupancy?.booked_min, mine.booked_min);
  assert.equal(perf.occupancy?.available_min, mine.available_min);
  const team = perf.team!.occupancy;
  assert.equal(team.reduce((n, t) => n + t.booked_min, 0), site.b);
  assert.equal(team.reduce((n, t) => n + t.available_min, 0), site.a);
});

test('days before a professional existed are not invented', async () => {
  const s = await scenario();
  await query(`UPDATE staff SET created_at = $2 WHERE id = $1`, [s.staffB, '2024-06-15T17:00:00Z']);
  const { rows } = await occupancyDays(s.tenantId, s.clientId, FROM, TO, { siteId: s.siteId });
  const b = rows.filter((r) => r.staff_id === s.staffB);
  assert.equal(b[0].day, '2024-06-15');
  assert.equal(b.length, 16);
  assert.equal(b.reduce((n, r) => n + r.available_min, 0), 13 * 540, '16 days minus three Sundays');
  // A professional who no longer takes bookings keeps only what was stored for them.
  await query(`UPDATE staff SET takes_bookings = false WHERE id = $1`, [s.staffA]);
  const after = await occupancyDays(s.tenantId, s.clientId, FROM, TO, { siteId: s.siteId });
  assert.equal(after.rows.filter((r) => r.staff_id === s.staffA).length, 0);
});
