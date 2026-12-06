/**
 * FASE 3 · PR A — «Intervalo de horarios» (the bot / public booking grid), the team's
 * exact-start check and the nearest alternatives. Pure engine: no DB, no clock.
 */
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { computeAvailability, isOnGrid, nearestSlots } from '../../src/scheduling/availability.js';
import { zonedPartsToUtc } from '../../src/scheduling/timezone.js';
import {
  DEFAULT_SCHEDULING_CONFIG,
  SLOT_INTERVAL_OPTIONS,
  TEAM_SLOT_STEP_MIN,
  teamStepMin,
  type AvailabilityRequest,
  type StaffAvailabilityInput,
} from '../../src/scheduling/types.js';
import { ruleOptions } from '../../web/components/scheduling/mobile/config/logic.js';

const TZ = 'America/Bogota';
const at = (h: number, m = 0): Date => zonedPartsToUtc(2026, 8, 5, h, m, TZ); // a Wednesday
const hhmm = (d: Date): string => {
  const local = new Date(d.getTime() - 5 * 3600_000); // Bogota = UTC-5, no DST
  return `${String(local.getUTCHours()).padStart(2, '0')}:${String(local.getUTCMinutes()).padStart(2, '0')}`;
};

function staff(id: string, over: Partial<StaffAvailabilityInput> = {}): StaffAvailabilityInput {
  return { id, working_hours: {}, timing: { duration_min: 30, buffer_before_min: 0, buffer_after_min: 0 }, busy: [], exceptions: [], ...over };
}

function req(step: number, over: Partial<AvailabilityRequest> = {}): AvailabilityRequest {
  return {
    site: {
      id: 'site',
      timezone: TZ,
      opening_hours: { wed: [{ start: '10:00', end: '20:00' }] },
      scheduling_config: { ...DEFAULT_SCHEDULING_CONFIG, slot_interval_min: step, min_notice_min: 0, booking_horizon_days: 365 },
    },
    staff: [staff('a')],
    siteExceptions: [],
    from: at(0),
    to: at(23, 59),
    now: at(0),
    ...over,
  };
}

test('defaults: a new site books every 30 min; the options are 15 · 20 · 30 · 60', () => {
  assert.equal(DEFAULT_SCHEDULING_CONFIG.slot_interval_min, 30);
  assert.deepEqual([...SLOT_INTERVAL_OPTIONS], [15, 20, 30, 60]);
  // The settings screens offer exactly the same values (+ a stored non-option, never hidden).
  assert.deepEqual(ruleOptions('slot_interval_min', 30), [15, 20, 30, 60]);
  assert.deepEqual(ruleOptions('slot_interval_min', 10), [10, 15, 20, 30, 60]);
});

test('grid generation: starts only on the interval, aligned to local midnight', () => {
  for (const step of SLOT_INTERVAL_OPTIONS) {
    const starts = computeAvailability(req(step)).map((s) => s.start_at);
    assert.ok(starts.length > 0);
    for (const s of starts) assert.ok(isOnGrid(s, TZ, step), `${hhmm(s)} is on the ${step}-min grid`);
  }
  const thirty = computeAvailability(req(30)).map((s) => hhmm(s.start_at));
  assert.deepEqual(thirty.slice(0, 3), ['10:00', '10:30', '11:00']);
  assert.ok(!thirty.includes('14:15'));
  assert.equal(thirty.at(-1), '19:30', 'last start still fits the 30-min service before 20:00');
  // 20-min grid from midnight: 10:00, 10:20, 10:40…
  assert.deepEqual(computeAvailability(req(20)).slice(0, 3).map((s) => hhmm(s.start_at)), ['10:00', '10:20', '10:40']);
});

test('isOnGrid: 14:15 is off a 30-min grid, 14:30 is on it; 14:15 is on 15', () => {
  assert.equal(isOnGrid(at(14, 15), TZ, 30), false);
  assert.equal(isOnGrid(at(14, 30), TZ, 30), true);
  assert.equal(isOnGrid(at(14, 15), TZ, 15), true);
  assert.equal(isOnGrid(at(14, 20), TZ, 60), false);
});

