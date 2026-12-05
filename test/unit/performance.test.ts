import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { performanceAccess, performanceStaffId } from '../../web/lib/performanceAccess.js';
import { stepPeriodByWindow } from '../../web/lib/filterBar.js';
import { resolvePeriod } from '../../web/lib/pipelinePeriod.js';
import { periodMonthOptions, professionalPeriodMenuOptions } from '../../src/metrics/period.js';
import { performanceGranularities, performanceTeam, performanceTotals, sumTotals } from '../../src/metrics/performance.js';
import type { OutcomeRow } from '../../src/db/repositories/metrics.js';

/**
 * fase-4 — the professional's dashboard: who sees whose numbers (the server rule), the period menu
 * and arrows, and the pure sums. docs/data/metrics.md §2.5, docs/ux/filters.md.
 */

const TZ = 'America/Bogota';
const NOW = new Date('2024-12-04T17:00:00Z'); // Wed 4 dic 2024, 12:00 Bogotá
const TODAY = '2024-12-04';
const months = periodMonthOptions(new Date('2024-06-10T15:00:00Z'), NOW, TZ);

test('a professional login only ever reads its own profile, whatever it asks for', () => {
  const own = performanceAccess({ boundStaffId: 'ana', canOwn: true, canTeam: false });
  assert.deepEqual(own, { ok: true, mode: 'own', staffId: 'ana' });
  if (!own.ok) return;
  assert.equal(performanceStaffId(own, 'beto', ['ana', 'beto']), 'ana', '?pro=<another> is ignored');
  assert.equal(performanceStaffId(own, null, []), 'ana');
  // Even holding analytics.view (an agency override of the role), a bound login stays own-only.
  assert.deepEqual(performanceAccess({ boundStaffId: 'ana', canOwn: true, canTeam: true }), { ok: true, mode: 'own', staffId: 'ana' });
  // Without performance.own a professional has no screen at all.
  assert.deepEqual(performanceAccess({ boundStaffId: 'ana', canOwn: false, canTeam: true }), { ok: false });
});

test('Dueño / agency (analytics.view) pick any professional; Recepción and others get nothing', () => {
  const team = performanceAccess({ boundStaffId: null, canOwn: true, canTeam: true });
  assert.deepEqual(team, { ok: true, mode: 'team' });
  if (!team.ok) return;
  assert.equal(performanceStaffId(team, 'beto', ['ana', 'beto']), 'beto');
  assert.equal(performanceStaffId(team, 'someone-else', ['ana', 'beto']), 'ana', 'an id of another business falls back to the first');
  assert.equal(performanceStaffId(team, undefined, []), null);
  assert.deepEqual(performanceAccess({ boundStaffId: null, canOwn: false, canTeam: false }), { ok: false }, 'Recepción');
  assert.deepEqual(performanceAccess({ boundStaffId: null, canOwn: true, canTeam: false }), { ok: false }, 'performance.own alone is for a bound login only');
});

