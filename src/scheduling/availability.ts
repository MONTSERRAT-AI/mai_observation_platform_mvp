import { intersect, normalize, subtract, type Span } from './intervals.js';
import {
  localDatesInRange,
  parseHhMm,
  utcToZonedParts,
  zonedPartsToUtc,
  type Weekday,
} from './timezone.js';
import type { AvailabilityRequest, Slot, StaffAvailabilityInput, WeeklyHours } from './types.js';

const MS_PER_MIN = 60_000;

/** UTC spans for a weekday's local ranges on a specific local date. Exported for the
 * availability EXPLAINER (availabilityExplain.ts), which must read hours exactly as the
 * engine does — the engine itself is unchanged. */
export function hoursToSpans(
  hours: WeeklyHours,
  date: { year: number; month: number; day: number },
  weekday: Weekday,
  timeZone: string,
): Span[] {
  const ranges = hours[weekday] ?? [];
  return ranges.map((r) => {
    const s = parseHhMm(r.start);
    const e = parseHhMm(r.end);
    const start = zonedPartsToUtc(date.year, date.month, date.day, Math.floor(s / 60), s % 60, timeZone);
    // end may be 24:00 → represent as next-midnight via minutes offset from midnight.
    const startOfDay = zonedPartsToUtc(date.year, date.month, date.day, 0, 0, timeZone);
    const end = new Date(startOfDay.getTime() + e * MS_PER_MIN);
    return { start: start.getTime(), end: end.getTime() };
  });
}

function toSpans(ranges: Array<{ from: Date; until: Date }>): Span[] {
  return ranges.map((r) => ({ start: r.from.getTime(), end: r.until.getTime() }));
}

/**
 * THE availability engine — PURE (no DB, no clock; `now` is injected).
 *
 *   effective = (site opening ∩ staff working) − site exceptions − staff
 *               exceptions − staff active appointments
 * then, per free interval, discretize candidate starts on the slot grid (aligned
 * to local midnight) and keep a start S iff the FULL blocked window
 * [S − buffer_before, S + duration + buffer_after) fits inside the free interval
 * (so service + buffers never cross a closure, break, or exception). Finally
 * filter by min_notice and booking_horizon.
 *
 * CLOSING MARGIN (per professional, `closing_margin_min`): the free time extends past the end
 * of shift by the margin (withClosingMargin) while the START must stay inside working time — a
 * 50-min service at 18:30 with a 19:00 shift and a 20-min margin ends 19:20 and is offered; at
 * 18:40 it would end 19:30 and is not.
 *
 * EXACT-START mode (`exactStarts`): instead of the grid, only the given starts are tested,
 * with the very same fit / notice / horizon rules — a team booking at 14:07 is valid iff it
 * would be valid on a 1-minute grid.
 *
 * "Any staff": a slot offered by multiple staff is returned ONCE, its staff_id
 * chosen deterministically — fewest active appointments that local day, then
 * lowest id (never "always the first row") — with available_staff_ids listing all.
 */
export function computeAvailability(req: AvailabilityRequest): Slot[] {
  const { site, now } = req;
  const cfg = site.scheduling_config;
  const slotMs = cfg.slot_interval_min * MS_PER_MIN;

  const rangeStart = req.from.getTime();
  const rangeEnd = req.to.getTime();
  const minStart = now.getTime() + cfg.min_notice_min * MS_PER_MIN;
  const maxStart = now.getTime() + cfg.booking_horizon_days * 24 * 60 * MS_PER_MIN;

  const dates = localDatesInRange(req.from, req.to, site.timezone);
  const exact = req.exactStarts ? req.exactStarts.map((d) => d.getTime()) : null;
  const siteExc = toSpans(req.siteExceptions);

  // Precompute per-staff active-appointment count PER local day for the tie-break.
  const dayKey = (d: Date): string => {
    const p = utcToZonedParts(d, site.timezone);
    return `${p.year}-${p.month}-${p.day}`;
  };
  const staffDayLoad = new Map<string, Map<string, number>>();
  for (const st of req.staff) {
    const perDay = new Map<string, number>();
    for (const b of st.busy) {
      const k = dayKey(b.from);
      perDay.set(k, (perDay.get(k) ?? 0) + 1);
    }
    staffDayLoad.set(st.id, perDay);
  }

  // start_at epoch ms → per-staff service-end (each staff has its OWN duration).
  const byStart = new Map<number, Map<string, number>>();

  for (const date of dates) {
    // The weekday of this local date.
    const noon = zonedPartsToUtc(date.year, date.month, date.day, 12, 0, site.timezone);
    const weekday = utcToZonedParts(noon, site.timezone).weekday;
    const siteOpen = normalize(hoursToSpans(site.opening_hours, date, weekday, site.timezone));
    if (siteOpen.length === 0) continue;
    const midnight = zonedPartsToUtc(date.year, date.month, date.day, 0, 0, site.timezone).getTime();

    for (const st of req.staff) {
      const durMs = st.timing.duration_min * MS_PER_MIN;
      const bufBeforeMs = st.timing.buffer_before_min * MS_PER_MIN;
      const bufAfterMs = st.timing.buffer_after_min * MS_PER_MIN;

      // Staff working hours: {} (no weekday keys) means "inherit site opening".
      const hasOwnHours = Object.keys(st.working_hours).length > 0;
      const staffWork = hasOwnHours
        ? normalize(hoursToSpans(st.working_hours, date, weekday, site.timezone))
        : siteOpen;

      // Working time: a start must fall inside it. With a closing margin, the service may run
      // past the end of shift (and past the site's closing) — `free` grows, the starts don't.
      const work = intersect(siteOpen, staffWork);
      const margin = st.closing_margin_min ?? 0;
      let free = withClosingMargin(work, staffWork, margin);
      free = subtract(free, siteExc);
      free = subtract(free, toSpans(st.exceptions));
      free = subtract(free, toSpans(st.busy));

      for (const span of free) {
        let starts: number[];
        if (exact) {
          starts = exact.filter((s) => s >= span.start && s < span.end);
        } else {
          starts = [];
          const firstStart = span.start + bufBeforeMs; // earliest S so blocked_from ≥ span.start
          // Snap up to the next slot-grid tick ≥ firstStart (grid aligned to midnight).
          const offset = firstStart - midnight;
          const aligned = midnight + Math.ceil(offset / slotMs) * slotMs;
          for (let s = aligned; s + durMs + bufAfterMs <= span.end; s += slotMs) starts.push(s);
        }

        for (const s of starts) {
          const blockedFrom = s - bufBeforeMs;
          const blockedUntil = s + durMs + bufAfterMs;
          if (blockedFrom < span.start || blockedUntil > span.end) continue; // must fit fully
          if (margin > 0 && !startsInside(s, work)) continue; // the margin never adds a START
          if (s < rangeStart || s + durMs > rangeEnd) continue; // within requested window
          if (s < minStart || s > maxStart) continue; // min-notice + horizon
          const entry = byStart.get(s) ?? new Map<string, number>();
          entry.set(st.id, s + durMs);
          byStart.set(s, entry);
        }
      }
    }
  }

  const slots: Slot[] = [];
  for (const [start, perStaff] of [...byStart.entries()].sort((a, b) => a[0] - b[0])) {
    const startDate = new Date(start);
    const available = [...perStaff.keys()];
    const chosen = chooseStaff(available, startDate, staffDayLoad, dayKey);
    slots.push({
      start_at: startDate,
      service_end_at: new Date(perStaff.get(chosen) as number),
      staff_id: chosen,
      available_staff_ids: [...available].sort(),
      candidates: [...perStaff.entries()]
        .sort((a, b) => (a[0] < b[0] ? -1 : 1))
        .map(([staffId, end]) => ({ staff_id: staffId, service_end_at: new Date(end) })),
    });
  }
  return slots;
}

