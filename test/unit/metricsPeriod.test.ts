import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { customRangeError, periodMonthOptions, periodPresetOptions, resolveMetricsPeriod } from '../../src/metrics/period.js';

/**
 * data-2 / D2 — the ONE period resolver. The same key gives exactly the same [from, to) on every
 * screen; all boundaries are local midnights; «Últimos N días» = N full local days ending today.
 */
const TZ = 'America/Bogota';
const NOV30_EVENING = new Date('2026-12-01T03:21:00Z'); // 30 Nov 22:21 Bogotá (the audit's snapshot)
const DEC3 = new Date('2026-12-03T15:00:00Z');

test('a month key: whole calendar month in local time, compared with the previous calendar month', () => {
  const p = resolveMetricsPeriod({ period: '2026-11' }, DEC3, TZ);
  assert.equal(p.kind, 'month');
  assert.deepEqual(
    { from: p.window!.fromIso, to: p.window!.toIso, days: p.window!.days, fromDay: p.window!.fromDay, toDay: p.window!.toDay },
    { from: '2026-11-01T05:00:00.000Z', to: '2026-12-01T05:00:00.000Z', days: 30, fromDay: '2026-11-01', toDay: '2026-11-30' },
  );
  assert.deepEqual({ from: p.compare!.fromIso, to: p.compare!.toIso, days: p.compare!.days }, { from: '2026-10-01T05:00:00.000Z', to: '2026-11-01T05:00:00.000Z', days: 31 });
  assert.equal(p.compareLine, 'Nov 2026 vs Oct 2026');
  assert.equal(p.inProgress, false);
  assert.equal(p.ofPhrase, 'de noviembre');
  assert.equal(p.window!.rangeLabel, '1 – 30 nov 2026');
});

test('default = this calendar month, whole, flagged in progress; January compares with December', () => {
  const p = resolveMetricsPeriod({}, DEC3, TZ);
  assert.equal(p.key, 'this_month');
  assert.equal(p.window!.fromDay, '2026-12-01');
  assert.equal(p.window!.toDay, '2026-12-31');
  assert.equal(p.inProgress, true);
  assert.equal(p.compareLine, 'Dic 2026 (en curso) vs Nov 2026');
  const jan = resolveMetricsPeriod({ period: '2027-01' }, DEC3, TZ);
  assert.equal(jan.compare!.label, 'Dic 2026');
  assert.equal(jan.ofPhrase, 'de enero de 2027');
});

test('«Últimos N días»: N full local days ending today, vs the N days before — never now − N×24h', () => {
  const p = resolveMetricsPeriod({ period: 'last_30' }, NOV30_EVENING, TZ);
  assert.deepEqual([p.window!.fromDay, p.window!.toDay, p.window!.days], ['2026-11-01', '2026-11-30', 30]);
  assert.equal(p.window!.fromIso, '2026-11-01T05:00:00.000Z', 'local midnight, not 22:21 thirty days ago');
  assert.equal(p.window!.toIso, '2026-12-01T05:00:00.000Z', 'today is included to its end');
  assert.deepEqual([p.compare!.fromDay, p.compare!.toDay], ['2026-10-02', '2026-10-31'], 'the 30 days before — not «October»');
  assert.equal(p.compareLine, 'Últimos 30 días vs 30 días anteriores');
  const p7 = resolveMetricsPeriod({ period: 'last_7' }, DEC3, TZ);
  assert.deepEqual([p7.window!.fromDay, p7.window!.toDay], ['2026-11-27', '2026-12-03']);
});

test('the same key resolves to the same window for every screen option set', () => {
  const keys = ['this_month', 'last_month', '2026-09', 'this_week', 'last_7', 'last_30', 'last_90'];
  for (const key of keys) {
    const a = resolveMetricsPeriod({ period: key }, DEC3, TZ);
    const b = resolveMetricsPeriod({ period: key }, DEC3, TZ, { allowAll: true, customNotAfterToday: true, maxCustomDays: 92 });
    assert.deepEqual([a.window, a.compare], [b.window, b.compare], key);
  }
});

test('a week is Monday–Sunday; custom ranges include both days and compare with as many days before', () => {
  const w = resolveMetricsPeriod({ period: 'this_week' }, DEC3, TZ); // Thu 3 Dec
  assert.deepEqual([w.window!.fromDay, w.window!.toDay, w.compare!.fromDay], ['2026-11-30', '2026-12-06', '2026-11-23']);
  const c = resolveMetricsPeriod({ period: 'custom', from: '2026-11-03', to: '2026-11-09' }, DEC3, TZ);
  assert.deepEqual([c.window!.days, c.compare!.fromDay, c.compare!.toDay, c.label], [7, '2026-10-27', '2026-11-02', '3–9 nov']);
  assert.equal(c.customFrom, '2026-11-03');
});

test('invalid input falls back to the default and says so; «Todo» only where allowed', () => {
  assert.equal(resolveMetricsPeriod({ period: 'nope' }, DEC3, TZ).key, 'this_month');
  assert.equal(resolveMetricsPeriod({ period: 'nope' }, DEC3, TZ).fellBack, true);
  assert.equal(resolveMetricsPeriod({ period: 'custom', from: '2026-11-09', to: '2026-11-03' }, DEC3, TZ).key, 'this_month');
  assert.equal(resolveMetricsPeriod({ period: 'all' }, DEC3, TZ).key, 'this_month');
  const all = resolveMetricsPeriod({ period: 'all' }, DEC3, TZ, { allowAll: true });
  assert.deepEqual([all.key, all.window, all.compare], ['all', null, null]);
  assert.equal(resolveMetricsPeriod({ period: '2026-13' }, DEC3, TZ).fellBack, true);
  assert.equal(customRangeError('2026-11-01', '2026-12-20', '2026-12-03', { customNotAfterToday: true }), 'El periodo no puede terminar después de hoy.');
  assert.match(customRangeError('2026-01-01', '2026-12-01', '2026-12-03', { maxCustomDays: 92 }) ?? '', /92 días/);
});

test('local midnights across a DST change (New York, November)', () => {
  const p = resolveMetricsPeriod({ period: '2026-11' }, DEC3, 'America/New_York');
  assert.equal(p.window!.fromIso, '2026-11-01T04:00:00.000Z', 'EDT on 1 Nov 00:00');
  assert.equal(p.window!.toIso, '2026-12-01T05:00:00.000Z', 'EST on 1 Dec 00:00');
});

test('menu options: presets and months back to the first data', () => {
  assert.deepEqual(periodPresetOptions().map((o) => o.key), ['this_month', 'last_month', 'this_week', 'last_7', 'last_30', 'last_90']);
  assert.equal(periodPresetOptions({ allowAll: true }).at(-1)!.key, 'all');
  const months = periodMonthOptions(new Date('2026-09-15T12:00:00Z'), DEC3, TZ);
  assert.deepEqual(months.map((m) => m.label), ['Dic 2026', 'Nov 2026', 'Oct 2026', 'Sep 2026']);
  assert.deepEqual(periodMonthOptions(null, DEC3, TZ).map((m) => m.key), ['2026-12', '2026-11'], 'the previous month is always offered');
});
