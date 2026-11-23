import { utcToZonedParts } from '../scheduling/timezone.js';

/**
 * Time formatting for outbound payloads — done HERE, server-side, in the SITE's timezone, so a
 * receiving app never does timezone arithmetic (the lesson the bot already taught us). Built from
 * the one tz system (src/scheduling/timezone.ts utcToZonedParts), deterministic (no Intl locale
 * data quirks such as narrow no-break spaces), Spanish.
 *
 *   isoWithOffset   2026-11-14T15:00:00-05:00
 *   localDate       viernes 14 de noviembre
 *   localTime       3:00 p. m.   (12:00 p. m. = noon, 12:00 a. m. = midnight)
 *   localText       viernes 14 de noviembre a las 3:00 p. m.   ("a la 1:…" for one o'clock)
 */

const WEEKDAY_ES: Record<string, string> = {
  sun: 'domingo',
  mon: 'lunes',
  tue: 'martes',
  wed: 'miércoles',
  thu: 'jueves',
  fri: 'viernes',
  sat: 'sábado',
};

const MONTH_ES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];

const pad = (n: number) => String(n).padStart(2, '0');

/** ISO 8601 with the site's UTC offset at that instant (DST-correct). Seconds kept; ms dropped. */
export function isoWithOffset(date: Date, timeZone: string): string {
  const p = utcToZonedParts(date, timeZone);
  const seconds = date.getUTCSeconds();
  const wallAsUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, seconds);
  const truncated = Math.floor(date.getTime() / 1000) * 1000;
  const offsetMin = Math.round((wallAsUtc - truncated) / 60_000);
  const sign = offsetMin < 0 ? '-' : '+';
  const abs = Math.abs(offsetMin);
  return `${p.year}-${pad(p.month)}-${pad(p.day)}T${pad(p.hour)}:${pad(p.minute)}:${pad(seconds)}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

export function localDate(date: Date, timeZone: string): string {
  const p = utcToZonedParts(date, timeZone);
  return `${WEEKDAY_ES[p.weekday]} ${p.day} de ${MONTH_ES[p.month - 1]}`;
}

function hour12(hour: number): number {
  return hour % 12 === 0 ? 12 : hour % 12;
}

export function localTime(date: Date, timeZone: string): string {
  const p = utcToZonedParts(date, timeZone);
  return `${hour12(p.hour)}:${pad(p.minute)} ${p.hour < 12 ? 'a. m.' : 'p. m.'}`;
}

/**
 * wa-2 — the time a CUSTOMER reads in a WhatsApp message: "3:30 p.m." (12 h, «a.m.»/«p.m.» without
 * inner space; 12:00 p.m. = noon, 12:00 a.m. = midnight). A separate field key from localTime's
 * "3:30 p. m." so no saved trigger changes what it sends.
 */
export function localTime12h(date: Date, timeZone: string): string {
  const p = utcToZonedParts(date, timeZone);
  return `${hour12(p.hour)}:${pad(p.minute)} ${p.hour < 12 ? 'a.m.' : 'p.m.'}`;
}

export function localText(date: Date, timeZone: string): string {
  const p = utcToZonedParts(date, timeZone);
  return `${localDate(date, timeZone)} ${hour12(p.hour) === 1 ? 'a la' : 'a las'} ${localTime(date, timeZone)}`;
}

const WEEKDAY_SHORT_ES: Record<string, string> = { sun: 'dom', mon: 'lun', tue: 'mar', wed: 'mié', thu: 'jue', fri: 'vie', sat: 'sáb' };
const MONTH_SHORT_ES = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];

/** Compact "vie 20 nov, 2:30 p. m." (hooks-3 upcoming-send labels). */
export function localShortDateTime(date: Date, timeZone: string): string {
  const p = utcToZonedParts(date, timeZone);
  return `${WEEKDAY_SHORT_ES[p.weekday]} ${p.day} ${MONTH_SHORT_ES[p.month - 1]}, ${localTime(date, timeZone)}`;
}
