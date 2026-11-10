import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import {
  PERIOD_SETTLING_DAYS,
  periodMonthOptions,
  periodPresetOptions,
  resolvePeriod,
} from '../../web/lib/pipelinePeriod.js';

// A fixed clock: 2026-11-09 (today in the task), 12:00 UTC.
const NOW = new Date('2026-11-09T12:00:00Z');
const isoUtc = (y: number, m0: number, d: number) => new Date(Date.UTC(y, m0, d)).toISOString();

test('JP-9b period: default is "Todo" — no window, every opportunity, strip "en curso"', () => {
  const all = resolvePeriod({}, NOW);
  assert.equal(all.key, 'all');
  assert.equal(all.fromIso, undefined, 'no lower bound');
  assert.equal(all.toIso, undefined, 'no upper bound');
  assert.equal(all.label, 'Todo');
  assert.equal(all.controlLabel, 'Entraron: Todo');
  assert.equal(all.cohortTitle, 'Todos los leads');
  assert.equal(all.badge, 'en_curso', 'Todo is open toward now');
  // Unknown / invalid keys fall back to Todo.
  assert.equal(resolvePeriod({ period: 'nonsense' }, NOW).key, 'all');
  assert.equal(resolvePeriod({ period: 'custom', from: '2026-11-10', to: '2026-11-01' }, NOW).key, 'all', 'from > to → Todo');
});

test('JP-9b period: this month / last month / rolling windows + their strip titles and badges', () => {
  const tm = resolvePeriod({ period: 'this_month' }, NOW);
  assert.equal(tm.fromIso, isoUtc(2026, 10, 1), 'this month starts 1 Nov');
  assert.equal(tm.toIso, undefined, 'open toward now');
  assert.equal(tm.label, 'Este mes');
  assert.equal(tm.cohortTitle, 'Leads de este mes');
  assert.equal(tm.badge, 'en_curso');

  const lm = resolvePeriod({ period: 'last_month' }, NOW);
  assert.equal(lm.fromIso, isoUtc(2026, 9, 1), 'last month starts 1 Oct');
  assert.equal(lm.toIso, isoUtc(2026, 10, 1), 'ends 1 Nov');
  assert.equal(lm.label, 'Mes pasado');
  assert.equal(lm.cohortTitle, 'Leads del mes pasado');
  // On 9 Nov, 1 Nov is still within 14 days → a past window whose tail is recent → "incluye_recientes".
  assert.equal(lm.badge, 'incluye_recientes');

  const r7 = resolvePeriod({ period: 'last_7' }, NOW);
  assert.equal(r7.fromIso, new Date(NOW.getTime() - 7 * 86_400_000).toISOString());
  assert.equal(r7.toIso, undefined);
  assert.equal(r7.label, 'Últimos 7 días');
  assert.equal(r7.cohortTitle, 'Leads de los últimos 7 días');
  assert.equal(r7.badge, 'en_curso');
  assert.equal(resolvePeriod({ period: 'last_90' }, NOW).label, 'Últimos 90 días');
});

test('JP-9b period: a calendar month — current vs past vs fully-settled badges', () => {
  const nov = resolvePeriod({ period: '2026-11' }, NOW); // current month
  assert.equal(nov.fromIso, isoUtc(2026, 10, 1));
  assert.equal(nov.toIso, isoUtc(2026, 11, 1));
  assert.equal(nov.label, 'Noviembre');
  assert.equal(nov.cohortTitle, 'Leads de noviembre');
  assert.equal(nov.badge, 'en_curso', 'the current month is still open');

  const oct = resolvePeriod({ period: '2026-10' }, NOW); // last month, tail within 14 days
  assert.equal(oct.label, 'Octubre');
  assert.equal(oct.cohortTitle, 'Leads de octubre');
  assert.equal(oct.badge, 'incluye_recientes', 'octubre viewed on 9 Nov still reaches into the settling window');
  // Octubre seen well into late Nov is fully settled — no badge (never "en curso" on a closed month).
  assert.equal(resolvePeriod({ period: '2026-10' }, new Date('2026-11-25T12:00:00Z')).badge, null);

  const sep2025 = resolvePeriod({ period: '2025-09' }, NOW); // another year
  assert.equal(sep2025.label, 'Septiembre 2025');
  assert.equal(sep2025.cohortTitle, 'Leads de septiembre de 2025');
  assert.equal(sep2025.badge, null);
});

test('JP-9b period: custom range — same-month, cross-month, inclusive end, strip title', () => {
  const same = resolvePeriod({ period: 'custom', from: '2026-11-01', to: '2026-11-09' }, NOW);
  assert.equal(same.fromIso, isoUtc(2026, 10, 1));
  assert.equal(same.toIso, isoUtc(2026, 10, 10), 'inclusive end day (9th → < 10th)');
  assert.equal(same.label, '1–9 nov');
  assert.equal(same.cohortTitle, 'Leads del 1 al 9 nov');
  assert.equal(same.customFrom, '2026-11-01');
  assert.equal(same.customTo, '2026-11-09');

  const cross = resolvePeriod({ period: 'custom', from: '2026-10-15', to: '2026-11-10' }, NOW);
  assert.equal(cross.fromIso, isoUtc(2026, 9, 15));
  assert.equal(cross.toIso, isoUtc(2026, 10, 11), 'inclusive end day');
  assert.equal(cross.label, '15 oct – 10 nov');
  assert.equal(cross.cohortTitle, 'Leads del 15 oct al 10 nov');
});

test('JP-9b period presets + month options: order, current→earliest, plain labels', () => {
  const presets = periodPresetOptions();
  assert.deepEqual(presets.map((p) => p.key), ['all', 'this_month', 'last_month', 'last_7', 'last_30', 'last_90']);

  const months = periodMonthOptions(new Date(Date.UTC(2026, 7, 1)), NOW); // earliest = August
  assert.equal(months[0].key, '2026-11', 'most recent first — the current month');
  assert.equal(months[0].label, 'Noviembre', 'plain name, no "(en curso)" (that lives on the strip)');
  assert.equal(months[months.length - 1].key, '2026-08', 'back to the earliest data month');
  // No data → still offers the current + last (closed, default-worthy) month.
  assert.deepEqual(periodMonthOptions(null, NOW).map((m) => m.key), ['2026-11', '2026-10']);

  assert.equal(PERIOD_SETTLING_DAYS, 14, 'the settling window is a reported constant');
});