test('the loader applies THE rule and reads the team only in team mode (source contract)', () => {
  const src = readFileSync(new URL('../../web/lib/performanceData.ts', import.meta.url), 'utf8');
  assert.match(src, /^import "server-only";/);
  assert.match(src, /performanceAccess\(\{\s*boundStaffId: scope\.schedulingStaffId,/);
  assert.match(src, /canOwn: can\(scope, "performance\.own", client\.id\)/);
  assert.match(src, /canTeam: can\(scope, "analytics\.view", client\.id\)/);
  assert.match(src, /team: access\.mode === "team"/);
  assert.match(src, /performanceStaffId\(access, params\.pro,/);
  assert.doesNotMatch(src.replace(/\/\*[\s\S]*?\*\//g, ''), /commission/i, 'no commissions on this screen');
  const reads = readFileSync(new URL('../../src/db/repositories/performance.ts', import.meta.url), 'utf8');
  assert.match(reads, /i\.team \? appointmentOutcomes/);
  assert.match(reads, /i\.team \? occupancyTotalsByStaff/);
});

test('the menu: Hoy, Esta semana, Este mes, Mes pasado', () => {
  assert.deepEqual(professionalPeriodMenuOptions().map((o) => o.label), ['Hoy', 'Esta semana', 'Este mes', 'Mes pasado']);
  const today = resolvePeriod({ period: 'today' }, NOW, TZ);
  assert.deepEqual([today.kind, today.label, today.compare!.label, today.inProgress], ['day', 'Hoy', 'Ayer', true]);
});

test('‹ › step by the window: a day a day, a week a week, a month a month; never into the future', () => {
  const today = resolvePeriod({ period: 'today' }, NOW, TZ);
  assert.deepEqual(stepPeriodByWindow(today, months, -1, TODAY), { key: 'custom', from: '2024-12-03', to: '2024-12-03' });
  assert.equal(stepPeriodByWindow(today, months, 1, TODAY), null);
  const yesterday = resolvePeriod({ period: 'custom', from: '2024-12-03', to: '2024-12-03' }, NOW, TZ);
  assert.deepEqual(stepPeriodByWindow(yesterday, months, 1, TODAY), { key: 'today' }, 'back to the canonical key');
  const week = resolvePeriod({ period: 'this_week' }, NOW, TZ); // Mon 2 – Sun 8 dic
  assert.deepEqual(stepPeriodByWindow(week, months, -1, TODAY), { key: 'custom', from: '2024-11-25', to: '2024-12-01' });
  assert.equal(stepPeriodByWindow(week, months, 1, TODAY), null, 'next week starts after today');
  const last = resolvePeriod({ period: 'custom', from: '2024-11-25', to: '2024-12-01' }, NOW, TZ);
  assert.deepEqual(stepPeriodByWindow(last, months, 1, TODAY), { key: 'this_week' });
  const month = resolvePeriod({}, NOW, TZ);
  assert.deepEqual(stepPeriodByWindow(month, months, -1, TODAY), { key: 'last_month' });
  const first = resolvePeriod({ period: 'custom', from: '2024-06-01', to: '2024-06-01' }, NOW, TZ);
  assert.equal(stepPeriodByWindow(first, months, -1, TODAY), null, 'never before the first month with data');
});

test('charts: none for a day, days for a week, days or weeks for a month', () => {
  assert.deepEqual(performanceGranularities(1), []);
  assert.deepEqual(performanceGranularities(7), ['day']);
  assert.deepEqual(performanceGranularities(31), ['day', 'week']);
  assert.deepEqual(performanceGranularities(90), ['week']);
});

const row = (staff: string, collected: number, attended: number, paid: number): OutcomeRow => ({
  staff_id: staff, booked: attended, attended, no_show: 0, unclosed: 0, upcoming: 0, cancelled: 0, with_cancelled: attended, list_price: 0, with_price: 0,
  unclosed_list_price: 0, upcoming_list_price: 0, upcoming_with_price: 0, attended_untracked: 0, attended_untracked_list_price: 0,
  collected_total: collected, collected_services: collected, collected_products: 0, paid_visits: paid, charged_visits: paid,
});

test('the team total is Σ rows; its occupancy and ticket are recomputed from sums, never averaged', () => {
  const team = performanceTeam(
    [{ id: 'a', name: 'Ana' }, { id: 'b', name: 'Beto' }, { id: 'c', name: 'Caro' }],
    [row('a', 100000, 4, 2), row('b', 30000, 1, 1)],
    [{ staff_id: 'a', available_min: 100, booked_min: 90 }, { staff_id: 'b', available_min: 900, booked_min: 10 }],
  );
  assert.deepEqual(team.rows.map((r) => r.name), ['Ana', 'Beto', 'Caro'], 'most money first; a professional with nothing still listed');
  assert.equal(team.total.cobrado, 130000);
  assert.equal(team.total.atendidas, 5);
  assert.equal(team.total.ocupacion, 10, '100 ÷ 1000, not the mean of 90 % and 1 %');
  assert.equal(team.total.ticket, 130000 / 3);
  assert.equal(team.rows[2].totals.ocupacion, null, 'no schedule → no occupancy, never 0 %');
  assert.equal(performanceTotals(undefined, undefined).ticket, null, 'nothing charged → no ticket, never $0');
  assert.deepEqual(sumTotals([]).ocupacion, null);
});
