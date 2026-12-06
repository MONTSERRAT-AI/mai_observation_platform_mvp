import { intersect, normalize, subtract, type Span } from '../scheduling/intervals.js';
import { zonedPartsToUtc } from '../scheduling/timezone.js';
import { enumerateLocalDays, loadStaffDays, localDayKey, parseDay, type StaffDaysLoad } from './compute.js';
import type { AppointmentStatus } from '../db/repositories/scheduling/appointments.js';

/**
 * fase-5 B — the two Ocupación reads that need the TIME of day, not just a day's minutes. Both come
 * from the same engine inputs as the rollup (`loadStaffDays`: the schedule the bot offers, the
 * non-cancelled, non-test appointments), with the same rule as `ocupacion`: an appointment occupies
 * its SERVICE window (no preparation), clipped to the schedule.
 *
 *   - `occupancyDayTimeline`: one local day, per professional, the schedule spans and the booked
 *     spans inside them, as minutes from local midnight (the day detail's timeline).
 *   - `freeMinutesAhead` (`horas_libres`): per professional, the schedule from NOW to the end of the
 *     sixth day after today that no appointment occupies — what can still be booked this week.
 */

const BOOKED: ReadonlySet<AppointmentStatus> = new Set(['scheduled', 'confirmed', 'completed', 'no_show']);

export interface DaySpan {
  /** Minutes from local midnight. */
  from: number;
  to: number;
}

export interface StaffDayTimeline {
  staffId: string;
  shift: DaySpan[];
  booked: DaySpan[];
}

function bookedSpans(load: StaffDaysLoad, day: string, shift: Span[]): Span[] {
  const appts = (load.apptsByDay.get(day) ?? []).filter((a) => BOOKED.has(a.status) && a.endMs > a.startMs);
  return intersect(normalize(appts.map((a) => ({ start: a.startMs, end: a.endMs }))), shift);
}

function localMidnightMs(day: string, tz: string): number {
  const p = parseDay(day);
  return zonedPartsToUtc(p.year, p.month, p.day, 0, 0, tz).getTime();
}

export async function occupancyDayTimeline(p: { tenantId: string; clientId: string; siteId: string; staffIds: string[]; day: string }): Promise<StaffDayTimeline[]> {
  const out: StaffDayTimeline[] = [];
  for (const staffId of p.staffIds) {
    const load = await loadStaffDays(p.tenantId, p.clientId, p.siteId, staffId, [p.day]);
    if (!load) continue;
    const base = localMidnightMs(p.day, load.tz);
    const shift = normalize(load.shiftByDay.get(p.day) ?? []);
    const toMin = (s: Span): DaySpan => ({ from: Math.round((s.start - base) / 60000), to: Math.round((s.end - base) / 60000) });
    out.push({ staffId, shift: shift.map(toMin), booked: bookedSpans(load, p.day, shift).map(toMin) });
  }
  return out;
}

export const FREE_AHEAD_DAYS = 7;

/** Per professional: schedule minutes from `now` to the end of today + (days − 1) with no appointment. */
export async function freeMinutesAhead(p: { tenantId: string; clientId: string; siteId: string; staffIds: string[]; now: Date; tz: string; days?: number }): Promise<Map<string, number>> {
  const today = localDayKey(p.now, p.tz);
  const [y, m, d] = today.split('-').map(Number);
  const last = new Date(Date.UTC(y, m - 1, d + (p.days ?? FREE_AHEAD_DAYS) - 1, 12));
  const lastDay = `${last.getUTCFullYear()}-${String(last.getUTCMonth() + 1).padStart(2, '0')}-${String(last.getUTCDate()).padStart(2, '0')}`;
  const days = enumerateLocalDays(today, lastDay, p.tz);
  const nowMs = p.now.getTime();
  const out = new Map<string, number>();
  for (const staffId of p.staffIds) {
    const load = await loadStaffDays(p.tenantId, p.clientId, p.siteId, staffId, days);
    if (!load) continue;
    let ms = 0;
    for (const day of days) {
      const shift = intersect(normalize(load.shiftByDay.get(day) ?? []), [{ start: nowMs, end: Number.MAX_SAFE_INTEGER }]);
      const free = subtract(shift, bookedSpans(load, day, shift));
      ms += free.reduce((n, s) => n + (s.end - s.start), 0);
    }
    out.set(staffId, Math.round(ms / 60000));
  }
  return out;
}
