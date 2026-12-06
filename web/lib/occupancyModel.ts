/**
 * fase-5 B — the PURE model of the Ocupación screen (docs/ux/occupancy.md). No DB, no React, no
 * clock: the server loader (occupancyData.ts) feeds it the day rows of the metrics module
 * (`occupancyDays`, docs/data/metrics.md §2.7) and the panel draws what it returns. Every figure is
 * a sum of those rows, so the cards, the calendar and «Avanzada» can never disagree with each other
 * or with «Mi rendimiento».
 */

export interface OccupancyMinutes {
  availableMin: number;
  bookedMin: number;
}

/** Ocupación in whole % (Σ booked ÷ Σ schedule, never an average of %); null without schedule. */
export function occupancyPercent(m: OccupancyMinutes): number | null {
  return m.availableMin > 0 ? Math.round((m.bookedMin / m.availableMin) * 100) : null;
}

/** The 5-step scale of the calendar and the cards: 0–19, 20–39, 40–59, 60–79, 80+ %. */
export const OCCUPANCY_STEPS = [
  { step: 1, label: "0–19 %" },
  { step: 2, label: "20–39 %" },
  { step: 3, label: "40–59 %" },
  { step: 4, label: "60–79 %" },
  { step: 5, label: "80 % o más" },
] as const;

export function occupancyStep(pct: number | null): 1 | 2 | 3 | 4 | 5 | null {
  if (pct === null) return null;
  if (pct >= 80) return 5;
  if (pct >= 60) return 4;
  if (pct >= 40) return 3;
  if (pct >= 20) return 2;
  return 1;
}

/** One (professional, day) of the period, as the loader sends it. */
export interface DayMinutes extends OccupancyMinutes {
  staffId: string;
  day: string;
}

export interface StaffTotals extends OccupancyMinutes {
  staffId: string;
  attendedMin: number;
  noShowMin: number;
  outsideMin: number;
  /** Cobrado en servicios por quien cobró (only in a payload with money). */
  collected?: number;
}

export const SITE_ID = "__site__";

export interface TeamCard extends OccupancyMinutes {
  /** A staff id, or SITE_ID for the whole site. */
  id: string;
  pct: number | null;
  prevPct: number | null;
}

/** The site card (Σ of everyone) first, then one card per professional, fullest first. */
export function teamCards(
  roster: Array<{ id: string }>,
  current: Array<OccupancyMinutes & { staffId: string }>,
  previous: Array<OccupancyMinutes & { staffId: string }> | null,
  withSite: boolean,
): TeamCard[] {
  const cur = new Map(current.map((t) => [t.staffId, t]));
  const prev = new Map((previous ?? []).map((t) => [t.staffId, t]));
  const card = (id: string, m: OccupancyMinutes, p: OccupancyMinutes | undefined): TeamCard => ({
    id,
    availableMin: m.availableMin,
    bookedMin: m.bookedMin,
    pct: occupancyPercent(m),
    prevPct: p ? occupancyPercent(p) : null,
  });
  const zero = { availableMin: 0, bookedMin: 0 };
  const rows = roster
    .map((s) => card(s.id, cur.get(s.id) ?? zero, previous ? prev.get(s.id) ?? zero : undefined))
    .sort((a, b) => (b.pct ?? -1) - (a.pct ?? -1) || b.bookedMin - a.bookedMin);
  if (!withSite) return rows;
  const sum = (list: OccupancyMinutes[]) => list.reduce((n, t) => ({ availableMin: n.availableMin + t.availableMin, bookedMin: n.bookedMin + t.bookedMin }), zero);
  const ids = new Set(roster.map((s) => s.id));
  const site = card(SITE_ID, sum(current.filter((t) => ids.has(t.staffId))), previous ? sum(previous.filter((t) => ids.has(t.staffId))) : undefined);
  return [site, ...rows];
}

/* ───────────────────────────────────────────────────────────── calendar ── */

export type DayState = "open" | "closed" | "unavailable" | "outside";

export interface CalendarDay extends OccupancyMinutes {
  day: string;
  /** Day of the month. */
  date: number;
  state: DayState;
  pct: number | null;
  step: 1 | 2 | 3 | 4 | 5 | null;
  today: boolean;
}

export interface CalendarMonth {
  /** YYYY-MM */
  key: string;
  /** Mon–Sun rows; a cell is null before the 1st / after the last day of the month. */
  weeks: Array<Array<CalendarDay | null>>;
}

export function addDay(day: string, n: number): string {
  const [y, m, d] = day.split("-").map(Number);
  const u = new Date(Date.UTC(y, m - 1, d + n, 12));
  return `${u.getUTCFullYear()}-${String(u.getUTCMonth() + 1).padStart(2, "0")}-${String(u.getUTCDate()).padStart(2, "0")}`;
}
/** 0 = Monday … 6 = Sunday. */
export function weekdayMon0(day: string): number {
  return (new Date(`${day}T12:00:00Z`).getUTCDay() + 6) % 7;
}
function lastOfMonth(ym: string): string {
  const [y, m] = ym.split("-").map(Number);
  return addDay(`${m === 12 ? y + 1 : y}-${String(m === 12 ? 1 : m + 1).padStart(2, "0")}-01`, -1);
}

