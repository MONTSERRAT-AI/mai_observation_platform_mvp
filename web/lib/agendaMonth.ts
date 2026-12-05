/**
 * fase-2 B — the Agenda's MONTH view and the view choice, pure (no React, no I/O): the page, the
 * desktop grid, the phone calendar and the tests share one definition.
 *
 *  - `resolveAgendaView`: ?view= wins; without it, the view this user used last (a cookie, the
 *    same mechanics as the sidebar's personal preferences); a deep link to one appointment or a
 *    booking lands on Día.
 *  - `monthWindow`: the site-local month as ONE [from, to) window, so the page loads the month in
 *    one request.
 *  - `summariseMonth`: per site-local day, the count, up to 3 service colours, the appointments
 *    to list, and whether the day is closed (the site does not open, or a site closure covers
 *    it) or a day off for the professional in view. Cancelled appointments are not counted, as on
 *    the week strip.
 */
import { zonedPartsToUtc, utcToZonedParts, type Weekday } from "@worker/scheduling/timezone.js";
import type { WeeklyHours } from "@worker/scheduling/types.js";
import { calendarDays, monthTitle, shiftMonth, type DayKey, type MonthKey } from "./siteCalendar";

export type AgendaViewKind = "day" | "week" | "month";
export const AGENDA_VIEWS: readonly AgendaViewKind[] = ["day", "week", "month"];

export function parseAgendaView(v: string | null | undefined): AgendaViewKind | null {
  return v === "day" || v === "week" || v === "month" ? v : null;
}

/** ?view= → the remembered one → Día. A deep link that opens one appointment (or books /
 *  reschedules) lands on Día unless the link names a view. */
export function resolveAgendaView(opts: { param?: string | null; remembered?: string | null; deepLink?: boolean }): AgendaViewKind {
  const explicit = parseAgendaView(opts.param);
  if (explicit) return explicit;
  if (opts.deepLink) return "day";
  return parseAgendaView(opts.remembered) ?? "day";
}

/** FNV-1a (32-bit): namespaces the cookie by user without putting the id in it. Not secret. */
function fnv1a(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(36);
}

/** The cookie that remembers THIS user's last Agenda view (another login in the same browser
 *  reads its own). */
export function agendaViewCookieName(userId: string): string {
  return `agenda-view-${fnv1a(userId)}`;
}

/** The `document.cookie` assignment — one year, path=/ (same as the sidebar preferences). */
export function agendaViewCookie(name: string, view: AgendaViewKind): string {
  return `${name}=${view}; path=/; max-age=31536000; samesite=lax`;
}

/** Browser only: remember `view` for this user. Cookies blocked → simply not remembered. */
export function rememberAgendaView(name: string, view: AgendaViewKind): void {
  try {
    document.cookie = agendaViewCookie(name, view);
  } catch {
    /* no document / cookies blocked */
  }
}

export const monthOf = (day: DayKey): MonthKey => day.slice(0, 7);

/** «Diciembre 2026». */
export const monthLabel = (day: DayKey): string => monthTitle(monthOf(day));

/** The first day of the month `delta` months away — where ‹ › land. */
export const stepMonth = (day: DayKey, delta: number): DayKey => `${shiftMonth(monthOf(day), delta)}-01`;

/** The site-local month as one UTC [from, to) window. */
export function monthWindow(day: DayKey, timeZone: string): { from: Date; to: Date } {
  const [y, m] = day.split("-").map(Number);
  return { from: zonedPartsToUtc(y, m, 1, 0, 0, timeZone), to: zonedPartsToUtc(y, m + 1, 1, 0, 0, timeZone) };
}

