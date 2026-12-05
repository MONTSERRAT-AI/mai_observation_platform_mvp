import { strict as assert } from 'node:assert';
import { after, test } from 'node:test';
import { query } from '../../src/db/client.js';
import { AGENDA_RANGE_LIMIT, listAgendaRange } from '../../src/db/repositories/scheduling/appointments.js';
import { zonedPartsToUtc } from '../../src/scheduling/timezone.js';
import { monthWindow, summariseMonth } from '../../web/lib/agendaMonth.js';
import { cleanupTenant, closeDb, seedScenario, type Scenario } from './fixtures.js';

/**
 * fase-2 B against PostgreSQL: the MONTH is one read (listAgendaRange over the site-local month)
 * whose per-day counts equal what each Día reads for that day — at the site-local edges too (00:15
 * on the 1st, 23:30 on the last day, and the previous month's 23:30 that is already the 1st in
 * UTC) — cancelled appointments are not counted, and a professional's read holds only its own.
 */
const tenants: string[] = [];
after(async () => {
  for (const t of tenants) await cleanupTenant(t);
  await closeDb();
});

const TZ = 'America/Bogota';
async function book(s: Scenario, staffId: string, local: [number, number, number, number, number], status = 'confirmed', mins = 30): Promise<string> {
  const start = zonedPartsToUtc(...local, TZ);
  const end = new Date(start.getTime() + mins * 60_000);
  const r = await query<{ id: string }>(
    `INSERT INTO appointments (tenant_id, client_id, site_id, staff_id, service_id, start_at, service_end_at, blocked_from, blocked_until,
       service_name_snapshot, duration_min_snapshot, status, origin, created_by_type)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$6,$7,'Corte',$8,$9,'internal','agent') RETURNING id`,
    [s.tenantId, s.clientId, s.siteId, staffId, s.serviceHaircut, start, end, mins, status],
  );
  return r.rows[0].id;
}

const asMonthAppt = (rows: Awaited<ReturnType<typeof listAgendaRange>>) =>
  rows.map((a) => ({ id: a.id, start_at: a.start_at.toISOString(), status: a.status, staff_id: a.staff_id, service_color: 'blue' }));

test('month counts per day = what each Día reads; edges in site time; cancelled not counted', async () => {
  const s = await seedScenario({ enableScheduling: true });
  tenants.push(s.tenantId);
  // A past month (no time-bomb): March 2024, Bogotá (UTC−5).
  await book(s, s.staffA, [2024, 2, 29, 23, 30]); // 2024-03-01T04:30Z — still FEBRUARY on site
  await book(s, s.staffA, [2024, 3, 1, 0, 15]);
  await book(s, s.staffA, [2024, 3, 1, 9, 0]);
  await book(s, s.staffB, [2024, 3, 1, 9, 0]);
  await book(s, s.staffA, [2024, 3, 5, 10, 0], 'cancelled');
  await book(s, s.staffA, [2024, 3, 5, 11, 0], 'completed');
  await book(s, s.staffB, [2024, 3, 12, 15, 0], 'no_show');
  await book(s, s.staffA, [2024, 3, 31, 23, 30]); // 2024-04-01T04:30Z — still MARCH on site
  await book(s, s.staffA, [2024, 4, 1, 0, 30]); // April

  const win = monthWindow('2024-03-01', TZ);
  const month = await listAgendaRange(s.tenantId, { siteId: s.siteId, clientId: s.clientId, from: win.from, to: win.to });
  const days = summariseMonth({ day: '2024-03-01', timeZone: TZ, appointments: asMonthAppt(month) });

  // Each Día's own read (the page's day window: site-local midnight to midnight).
  for (const d of days.filter((x) => x.inMonth)) {
    const [y, m, dd] = d.key.split('-').map(Number);
    const rows = await listAgendaRange(s.tenantId, { siteId: s.siteId, clientId: s.clientId, from: zonedPartsToUtc(y, m, dd, 0, 0, TZ), to: zonedPartsToUtc(y, m, dd + 1, 0, 0, TZ) });
    assert.equal(d.count, rows.filter((r) => r.status !== 'cancelled').length, `${d.key}: the month says what the day shows`);
  }
  const by = new Map(days.map((d) => [d.key, d.count]));
  assert.equal(by.get('2024-03-01'), 3, '00:15 and two at 09:00 — not February\'s 23:30');
  assert.equal(by.get('2024-03-05'), 1, 'the cancelled one is not counted');
  assert.equal(by.get('2024-03-12'), 1, 'a no-show still happened on that day');
  assert.equal(by.get('2024-03-31'), 1, '23:30 on the last day stays in March');
  assert.equal(days.filter((d) => d.inMonth).reduce((n, d) => n + d.count, 0), 6, 'the month total');
});

test('a professional\'s read holds only its own appointments, in the month as in the day', async () => {
  const s = await seedScenario({ enableScheduling: true });
  tenants.push(s.tenantId);
  await book(s, s.staffA, [2024, 3, 4, 9, 0]);
  await book(s, s.staffB, [2024, 3, 4, 9, 0]);
  await book(s, s.staffB, [2024, 3, 6, 14, 0]);
  const win = monthWindow('2024-03-01', TZ);
  const own = await listAgendaRange(s.tenantId, { siteId: s.siteId, clientId: s.clientId, from: win.from, to: win.to, staffId: s.staffA });
  assert.deepEqual([...new Set(own.map((a) => a.staff_id))], [s.staffA], 'nothing of another professional');
  const days = summariseMonth({ day: '2024-03-01', timeZone: TZ, appointments: asMonthAppt(own) });
  assert.equal(days.find((d) => d.key === '2024-03-04')?.count, 1);
  assert.equal(days.find((d) => d.key === '2024-03-06')?.count, 0, 'the other professional\'s day stays empty');
  const team = await listAgendaRange(s.tenantId, { siteId: s.siteId, clientId: s.clientId, from: win.from, to: win.to });
  assert.equal(team.length, 3, 'the team read (owner, Recepción, agency) has everyone');
  assert.ok(AGENDA_RANGE_LIMIT >= 5000, 'a busy month is not cut at the general list\'s 500');
});