/** One day of the calendar from its rows: Σ of the professionals in scope that day. */
export function calendarDay(day: string, rows: DayMinutes[], unavailable: boolean, inPeriod: boolean, today: string): CalendarDay {
  const m = rows.reduce((n, r) => ({ availableMin: n.availableMin + r.availableMin, bookedMin: n.bookedMin + r.bookedMin }), { availableMin: 0, bookedMin: 0 });
  const pct = occupancyPercent(m);
  const state: DayState = !inPeriod ? "outside" : unavailable || rows.length === 0 ? "unavailable" : m.availableMin === 0 ? "closed" : "open";
  return { day, date: Number(day.slice(8)), ...m, state, pct: state === "open" ? pct : null, step: state === "open" ? occupancyStep(pct) : null, today: day === today };
}

/**
 * The calendars of a period: one standard month (Lun … Dom, one row per week) per month the period
 * touches. A period of one week (or less) shows only its own rows. Days outside the period are
 * drawn as «outside» (date only).
 */
export function calendarMonths(
  fromDay: string,
  toDay: string,
  rows: DayMinutes[],
  unavailable: Array<{ staffId: string; day: string }>,
  staffIds: Set<string>,
  today: string,
): CalendarMonth[] {
  const byDay = new Map<string, DayMinutes[]>();
  for (const r of rows) if (staffIds.has(r.staffId)) byDay.set(r.day, [...(byDay.get(r.day) ?? []), r]);
  const missing = new Set(unavailable.filter((u) => staffIds.has(u.staffId)).map((u) => u.day));
  const cell = (d: string) => calendarDay(d, byDay.get(d) ?? [], missing.has(d), d >= fromDay && d <= toDay, today);

  const span = Math.round((Date.parse(`${toDay}T12:00:00Z`) - Date.parse(`${fromDay}T12:00:00Z`)) / 86_400_000) + 1;
  if (span <= 7) {
    // A week: only its own Monday–Sunday row(s).
    const weeks: Array<Array<CalendarDay | null>> = [];
    for (let start = addDay(fromDay, -weekdayMon0(fromDay)); start <= toDay; start = addDay(start, 7)) {
      weeks.push(Array.from({ length: 7 }, (_, i) => cell(addDay(start, i))));
    }
    return [{ key: fromDay.slice(0, 7), weeks }];
  }

  const out: CalendarMonth[] = [];
  for (let ym = fromDay.slice(0, 7); ym <= toDay.slice(0, 7); ym = addDay(lastOfMonth(ym), 1).slice(0, 7)) {
    const first = `${ym}-01`;
    const last = lastOfMonth(ym);
    const weeks: Array<Array<CalendarDay | null>> = [];
    let week: Array<CalendarDay | null> = Array.from({ length: weekdayMon0(first) }, () => null);
    for (let d = first; d <= last; d = addDay(d, 1)) {
      week.push(cell(d));
      if (week.length === 7) {
        weeks.push(week);
        week = [];
      }
    }
    if (week.length) weeks.push([...week, ...Array.from({ length: 7 - week.length }, () => null)]);
    out.push({ key: ym, weeks });
    if (out.length > 14) break; // the resolver caps a custom range at 366 days
  }
  return out;
}

/* ───────────────────────────────────────────────────────────── heatmap ── */

/** «10 a. m.», «12 p. m.», «7 p. m.» (es-CO). */
export function hourLabel(h: number): string {
  const hh = h % 12 === 0 ? 12 : h % 12;
  return `${hh} ${h < 12 ? "a. m." : "p. m."}`;
}

/** The hours worth drawing: from the first to the last hour that has any schedule (or bookings). */
export function heatmapHours(grid: Array<Array<{ availableMin: number; bookedMin: number }>>): number[] {
  const used = new Set<number>();
  for (const row of grid) row.forEach((c, h) => (c.availableMin > 0 || c.bookedMin > 0) && used.add(h));
  if (!used.size) return [];
  const lo = Math.min(...used);
  const hi = Math.max(...used);
  return Array.from({ length: hi - lo + 1 }, (_, i) => lo + i);
}

/* ─────────────────────────────────────────────────────────── formatting ── */

export function hoursLabel(min: number): string {
  return `${new Intl.NumberFormat("es-CO", { maximumFractionDigits: 0 }).format(Math.round(min / 60))} h`;
}

export function clockLabel(minOfDay: number): string {
  const h = Math.floor(minOfDay / 60);
  const m = minOfDay % 60;
  const hh = h % 12 === 0 ? 12 : h % 12;
  return `${hh}${m ? `:${String(m).padStart(2, "0")}` : ""} ${h < 12 || h === 24 ? "a. m." : "p. m."}`;
}