test('team step: never coarser than 15 min, finer when the site grid is finer', () => {
  assert.equal(TEAM_SLOT_STEP_MIN, 15);
  assert.equal(teamStepMin({ slot_interval_min: 30 }), 15);
  assert.equal(teamStepMin({ slot_interval_min: 60 }), 15);
  assert.equal(teamStepMin({ slot_interval_min: 10 }), 10);
});

test('exact start (team): any minute is valid when every other rule passes', () => {
  const r = computeAvailability(req(30, { exactStarts: [at(14, 7)] }));
  assert.equal(r.length, 1);
  assert.equal(hhmm(r[0].start_at), '14:07');
  // …and refused exactly like the grid would refuse it: inside an appointment,
  const busy = computeAvailability(req(30, { exactStarts: [at(14, 7)], staff: [staff('a', { busy: [{ from: at(14), until: at(14, 30) }] })] }));
  assert.equal(busy.length, 0);
  // past closing (the service must fit),
  assert.equal(computeAvailability(req(30, { exactStarts: [at(19, 45)] })).length, 0);
  // inside minimum notice.
  const notice = req(30, { exactStarts: [at(14, 7)], now: at(14) });
  notice.site.scheduling_config.min_notice_min = 60;
  assert.equal(computeAvailability(notice).length, 0);
});

test('nearest alternatives: before and after an off-grid request (14:15 → 14:00 / 14:30)', () => {
  const slots = computeAvailability(req(30));
  const n = nearestSlots(slots, at(14, 15), TZ);
  assert.equal(n.before && hhmm(n.before.start_at), '14:00');
  assert.equal(n.after && hhmm(n.after.start_at), '14:30');
});

test('nearest alternatives at the edges of the day', () => {
  const slots = computeAvailability(req(30));
  const early = nearestSlots(slots, at(8, 10), TZ);
  assert.equal(early.before, null, 'nothing before opening');
  assert.equal(early.after && hhmm(early.after.start_at), '10:00');
  const late = nearestSlots(slots, at(19, 50), TZ);
  assert.equal(late.before && hhmm(late.before.start_at), '19:30');
  assert.equal(late.after, null, 'nothing after the last start');
  // The next day's slots never count as "after".
  const twoDays = computeAvailability(req(30, { to: zonedPartsToUtc(2026, 8, 13, 0, 0, TZ) }));
  assert.equal(nearestSlots(twoDays, at(19, 50), TZ).after, null);
});

test('nearest alternatives around a break and an appointment', () => {
  // Break 13:00–14:00 (a staff exception, exactly like a series occurrence).
  const withBreak = computeAvailability(req(30, { staff: [staff('a', { exceptions: [{ from: at(13), until: at(14) }] })] }));
  const b = nearestSlots(withBreak, at(13, 15), TZ);
  assert.equal(b.before && hhmm(b.before.start_at), '12:30', 'the last start whose service ends at the break');
  assert.equal(b.after && hhmm(b.after.start_at), '14:00');
  // On the grid but taken: the neighbours are offered.
  const taken = computeAvailability(req(30, { staff: [staff('a', { busy: [{ from: at(14), until: at(14, 30) }] })] }));
  const t = nearestSlots(taken, at(14), TZ);
  assert.equal(t.before && hhmm(t.before.start_at), '13:30');
  assert.equal(t.after && hhmm(t.after.start_at), '14:30');
});

test('nearest alternatives respect the professional asked for vs any professional', () => {
  const a = staff('a', { busy: [{ from: at(14), until: at(15) }] });
  const b = staff('b');
  // Any professional: b is free at 14:00 / 14:30.
  const any = nearestSlots(computeAvailability(req(30, { staff: [a, b] })), at(14, 15), TZ);
  assert.equal(any.before && hhmm(any.before.start_at), '14:00');
  assert.deepEqual(any.before?.available_staff_ids, ['b']);
  // Only a: the engine is asked for a alone (the route passes the staff filter).
  const onlyA = nearestSlots(computeAvailability(req(30, { staff: [a] })), at(14, 15), TZ);
  assert.equal(onlyA.before && hhmm(onlyA.before.start_at), '13:30');
  assert.equal(onlyA.after && hhmm(onlyA.after.start_at), '15:00');
});
