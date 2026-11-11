/**
 * PHASE 4 — the WEEK used by campaign spend and the weekly breakdown: Monday → Sunday, as calendar
 * dates in the business timezone. A week is identified by its Monday ("YYYY-MM-DD"); the instant
 * window is [Monday 00:00, next Monday 00:00) local, built with the one shared tz helper.
 *
 * PURE (no DB, no clock of its own) so the spend validation, the SQL inputs and the UI labels agree.
 */
import { utcToZonedParts, zonedPartsToUtc } from '../scheduling/timezone.js';

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const MES_ABBR = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];

const pad2 = (n: number) => String(n).padStart(2, '0');
const parts = (ymd: string) => ymd.split('-').map(Number) as [number, number, number];
const fromUtcNoon = (u: Date) => `${u.getUTCFullYear()}-${pad2(u.getUTCMonth() + 1)}-${pad2(u.getUTCDate())}`;

/** A real calendar date "YYYY-MM-DD" (rejects 2026-02-30). */
export function isCalendarDay(ymd: unknown): ymd is string {
  if (typeof ymd !== 'string' || !DAY_RE.test(ymd)) return false;
  const [y, m, d] = parts(ymd);
  const u = new Date(Date.UTC(y, m - 1, d, 12));
  return u.getUTCFullYear() === y && u.getUTCMonth() === m - 1 && u.getUTCDate() === d;
}

/** Add n calendar days to a "YYYY-MM-DD" (pure calendar arithmetic, no tz). */
export function addDays(ymd: string, n: number): string {
  const [y, m, d] = parts(ymd);
  return fromUtcNoon(new Date(Date.UTC(y, m - 1, d + n, 12)));
}

/** ISO weekday of a calendar date: 1 = Monday … 7 = Sunday. */
export function isoWeekday(ymd: string): number {
  const [y, m, d] = parts(ymd);
  const wd = new Date(Date.UTC(y, m - 1, d, 12)).getUTCDay(); // 0 = Sunday
  return wd === 0 ? 7 : wd;
}

export function isMonday(ymd: string): boolean {
  return isCalendarDay(ymd) && isoWeekday(ymd) === 1;
}

/** The Monday of the week that contains this calendar date. */
export function mondayOf(ymd: string): string {
  return addDays(ymd, 1 - isoWeekday(ymd));
}

/** The local calendar date of an instant in `tz`. */
export function localDay(instant: Date, tz: string): string {
  const p = utcToZonedParts(instant, tz);
  return `${p.year}-${pad2(p.month)}-${pad2(p.day)}`;
}

/** The week's instant window [start, end) — local midnights in `tz`. */
export function weekWindow(monday: string, tz: string): { start: Date; end: Date } {
  const [y, m, d] = parts(monday);
  const [ny, nm, nd] = parts(addDays(monday, 7));
  return { start: zonedPartsToUtc(y, m, d, 0, 0, tz), end: zonedPartsToUtc(ny, nm, nd, 0, 0, tz) };
}

/** "27 oct – 2 nov" (year added when it is not `curYear`, or when the week crosses a year). */
export function weekLabel(monday: string, curYear?: number): string {
  const sunday = addDays(monday, 6);
  const [fy, fm, fd] = parts(monday);
  const [ty, tm, td] = parts(sunday);
  const yr = fy !== ty || (curYear !== undefined && fy !== curYear);
  if (fy !== ty) return `${fd} ${MES_ABBR[fm - 1]} ${fy} – ${td} ${MES_ABBR[tm - 1]} ${ty}`;
  const tail = yr ? ` ${ty}` : '';
  return fm === tm ? `${fd}–${td} ${MES_ABBR[tm - 1]}${tail}` : `${fd} ${MES_ABBR[fm - 1]} – ${td} ${MES_ABBR[tm - 1]}${tail}`;
}

/**
 * The Mondays of every week that overlaps the instant window [from, to) in `tz`, oldest first.
 * Capped (a safety bound for "Todo"), keeping the MOST RECENT weeks when it has to cut.
 */
export function weeksOverlapping(from: Date, to: Date, tz: string, cap = 60): string[] {
  if (!(to.getTime() > from.getTime())) return [];
  const first = mondayOf(localDay(from, tz));
  // The last instant inside the window is to − 1 ms.
  const last = mondayOf(localDay(new Date(to.getTime() - 1), tz));
  const out: string[] = [];
  for (let w = first; w <= last; w = addDays(w, 7)) out.push(w);
  return out.length > cap ? out.slice(out.length - cap) : out;
}

/** Share (0..1) of the week [monday, +7d) local that falls inside the instant window [from, to). */
export function weekShareInWindow(monday: string, tz: string, from: Date, to: Date): number {
  const { start, end } = weekWindow(monday, tz);
  const lo = Math.max(start.getTime(), from.getTime());
  const hi = Math.min(end.getTime(), to.getTime());
  const len = end.getTime() - start.getTime();
  return hi > lo && len > 0 ? (hi - lo) / len : 0;
}
