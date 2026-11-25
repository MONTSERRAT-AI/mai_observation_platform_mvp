import { relativeAgeShort } from "@/lib/format";
import { dayShort, fmtTime, siteDayKey } from "@/lib/siteCalendar";

/**
 * The ficha system's ONE set of date/time labels (docs/ux/ficha-system.md §Fechas).
 *
 * Every appointment time is drawn in the SITE's timezone (an appointment happens at a place),
 * on the agenda's own 24-hour clock and deterministic short names («jue 26 nov»), never Intl's
 * locale drift and never an English stamp. Relative ages reuse the product's `relativeAgeShort`
 * («hace 3 d»). Pure: `now` is always passed in, so the server computes every label once and
 * the browser never re-derives one (no hydration mismatch, no clock skew).
 */

const cap = (s: string) => (s ? s.charAt(0).toLocaleUpperCase("es") + s.slice(1) : s);

/** «Jue 26 nov» — with the year only when it is not the current one («Jue 26 nov 2025»). */
export function fichaDay(iso: string, timeZone: string, now: Date): string {
  const day = siteDayKey(iso, timeZone);
  const label = cap(dayShort(day));
  return day.slice(0, 4) === siteDayKey(now, timeZone).slice(0, 4) ? label : `${label} ${day.slice(0, 4)}`;
}

/** «12 nov» — a past date in a sentence (last visit, a note). Year only when not this year. */
export function fichaDate(iso: string, timeZone: string, now: Date): string {
  const day = siteDayKey(iso, timeZone);
  const short = dayShort(day).split(" ").slice(1).join(" ");
  return day.slice(0, 4) === siteDayKey(now, timeZone).slice(0, 4) ? short : `${short} ${day.slice(0, 4)}`;
}

/** «10:00 – 10:45» */
export function fichaTimeRange(startIso: string, endIso: string, timeZone: string): string {
  return `${fmtTime(startIso, timeZone)} – ${fmtTime(endIso, timeZone)}`;
}

/** «45 min», «1 h», «1 h 30 min» */
export function fichaDuration(minutes: number): string {
  const m = Math.max(0, Math.round(minutes));
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  const rest = m % 60;
  return rest ? `${h} h ${rest} min` : `${h} h`;
}

/** «hace 3 d» (the product's relative age). */
export function fichaAgo(iso: string, now: Date): string {
  return relativeAgeShort(iso, now);
}

/** A span as a short amount: «20 min», «5 h», «3 d», «2 sem», «4 meses». */
export function fichaSpan(fromIso: string, now: Date): string {
  const mins = Math.max(0, Math.floor((now.getTime() - Date.parse(fromIso)) / 60000));
  if (mins < 60) return `${Math.max(1, mins)} min`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours} h`;
  const days = Math.floor(hours / 24);
  if (days < 14) return `${days} d`;
  const weeks = Math.floor(days / 7);
  if (weeks < 9) return `${weeks} sem`;
  const months = Math.floor(days / 30);
  return months === 1 ? "1 mes" : `${months} meses`;
}
