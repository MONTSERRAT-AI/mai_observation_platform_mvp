import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { addDays, isCalendarDay, isMonday, localDay, mondayOf, weekLabel, weekShareInWindow, weeksOverlapping, weekWindow } from '../../src/metrics/weeks.js';
import { parseSpendDraft, selectableWeeks } from '../../web/lib/campaignSpendValidation.js';
import { resolvePeriod } from '../../web/lib/pipelinePeriod.js';

const TZ = 'America/Bogota';

test('weeks: Monday–Sunday calendar math', () => {
  assert.equal(isCalendarDay('2026-02-30'), false);
  assert.equal(isMonday('2026-10-26'), true);
  assert.equal(isMonday('2026-10-27'), false);
  assert.equal(mondayOf('2026-11-01'), '2026-10-26', 'Sunday belongs to the week that started the Monday before');
  assert.equal(mondayOf('2026-10-26'), '2026-10-26');
  assert.equal(addDays('2026-12-28', 7), '2027-01-04');
  assert.equal(weekLabel('2026-10-26', 2026), '26 oct – 1 nov');
  assert.equal(weekLabel('2026-11-02', 2026), '2–8 nov');
  assert.equal(weekLabel('2026-12-28', 2026), '28 dic 2026 – 3 ene 2027');
});

test('weeks: windows are Bogotá midnights, not UTC', () => {
  const w = weekWindow('2026-10-26', TZ);
  assert.equal(w.start.toISOString(), '2026-10-26T05:00:00.000Z');
  assert.equal(w.end.toISOString(), '2026-11-02T05:00:00.000Z');
  // Sunday 1 Nov 22:00 Bogotá is 2 Nov 03:00 UTC — still the week of 26 oct.
  assert.equal(mondayOf(localDay(new Date('2026-11-02T03:00:00Z'), TZ)), '2026-10-26');
});

test('weeks: overlap with a month + the share a straddling week contributes', () => {
  const oct = resolvePeriod({ period: '2026-10' }, new Date('2026-11-11T12:00:00Z'), TZ);
  const from = new Date(oct.fromIso!);
  const to = new Date(oct.toIso!);
  const weeks = weeksOverlapping(from, to, TZ);
  assert.equal(weeks[0], '2026-09-28', 'Oct 1 is a Thursday → the week of 28 sep');
  assert.equal(weeks.at(-1), '2026-10-26');
  assert.equal(weeks.length, 5);
  // 28 sep – 4 oct: 4 of 7 days in October (Thu–Sun).
  assert.ok(Math.abs(weekShareInWindow('2026-09-28', TZ, from, to) - 4 / 7) < 1e-9);
  // 26 oct – 1 nov: 6 of 7 days in October (Mon–Sat).
  assert.ok(Math.abs(weekShareInWindow('2026-10-26', TZ, from, to) - 6 / 7) < 1e-9);
  assert.equal(weekShareInWindow('2026-10-12', TZ, from, to), 1);
  assert.equal(weekShareInWindow('2026-11-02', TZ, from, to), 0);
});

test('spend draft: Monday, not future, Colombian amount, optional note', () => {
  const now = new Date('2026-11-11T15:00:00Z'); // Wednesday 11 Nov, Bogotá
  const ok = parseSpendDraft({ weekStart: '2026-11-09', amount: '$ 700.000', note: '  ' }, now, TZ);
  assert.deepEqual(ok, { ok: true, value: { weekStart: '2026-11-09', amount: 700000, note: null } });
  assert.equal(parseSpendDraft({ weekStart: '2026-11-16', amount: '1', note: '' }, now, TZ).ok, false, 'next week');
  assert.equal(parseSpendDraft({ weekStart: '2026-11-10', amount: '1', note: '' }, now, TZ).ok, false, 'a Tuesday');
  assert.equal(parseSpendDraft({ weekStart: '2026-11-02', amount: '12,5', note: '' }, now, TZ).ok, true);
  assert.equal(parseSpendDraft({ weekStart: '2026-11-02', amount: '99999999999', note: '' }, now, TZ).ok, false, 'over the sanity bound');
  assert.deepEqual(selectableWeeks(now, TZ, 3), ['2026-11-09', '2026-11-02', '2026-10-26']);
});
