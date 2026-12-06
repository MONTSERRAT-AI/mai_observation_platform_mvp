import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { resolve as resolvePath } from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, mock, test } from 'node:test';
import { query } from '../../src/db/client.js';
import { cleanupTenant, closeDb, seedMember, seedScenario } from './fixtures.js';
import { zonedPartsToUtc } from '../../src/scheduling/timezone.js';
import { recomputeStaffDays } from '../../src/occupancy/compute.js';
import { occupancyTotalsByStaff } from '../../src/db/repositories/scheduling/occupancyReads.js';

/**
 * fase-5 B — the Ocupación loader against a real database (docs/ux/occupancy.md), with the real
 * scope (stubbed session + Next boundaries):
 *   - every figure on the screen = PR A's read (`occupancyTotalsByStaff` / `occupancyDays`): the site
 *     card, each professional's card, the calendar's day rows, «Avanzada»'s heatmap (Σ cells = Σ
 *     totals) and the free hours from now;
 *   - who sees what: owner (everything + money), setter (everyone, no money), a professional login
 *     (only itself, whatever the URL asks), another business (404);
 *   - the day detail: the same scope, the same minutes as the calendar, the booked span on its hour.
 * June 2024, site open Mon–Sat 09:00–18:00; «now» = Wed 10 Jul 2024, 10:00 local.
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
const asUser = (id: string) => {
  CURRENT = { id, email: `${id.slice(0, 8)}@test.local` };
};
const { loadOccupancyScreen, loadOccupancyDay } = await import('../../web/lib/occupancyScreen.js');

const TZ = 'America/Bogota';
const NOW = new Date('2024-07-10T15:00:00Z');
const tenants: string[] = [];
after(async () => {
  for (const t of tenants) await cleanupTenant(t);
  await closeDb();
});
const at = (day: string, h: number): Date => {
  const [y, m, d] = day.split('-').map(Number);
  return zonedPartsToUtc(y, m, d, h, 0, TZ);
};
async function appt(s: Awaited<ReturnType<typeof seedScenario>>, staffId: string, start: Date, minutes: number, status: string) {
  const end = new Date(start.getTime() + minutes * 60000);
  await query(
    `INSERT INTO appointments (tenant_id, client_id, site_id, staff_id, service_id, start_at, service_end_at, blocked_from, blocked_until,
        service_name_snapshot, duration_min_snapshot, price_snapshot, buffer_before_min_snapshot, buffer_after_min_snapshot, status, origin, created_by_type)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$6,$7,'Haircut',$8,'50000',0,0,$9,'internal','system')`,
    [s.tenantId, s.clientId, s.siteId, staffId, s.serviceHaircut, start, end, minutes, status],
  );
}
async function staffLogin(tenantId: string, clientId: string, siteId: string, staffId: string): Promise<string> {
  const userId = randomUUID();
  await query(`INSERT INTO "user" (id, name, email, "emailVerified") VALUES ($1,$2,$3,true)`, [userId, `S ${userId.slice(0, 6)}`, `${userId.slice(0, 8)}@test.local`]);
  await query(
    `INSERT INTO tenant_members (tenant_id, user_id, role, member_client_id, client_role, scheduling_site_id, scheduling_staff_id) VALUES ($1,$2,'member',$3,'staff',$4,$5)`,
    [tenantId, userId, clientId, siteId, staffId],
  );
  return userId;
}

async function scenario() {
  const s = await seedScenario({ enableScheduling: true });
  tenants.push(s.tenantId);
  await query(`UPDATE staff SET created_at = $2 WHERE tenant_id = $1`, [s.tenantId, '2024-01-01T12:00:00Z']);
  await appt(s, s.staffA, at('2024-06-04', 10), 120, 'completed');
  await appt(s, s.staffA, at('2024-06-05', 9), 60, 'no_show');
  await appt(s, s.staffB, at('2024-06-04', 11), 90, 'completed');
  await appt(s, s.staffB, at('2024-05-07', 11), 180, 'completed'); // the comparison month
  await appt(s, s.staffA, at('2024-07-11', 10), 60, 'confirmed'); // inside the next 7 days
  await appt(s, s.staffA, at('2024-07-10', 8), 60, 'confirmed'); // before opening: not free time anyway
  // A partial rollup (as in production): the read completes the rest from the source.
  await recomputeStaffDays(s.tenantId, s.clientId, s.siteId, s.staffA, ['2024-06-04', '2024-06-05']);
  return s;
}

test('owner: every figure = PR A’s read; «Avanzada» heatmap Σ = totals; free hours from now', async () => {
  const s = await scenario();
  asUser(await seedMember(s.tenantId, { role: 'owner' }));
  const res = await loadOccupancyScreen(s.clientId, { period: 'last_month' }, NOW);
  assert.ok(res.ok);
  if (!res.ok) return;
  const v = res.view;
  assert.equal(v.state, 'normal');
  assert.equal(v.period.window!.fromDay, '2024-06-01');
  const truth = await occupancyTotalsByStaff(s.tenantId, s.clientId, '2024-06-01', '2024-06-30', s.siteId);
  const site = truth.reduce((n, t) => ({ a: n.a + t.available_min, b: n.b + t.booked_min }), { a: 0, b: 0 });
  assert.deepEqual([site.a, site.b], [2 * 25 * 540, 120 + 60 + 90]);
  assert.equal(v.cards[0].id, '__site__');
  assert.deepEqual([v.cards[0].availableMin, v.cards[0].bookedMin, v.cards[0].pct], [site.a, site.b, Math.round((site.b / site.a) * 100)]);
  for (const t of truth) {
    const c = v.cards.find((x) => x.id === t.staff_id)!;
    assert.deepEqual([c.availableMin, c.bookedMin], [t.available_min, t.booked_min]);
  }
  assert.equal(v.cards.find((c) => c.id === s.staffB)!.prevPct, Math.round((180 / (27 * 540)) * 100), "May 2024 (27 open days) for the comparison");
  assert.equal(v.days.length, 2 * 30, 'the calendar has every professional × every day');
  assert.deepEqual(
    [v.days.reduce((n, r) => n + r.availableMin, 0), v.days.reduce((n, r) => n + r.bookedMin, 0)],
    [site.a, site.b],
    'Σ calendar days = the period',
  );
  assert.equal(v.days.filter((r) => r.day === '2024-06-02').every((r) => r.availableMin === 0), true, 'Sunday is closed (0 minutes)');
  assert.equal(v.advanced, null, '«Avanzada» is read only on its tab');
  assert.ok(v.totals.every((t) => typeof t.collected === 'number'), 'money for the owner');

  const adv = await loadOccupancyScreen(s.clientId, { period: 'last_month', tab: 'avanzada' }, NOW);
  assert.ok(adv.ok);
  if (!adv.ok) return;
  const grid = adv.view.advanced!.heatmap!.grid.flat();
  assert.equal(grid.reduce((n, c) => n + c.availableMin, 0), site.a, 'heatmap Σ schedule = the period');
  assert.equal(grid.reduce((n, c) => n + c.bookedMin, 0), site.b, 'heatmap Σ booked = the period');
  // Wed 10 Jul from 10:00 → Tue 16 Jul: 480 today + Thu, Fri, Sat, Mon, Tue × 540 (Sunday closed).
  const free = new Map(adv.view.advanced!.free.map((f) => [f.staffId, f.freeMin]));
  assert.equal(free.get(s.staffB), 480 + 5 * 540);
  assert.equal(free.get(s.staffA), 480 + 5 * 540 - 60, 'minus the 60-minute appointment on Thursday');

  const filtered = await loadOccupancyScreen(s.clientId, { period: 'last_month', tab: 'avanzada', pro: s.staffB }, NOW);
  assert.ok(filtered.ok);
  if (!filtered.ok) return;
  assert.equal(filtered.view.pro, s.staffB);
  assert.deepEqual(filtered.view.advanced!.free.map((f) => f.staffId), [s.staffB], 'the filter applies to «Avanzada»');
  assert.equal(filtered.view.advanced!.heatmap!.grid.flat().reduce((n, c) => n + c.bookedMin, 0), 90);
});

test('setter sees everyone without money; a professional login sees only itself; another business is a 404', async () => {
  const s = await scenario();
  asUser(await seedMember(s.tenantId, { role: 'member', clientId: s.clientId, clientRole: 'setter' }));
  const setter = await loadOccupancyScreen(s.clientId, { period: 'last_month' }, NOW);
  assert.ok(setter.ok);
  if (!setter.ok) return;
  assert.equal(setter.view.cards.length, 3);
  assert.equal(JSON.stringify(setter.view).includes('collected'), false, 'no money without analytics.view');

  asUser(await staffLogin(s.tenantId, s.clientId, s.siteId, s.staffA));
  const own = await loadOccupancyScreen(s.clientId, { period: 'last_month', pro: s.staffB, tab: 'avanzada' }, NOW);
  assert.ok(own.ok);
  if (!own.ok) return;
  assert.equal(own.view.isStaff, true);
  assert.equal(own.view.pro, s.staffA, 'the URL cannot pick someone else');
  assert.deepEqual(own.view.cards.map((c) => c.id), [s.staffA], 'no site card, nobody else');
  assert.deepEqual([...new Set(own.view.days.map((r) => r.staffId))], [s.staffA]);
  assert.deepEqual(own.view.professionals.map((p) => p.id), [s.staffA]);
  assert.equal(JSON.stringify(own.view).includes(s.staffB), false, 'the other professional is never sent');
  const ownDay = await loadOccupancyDay(s.clientId, { day: '2024-06-04', pro: s.staffB });
  assert.deepEqual(ownDay!.staff.map((x) => x.staffId), [s.staffA], 'the day detail too');

  asUser(await seedMember(s.tenantId, { role: 'member', clientId: s.clientId, clientRole: 'setter' }));
  assert.equal((await loadOccupancyScreen(s.otherClientId, {}, NOW)).ok, false);
  assert.equal(await loadOccupancyDay(s.otherClientId, { day: '2024-06-04' }), null);
});

test('the day detail: the calendar’s minutes and the booked span at its hour', async () => {
  const s = await scenario();
  asUser(await seedMember(s.tenantId, { role: 'owner' }));
  const detail = await loadOccupancyDay(s.clientId, { day: '2024-06-04' });
  assert.ok(detail);
  const a = detail!.staff.find((x) => x.staffId === s.staffA)!;
  assert.deepEqual([a.availableMin, a.bookedMin], [540, 120]);
  assert.deepEqual(a.timeline!.shift, [{ from: 540, to: 1080 }]);
  assert.deepEqual(a.timeline!.booked, [{ from: 600, to: 720 }], '10:00–12:00');
  const b = detail!.staff.find((x) => x.staffId === s.staffB)!;
  assert.deepEqual(b.timeline!.booked, [{ from: 660, to: 750 }]);
  assert.equal(await loadOccupancyDay(s.clientId, { day: 'nope' }), null);
});
