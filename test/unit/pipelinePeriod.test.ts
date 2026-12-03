import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import {
  PERIOD_SETTLING_DAYS,
  periodMonthOptions,
  periodPresetOptions,
  resolvePeriod,
} from '../../web/lib/pipelinePeriod.js';

// The Pipeline/Campañas adapter over THE shared resolver (src/metrics/period.ts, tested in
// metricsPeriod.test.ts). This file checks only what the adapter adds: the instants, the strip
// title, the settling badge, and the Pipeline-only «Todo».
// A fixed clock: 2026-11-09 12:00 UTC → 07:00 in Bogotá (still 9 Nov local).
const NOW = new Date('2026-11-09T12:00:00Z');
const TZ = 'America/Bogota'; // fixed UTC-5, no DST
// Local Bogotá midnight of a calendar day, as the UTC instant the window uses (00:00 local = 05:00Z).
const bog = (y: number, m1: number, d: number) => new Date(Date.UTC(y, m1 - 1, d, 5, 0, 0)).toISOString();
const ALL = { allowAll: true };

test('data-2 / D2: the default is the current calendar month, compared with the previous one', () => {
  const p = resolvePeriod({}, NOW, TZ, ALL);
  assert.equal(p.key, 'this_month');
  assert.equal(p.fromIso, bog(2026, 11, 1));
  assert.equal(p.toIso, bog(2026, 12, 1), 'the whole month, not "until now"');
  assert.equal(p.controlLabel, 'Nov 2026');
  assert.equal(p.cohortTitle, 'Ventas que entraron en noviembre');
  assert.equal(p.compareLine, 'Nov 2026 (en curso) vs Oct 2026');
  assert.equal(p.badge, 'en_curso');
  // Unknown / invalid input falls back to the default month (and says so).
  const bad = resolvePeriod({ period: 'nonsense' }, NOW, TZ, ALL);
  assert.equal(bad.key, 'this_month');
  assert.equal(bad.fellBack, true);
  assert.equal(resolvePeriod({ period: 'custom', from: '2026-11-10', to: '2026-11-01' }, NOW, TZ, ALL).key, 'this_month', 'from > to → default');
});

test('«Todo» exists only where the screen allows it (the Pipeline board)', () => {
  const all = resolvePeriod({ period: 'all' }, NOW, TZ, ALL);
  assert.equal(all.key, 'all');
  assert.equal(all.fromIso, undefined);
  assert.equal(all.toIso, undefined);
  assert.equal(all.cohortTitle, 'Todas las ventas');
  assert.equal(all.badge, 'en_curso');
  assert.equal(resolvePeriod({ period: 'all' }, NOW, TZ).key, 'this_month', 'without allowAll, «Todo» is not a period');
});

test('last month / a calendar month / «Últimos N días»: windows, titles, badges', () => {
  const lm = resolvePeriod({ period: 'last_month' }, NOW, TZ, ALL);
  assert.equal(lm.fromIso, bog(2026, 10, 1));
  assert.equal(lm.toIso, bog(2026, 11, 1));
  assert.equal(lm.cohortTitle, 'Ventas que entraron en octubre');
  assert.equal(lm.compareLine, 'Oct 2026 vs Sep 2026');
  // On 9 Nov, 1 Nov is still within the settling days → a past window with a recent tail.
  assert.equal(lm.badge, 'incluye_recientes');
  assert.equal(resolvePeriod({ period: '2026-10' }, new Date('2026-11-25T12:00:00Z'), TZ).badge, null, 'fully settled later');

  const sep2025 = resolvePeriod({ period: '2025-09' }, NOW, TZ);
  assert.equal(sep2025.controlLabel, 'Sep 2025');
  assert.equal(sep2025.cohortTitle, 'Ventas que entraron en septiembre de 2025');
  assert.equal(sep2025.badge, null);

  // «Últimos 7 días» = 7 FULL local days ending today (3–9 Nov), not now − 7×24 h.
  const r7 = resolvePeriod({ period: 'last_7' }, NOW, TZ);
  assert.equal(r7.fromIso, bog(2026, 11, 3));
  assert.equal(r7.toIso, bog(2026, 11, 10));
  assert.equal(r7.controlLabel, 'Últimos 7 días');
  assert.equal(r7.compareLine, 'Últimos 7 días vs 7 días anteriores');
  assert.equal(r7.badge, 'en_curso');
});

test('B-01: period boundaries are the BUSINESS day, not UTC — a lead opened 31 Oct 21:00 Bogotá is in October', () => {
  const opened = new Date('2026-11-01T02:00:00Z').getTime(); // 31 Oct 21:00 Bogotá
  const oct = resolvePeriod({ period: '2026-10' }, NOW, TZ);
  assert.ok(Date.parse(oct.fromIso!) <= opened && opened < Date.parse(oct.toIso!), 'the 31-Oct-evening lead lands inside October');
  const nov = resolvePeriod({ period: '2026-11' }, NOW, TZ);
  assert.ok(!(Date.parse(nov.fromIso!) <= opened && opened < Date.parse(nov.toIso!)), 'and NOT inside November');
  const sepLead = new Date('2026-10-01T02:00:00Z').getTime(); // 30 Sep 21:00 Bogotá
  assert.ok(!(Date.parse(oct.fromIso!) <= sepLead && sepLead < Date.parse(oct.toIso!)), 'a 30-Sep-evening lead is NOT in October');
});

test('custom range — inclusive end day, strip title, compared with the same number of days before', () => {
  const same = resolvePeriod({ period: 'custom', from: '2026-11-01', to: '2026-11-09' }, NOW, TZ);
  assert.equal(same.fromIso, bog(2026, 11, 1));
  assert.equal(same.toIso, bog(2026, 11, 10), 'inclusive end day (9th → < 10th)');
  assert.equal(same.controlLabel, '1–9 nov');
  assert.equal(same.customFrom, '2026-11-01');
  assert.equal(same.customTo, '2026-11-09');
  assert.equal(same.compare?.fromDay, '2026-10-23', '9 days before');
  const cross = resolvePeriod({ period: 'custom', from: '2026-10-15', to: '2026-11-10' }, NOW, TZ);
  assert.equal(cross.toIso, bog(2026, 11, 11));
  assert.equal(cross.controlLabel, '15 oct – 10 nov');
});

test('presets + month options: the same menu on every screen, «Todo» last and only on request', () => {
  assert.deepEqual(periodPresetOptions().map((p) => p.key), ['this_month', 'last_month', 'this_week', 'last_7', 'last_30', 'last_90']);
  assert.deepEqual(periodPresetOptions({ allowAll: true }).map((p) => p.key).at(-1), 'all');
  const months = periodMonthOptions(new Date(Date.UTC(2026, 7, 15, 12)), NOW, TZ);
  assert.deepEqual(months.map((m) => m.label), ['Nov 2026', 'Oct 2026', 'Sep 2026', 'Ago 2026']);
  assert.deepEqual(periodMonthOptions(null, NOW, TZ).map((m) => m.key), ['2026-11', '2026-10'], 'no data → current + previous month');
  assert.equal(PERIOD_SETTLING_DAYS, 14);
});
