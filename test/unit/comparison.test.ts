import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { compareShortLabel, comparePoints, compareTag, type ComparablePeriod } from '../../web/lib/comparison.js';

/** fase-1 B — the one comparison line of a results card (docs/data/metrics.md §1.3). */
const n = (s: string | undefined) => (s ?? '').replace(/ /g, ' ');
const money = (v: number) => `$${v.toLocaleString('es-CO')}`;
const closedNov: ComparablePeriod = { kind: 'month', inProgress: false, compare: { label: 'Oct 2024', fromDay: '2024-10-01' }, window: { fromDay: '2024-11-01' } };
const openDec: ComparablePeriod = { kind: 'month', inProgress: true, compare: { label: 'Nov 2024', fromDay: '2024-11-01' }, window: { fromDay: '2024-12-01' } };

test('a closed month: «▲ 84 % vs oct», the previous value in the title', () => {
  const t = compareTag(1840, 1000, closedNov, String)!;
  assert.equal(n(t.text), '▲ 84 % vs oct');
  assert.equal(t.tone, 'up');
  assert.equal(t.title, 'Oct 2024: 1000');
  assert.equal(n(compareTag(800, 1000, closedNov, String)!.text), '▼ 20 % vs oct');
  assert.equal(n(compareTag(1000, 1000, closedNov, String)!.text), '= 0 % vs oct');
});

test('a month in progress shows the previous value as a reference, never a % against a closed month', () => {
  const t = compareTag(500, 2000, openDec, money)!;
  assert.equal(t.tone, 'reference');
  assert.match(n(t.text), /^nov: \$2\.000$/);
  // A previous 0 (a % would be infinite) reads the same way.
  assert.equal(compareTag(5, 0, closedNov, String)!.text, 'oct: 0');
});

test('names: another year adds it; non-month windows use their own label; no window → nothing', () => {
  assert.equal(compareShortLabel({ ...closedNov, window: { fromDay: '2025-01-01' }, compare: { label: 'Dic 2024', fromDay: '2024-12-01' } }), 'dic 2024');
  const rolling: ComparablePeriod = { kind: 'rolling', inProgress: true, compare: { label: '30 días anteriores', fromDay: '2024-10-05' }, window: { fromDay: '2024-11-04' } };
  assert.equal(n(compareTag(120, 100, rolling, String)!.text), '▲ 20 % vs 30 días anteriores', 'rolling windows compare N full days with N, even today');
  assert.equal(compareTag(1, 1, { kind: 'all', inProgress: true, compare: null, window: null }, String), null);
  assert.equal(compareTag(null, 1, closedNov, String), null);
});

test('rates compare in points', () => {
  assert.equal(comparePoints(22, 18, closedNov, '58 de 321 · 18 %')!.text, '▲ 4 pts vs oct');
  assert.equal(comparePoints(22, 18, closedNov, '58 de 321 · 18 %')!.title, 'Oct 2024: 58 de 321 · 18 %');
  assert.equal(n(comparePoints(22, 18, openDec, 'x')!.text), 'nov: 18 %');
});