/** Deterministic "any" pick: fewest active appts that local day, then lowest id. */
function chooseStaff(
  candidates: string[],
  when: Date,
  staffDayLoad: Map<string, Map<string, number>>,
  dayKey: (d: Date) => string,
): string {
  const k = dayKey(when);
  return [...candidates].sort((a, b) => {
    const la = staffDayLoad.get(a)?.get(k) ?? 0;
    const lb = staffDayLoad.get(b)?.get(k) ?? 0;
    if (la !== lb) return la - lb;
    return a < b ? -1 : a > b ? 1 : 0;
  })[0];
}

export type { StaffAvailabilityInput };

/**
 * FASE 3 · CLOSING MARGIN — the time a professional's service may OCCUPY on a day: their working
 * time (site ∩ professional) plus, when the margin is on, the tail from the end of the last
 * working span to `marginMin` after THEIR end of shift (the end of their last range that day —
 * «hora de salida»; the site's last range when they inherit it). The tail ignores the site's
 * closing time on purpose (the professional stays to finish); breaks, time off, closures and
 * appointments are subtracted from it afterwards like from any other time. A margin of 0, or a
 * day with no working time, returns `work` unchanged — exactly today's behaviour.
 * A START must still fall inside `work` (startsInside).
 */
export function withClosingMargin(work: Span[], staffWork: Span[], marginMin: number): Span[] {
  if (!(marginMin > 0) || work.length === 0 || staffWork.length === 0) return work;
  const shiftEnd = staffWork[staffWork.length - 1].end;
  const lastWorkEnd = work[work.length - 1].end;
  const tailEnd = shiftEnd + marginMin * MS_PER_MIN;
  if (tailEnd <= lastWorkEnd) return work;
  return normalize([...work, { start: lastWorkEnd, end: tailEnd }]);
}

/** Does a service starting at `t` start inside working time (half-open spans)? */
export function startsInside(t: number, work: Span[]): boolean {
  return work.some((w) => t >= w.start && t < w.end);
}

/** Local-midnight epoch ms of the day containing `at` in `timeZone`. */
function localMidnight(at: Date, timeZone: string): number {
  const p = utcToZonedParts(at, timeZone);
  return zonedPartsToUtc(p.year, p.month, p.day, 0, 0, timeZone).getTime();
}

/** Is `at` a tick of the booking grid (every `stepMin` minutes from LOCAL midnight — the very
 * grid computeAvailability generates)? 14:15 is off a 30-minute grid; 14:30 is on it. */
export function isOnGrid(at: Date, timeZone: string, stepMin: number): boolean {
  if (!(stepMin > 0)) return true;
  const off = at.getTime() - localMidnight(at, timeZone);
  return off % (stepMin * MS_PER_MIN) === 0;
}

/** The nearest bookable starts strictly BEFORE and AFTER `at` on `at`'s local day, from slots
 * the engine computed (so each one already passed every rule: hours, breaks, time off,
 * appointments, buffers, notice, horizon, the service's duration and the closing margin). */
export function nearestSlots(slots: Slot[], at: Date, timeZone: string): { before: Slot | null; after: Slot | null } {
  const day = localMidnight(at, timeZone);
  const t = at.getTime();
  let before: Slot | null = null;
  let after: Slot | null = null;
  for (const s of slots) {
    const st = s.start_at.getTime();
    if (localMidnight(s.start_at, timeZone) !== day) continue;
    if (st < t && (!before || st > before.start_at.getTime())) before = s;
    if (st > t && (!after || st < after.start_at.getTime())) after = s;
  }
  return { before, after };
}
