/**
 * FASE 3 · PR B — closing margin per professional. Pure engine + the two readers that must agree
 * with it («Requiere revisión» and the past walk-in check). No DB, no clock.
 *
 * The operator's example: shift until 19:00, margin 20, a 50-minute service at 18:30 is allowed
 * (ends 19:20); at 18:40 it is not (ends 19:30).
 */
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { computeAvailability, nearestSlots, withClosingMargin } from '../../src/scheduling/availability.js';
import { reviewReasons } from '../../src/scheduling/effectiveSchedule.js';
import { checkPastInterval } from '../../src/scheduling/pastAttendance.js';
import { zonedPartsToUtc } from '../../src/scheduling/timezone.js';
import { DEFAULT_SCHEDULING_CONFIG, type AvailabilityRequest, type StaffAvailabilityInput, type WeeklyHours } from '../../src/scheduling/types.js';

const TZ = 'America/Bogota';
const at = (h: number, m = 0): Date => zonedPartsToUtc(2026, 8, 5, h, m, TZ); // a Wednesday
const hhmm = (d: Date): string => {
  const l = new Date(d.getTime() - 5 * 3600_000);
  return `${String(l.getUTCHours()).padStart(2, '0')}:${String(l.getUTCMinutes()).padStart(2, '0')}`;
};
const SHIFT_TO_19: WeeklyHours = { wed: [{ start: '10:00', end: '19:00' }] };

function staff(over: Partial<StaffAvailabilityInput> = {}): StaffAvailabilityInput {
  return { id: 'a', working_hours: SHIFT_TO_19, timing: { duration_min: 50, buffer_before_min: 0, buffer_after_min: 0 }, busy: [], exceptions: [], ...over };
}
function req(over: Partial<AvailabilityRequest> = {}, siteEnd = '20:00', step = 10): AvailabilityRequest {
  return {
    site: {
      id: 's',
      timezone: TZ,
      opening_hours: { wed: [{ start: '10:00', end: siteEnd }] },
      scheduling_config: { ...DEFAULT_SCHEDULING_CONFIG, slot_interval_min: step, min_notice_min: 0, booking_horizon_days: 365 },
    },
    staff: [staff()],
    siteExceptions: [],
    from: at(0),
    to: at(23, 59),
    now: at(0),
    ...over,
  };
}
const canStart = (r: AvailabilityRequest, h: number, m: number) => computeAvailability({ ...r, exactStarts: [at(h, m)] }).length === 1;

test('the operator example: 19:00 shift + 20 min → 18:30 yes (19:20), 18:40 no (19:30)', () => {
  const r = req({ staff: [staff({ closing_margin_min: 20 })] });
  assert.equal(canStart(r, 18, 30), true);
  assert.equal(canStart(r, 18, 40), false);
  // On a 10-min grid the last offered start is 18:30.
  assert.equal(hhmm(computeAvailability(r).at(-1)!.start_at), '18:30');
  // The service end is reported truthfully.
  const s = computeAvailability({ ...r, exactStarts: [at(18, 30)] })[0];
  assert.equal(hhmm(s.service_end_at), '19:20');
});

test('without the margin, behaviour is exactly today\'s (off = 0 = absent)', () => {
  const base = computeAvailability(req());
  const zero = computeAvailability(req({ staff: [staff({ closing_margin_min: 0 })] }));
  assert.deepEqual(zero, base);
  assert.equal(hhmm(base.at(-1)!.start_at), '18:10', 'the 50-min service must end by 19:00');
  assert.equal(canStart(req(), 18, 30), false);
});

test('the service may end after the SITE closes when the professional stays', () => {
  // Site and shift both end at 19:00.
  const r = req({ staff: [staff({ closing_margin_min: 20 })] }, '19:00');
  assert.equal(canStart(r, 18, 30), true, 'ends 19:20, after the site closed');
  // An inheriting professional ends with the site: same rule.
  const inherit = req({ staff: [staff({ working_hours: {}, closing_margin_min: 20 })] }, '19:00');
  assert.equal(canStart(inherit, 18, 30), true);
});