/** The site-local day an instant falls on. */
export function siteDayOf(iso: string | Date, timeZone: string): DayKey {
  const p = utcToZonedParts(typeof iso === "string" ? new Date(iso) : iso, timeZone);
  return `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
}

export interface MonthAppt {
  id: string;
  start_at: string;
  status: string;
  staff_id: string;
  service_color: string;
}

export interface MonthBlock {
  staff_id: string | null;
  starts_at: string;
  ends_at: string;
}

export interface MonthDay<A extends MonthAppt = MonthAppt> {
  key: DayKey;
  day: number;
  inMonth: boolean;
  /** Not cancelled, in this day (site time). */
  count: number;
  /** Up to 3 distinct service colours, the most frequent first. */
  colors: string[];
  /** The counted appointments, by start time. */
  appts: A[];
  /** The site does not open that weekday, or a site closure covers its hours. */
  closed: boolean;
  /** The one professional in view does not work that day (weekly hours or time off). */
  off: boolean;
}

const WEEKDAY: Weekday[] = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const weekdayOf = (day: DayKey): Weekday => {
  const [y, m, d] = day.split("-").map(Number);
  return WEEKDAY[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
};
const toMin = (hhmm: string) => {
  const [h, mm] = hhmm.split(":").map(Number);
  return h * 60 + mm;
};

/** The day's open span [first start, last end] in local minutes; null = not open. A `{}`
 *  schedule = no hours configured → treated as open all day (nothing to grey). */
function openSpan(hours: WeeklyHours | null | undefined, day: DayKey): [number, number] | null {
  if (!hours || Object.keys(hours).length === 0) return [0, 24 * 60];
  const ranges = hours[weekdayOf(day)] ?? [];
  if (ranges.length === 0) return null;
  return [Math.min(...ranges.map((r) => toMin(r.start))), Math.max(...ranges.map((r) => toMin(r.end)))];
}

/** Does one of `blocks` cover the whole open span of `day`? */
function covered(blocks: MonthBlock[], day: DayKey, span: [number, number], timeZone: string): boolean {
  const [y, m, d] = day.split("-").map(Number);
  const from = zonedPartsToUtc(y, m, d, 0, span[0], timeZone).getTime();
  const to = zonedPartsToUtc(y, m, d, 0, span[1], timeZone).getTime();
  return blocks.some((b) => Date.parse(b.starts_at) <= from && Date.parse(b.ends_at) >= to);
}

export function summariseMonth<A extends MonthAppt>(opts: {
  day: DayKey;
  timeZone: string;
  appointments: A[];
  openingHours?: WeeklyHours | null;
  blocks?: MonthBlock[];
  /** The ONE professional in view (a professional login, or a single filter choice) — their
   *  weekly hours and time off grey the day; null = the whole team (only closures grey). */
  staff?: { id: string; workingHours?: WeeklyHours | null } | null;
}): MonthDay<A>[] {
  const month = monthOf(opts.day);
  const byDay = new Map<DayKey, A[]>();
  for (const a of opts.appointments) {
    if (a.status === "cancelled") continue;
    const k = siteDayOf(a.start_at, opts.timeZone);
    if (!k.startsWith(month)) continue;
    (byDay.get(k) ?? byDay.set(k, []).get(k)!).push(a);
  }
  const blocks = opts.blocks ?? [];
  const siteBlocks = blocks.filter((b) => b.staff_id === null);
  const staffBlocks = opts.staff ? blocks.filter((b) => b.staff_id === opts.staff!.id) : [];
  return calendarDays(month).map(({ key, day, inMonth }) => {
    const appts = (byDay.get(key) ?? []).slice().sort((x, y) => Date.parse(x.start_at) - Date.parse(y.start_at));
    const freq = new Map<string, number>();
    for (const a of appts) freq.set(a.service_color, (freq.get(a.service_color) ?? 0) + 1);
    // Most frequent first; a tie keeps the order of the day (Map insertion = first appearance).
    const colors = [...freq.entries()].sort((x, y) => y[1] - x[1]).slice(0, 3).map(([c]) => c);
    const site = openSpan(opts.openingHours, key);
    const closed = site === null || covered(siteBlocks, key, site, opts.timeZone);
    let off = false;
    if (opts.staff && !closed) {
      const own = opts.staff.workingHours && Object.keys(opts.staff.workingHours).length > 0 ? openSpan(opts.staff.workingHours, key) : site;
      off = own === null || covered(staffBlocks, key, own, opts.timeZone);
    }
    return { key, day, inMonth, count: appts.length, colors, appts, closed, off };
  });
}
