import { utcToZonedParts } from '../../src/scheduling/timezone.js';

/**
 * Relative dates for the scheduling / booking / availability suites.
 *
 * The engine refuses slots in the PAST (and the reschedule/time-off actions refuse past
 * windows), so any test that hard-codes a calendar date slowly rots: it passes until the
 * clock crosses that date, then fails forever. These helpers pin test dates to "now" so
 * they stay valid as the calendar advances.
 *
 * The seeded sites are `America/Bogota` — a FIXED UTC-5 zone (no DST) whose default hours
 * open Mon–Sat (never Sunday). So we anchor to a chosen weekday a comfortable margin ahead
 * and do plain calendar arithmetic; a window of a few days never slips onto a Sunday as long
 * as the anchor weekday is early enough in the week (e.g. a Wednesday → Wed/Thu/Fri/Sat).
 */

const TZ = 'America/Bogota';

// Sun=0, Mon=1, Tue=2, Wed=3, Thu=4, Fri=5, Sat=6 — matches Date.prototype.getUTCDay().
export const SUN = 0, MON = 1, TUE = 2, WED = 3, THU = 4, FRI = 5, SAT = 6;

function fmt(t: Date): string {
  return `${t.getUTCFullYear()}-${String(t.getUTCMonth() + 1).padStart(2, '0')}-${String(t.getUTCDate()).padStart(2, '0')}`;
}

/** The Bogotá-local calendar day (YYYY-MM-DD) that `now` falls on. */
export function localToday(now: Date = new Date()): string {
  const p = utcToZonedParts(now, TZ);
  return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
}

/** Add `n` calendar days to a YYYY-MM-DD string (n may be negative). DST-free in Bogotá. */
export function addDays(isoDate: string, n: number): string {
  const [y, m, d] = isoDate.split('-').map(Number);
  return fmt(new Date(Date.UTC(y, m - 1, d + n)));
}

/** The day-of-week (Sun=0..Sat=6) of a YYYY-MM-DD string. */
export function weekdayOf(isoDate: string): number {
  const [y, m, d] = isoDate.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

/**
 * The first date (YYYY-MM-DD, Bogotá-local) whose weekday === `weekday`, at least
 * `minDaysAhead` days after today — so it is always comfortably in the future.
 */
export function upcomingWeekday(weekday: number, minDaysAhead = 7, now: Date = new Date()): string {
  let d = addDays(localToday(now), minDaysAhead);
  while (weekdayOf(d) !== weekday) d = addDays(d, 1);
  return d;
}