test('the margin never adds a START: it must begin inside working and opening hours', () => {
  const r = req({ staff: [staff({ timing: { duration_min: 15, buffer_before_min: 0, buffer_after_min: 0 }, closing_margin_min: 20 })] });
  assert.equal(canStart(r, 18, 50), true, 'starts 18:50, ends 19:05');
  assert.equal(canStart(r, 19, 0), false, 'starts at the end of shift');
  assert.equal(canStart(r, 19, 5), false);
  // Site closes at 18:00 but the shift goes to 19:00: no start after 18:00.
  const early = req({ staff: [staff({ timing: { duration_min: 15, buffer_before_min: 0, buffer_after_min: 0 }, closing_margin_min: 20 })] }, '18:00');
  assert.equal(canStart(early, 17, 50), true);
  assert.equal(canStart(early, 18, 10), false, 'the site is closed for a start');
});

test('time off, closures, appointments and the cleanup buffer still block the margin time', () => {
  const m = { closing_margin_min: 20 };
  assert.equal(canStart(req({ staff: [staff({ ...m, exceptions: [{ from: at(19), until: at(19, 30) }] })] }), 18, 30), false, 'time off after the shift');
  assert.equal(canStart(req({ staff: [staff(m)], siteExceptions: [{ from: at(19, 10), until: at(20) }] }), 18, 30), false, 'site closure');
  assert.equal(canStart(req({ staff: [staff({ ...m, busy: [{ from: at(19, 15), until: at(19, 45) }] })] }), 18, 30), false, 'another appointment');
  assert.equal(canStart(req({ staff: [staff({ ...m, timing: { duration_min: 50, buffer_before_min: 0, buffer_after_min: 10 } })] }), 18, 30), false, '19:20 + 10 min cleanup > 19:20');
});

test('the margin applies at the END of the day, not at a split shift\'s lunch gap', () => {
  const split: WeeklyHours = { wed: [{ start: '10:00', end: '13:00' }, { start: '14:00', end: '19:00' }] };
  const r = req({ staff: [staff({ working_hours: split, closing_margin_min: 20 })] });
  assert.equal(canStart(r, 12, 30), false, '12:30 + 50 runs into the lunch gap');
  assert.equal(canStart(r, 18, 30), true);
});

test('withClosingMargin: off, empty day, and a tail that starts where work ends', () => {
  const work = [{ start: 0, end: 100 }];
  assert.deepEqual(withClosingMargin(work, work, 0), work);
  assert.deepEqual(withClosingMargin([], work, 20), []);
  assert.deepEqual(withClosingMargin(work, [{ start: 0, end: 100 }], 1), [{ start: 0, end: 100 + 60_000 }]);
});

test('nearest alternatives include the margin starts (and only those)', () => {
  const r = req({ staff: [staff({ closing_margin_min: 20 })] }, '20:00', 30);
  const n = nearestSlots(computeAvailability(r), at(18, 45), TZ);
  assert.equal(n.before && hhmm(n.before.start_at), '18:30');
  assert.equal(n.after, null);
});

test('«Requiere revisión» agrees: inside the margin is fine; past it, or starting after the shift, is not', () => {
  const ctx = { timeZone: TZ, siteHours: { wed: [{ start: '10:00', end: '19:00' }] }, staffHours: SHIFT_TO_19, breaks: [], staffBlocks: [], siteBlocks: [] };
  const appt = { from: at(18, 30), until: at(19, 20) };
  assert.deepEqual(reviewReasons(appt, ctx), ['outside_hours'], 'without the margin it ends after the shift');
  assert.deepEqual(reviewReasons(appt, { ...ctx, closingMarginMin: 20 }), []);
  assert.deepEqual(reviewReasons({ from: at(18, 40), until: at(19, 30) }, { ...ctx, closingMarginMin: 20 }), ['outside_hours']);
  assert.deepEqual(reviewReasons({ from: at(19, 5), until: at(19, 15) }, { ...ctx, closingMarginMin: 20 }), ['outside_hours']);
});

test('the past walk-in check agrees with the engine', () => {
  const base = {
    timezone: TZ, siteHours: { wed: [{ start: '10:00', end: '19:00' }] }, staffHours: SHIFT_TO_19,
    siteBreaks: [], staffBreaks: [], siteBlocks: [], staffBlocks: [],
    from: at(18, 30), until: at(19, 20), serviceEnd: at(19, 20), now: at(23), startAt: at(18, 30),
  };
  assert.ok(checkPastInterval(base).length > 0, 'without the margin it is outside hours');
  assert.deepEqual(checkPastInterval({ ...base, closingMarginMin: 20 }), []);
  assert.ok(checkPastInterval({ ...base, until: at(19, 30), serviceEnd: at(19, 30), closingMarginMin: 20 }).length > 0);
});
