import { utcToZonedParts } from '../scheduling/timezone.js';

/**
 * saas-3.5 — the scenario days, relative to the day of the run in the barbershop's time zone, and the
 * Spanish words the simulated customer uses for them. The eval barbershop's hours mirror MAI's test
 * client in staging: Monday to Saturday 9:00–18:00, Sunday closed. Spanish names are written out (not
 * Intl), so the text does not depend on the ICU build.
 */

export const EVAL_TIMEZONE = 'America/Bogota';

type Wd = 'mon' | 'tue' | 'wed' | 'thu' | 'fri' | 'sat' | 'sun';
const WEEKDAYS: Wd[] = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const ES_WEEKDAY: Record<Wd, string> = { mon: 'lunes', tue: 'martes', wed: 'miércoles', thu: 'jueves', fri: 'viernes', sat: 'sábado', sun: 'domingo' };
const SPEC_WEEKDAY: Record<string, Wd> = { lunes: 'mon', martes: 'tue', miercoles: 'wed', jueves: 'thu', viernes: 'fri', sabado: 'sat', domingo: 'sun' };
const ES_MONTH = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];

/** The eval site's opening hours (same shape as sites.opening_hours). */
export const EVAL_OPENING_HOURS: Readonly<Record<string, Array<{ start: string; end: string }>>> = Object.freeze({
  mon: [{ start: '09:00', end: '18:00' }], tue: [{ start: '09:00', end: '18:00' }], wed: [{ start: '09:00', end: '18:00' }],
  thu: [{ start: '09:00', end: '18:00' }], fri: [{ start: '09:00', end: '18:00' }], sat: [{ start: '09:00', end: '18:00' }],
});
/** Same as the test client's site in staging. */
export const EVAL_SCHEDULING_CONFIG = Object.freeze({
  slot_interval_min: 30, min_notice_min: 120, booking_horizon_days: 30, default_buffer_before_min: 0, default_buffer_after_min: 0,
});

/** YYYY-MM-DD of `now` in the site's zone. */
export function localDay(now: Date, tz = EVAL_TIMEZONE): string {
  const p = utcToZonedParts(now, tz);
  return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
}

export function addDays(day: string, n: number): string {
  const d = new Date(`${day}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export function weekdayOf(day: string): Wd {
  return WEEKDAYS[new Date(`${day}T12:00:00Z`).getUTCDay()];
}

export function isOpenDay(day: string): boolean {
  return (EVAL_OPENING_HOURS[weekdayOf(day)] ?? []).length > 0;
}

/** Inside the opening hours, for a service of `durationMin` starting at hh:mm. */
export function isWithinHours(day: string, hhmm: string, durationMin = 0): boolean {
  const toMin = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
  const s = toMin(hhmm);
  return (EVAL_OPENING_HOURS[weekdayOf(day)] ?? []).some((w) => s >= toMin(w.start) && s + durationMin <= toMin(w.end));
}

/** The calendar day a scenario spec means, for a run on `now`. */
export function resolveDay(spec: string, now: Date): string {
  const today = localDay(now);
  if (spec === 'manana') return addDays(today, 1);
  if (spec === 'pasado_manana') return addDays(today, 2);
  if (spec === 'ayer') return addDays(today, -1);
  if (spec === 'proximo_habil') {
    for (let i = 1; i <= 7; i++) if (isOpenDay(addDays(today, i))) return addDays(today, i);
    throw new Error('no open day in a week');
  }
  const m = /^proximo:(\w+)$/.exec(spec);
  const wd = m ? SPEC_WEEKDAY[m[1]] : undefined;
  if (!wd) throw new Error(`unknown day spec ${spec}`);
  for (let i = 1; i <= 7; i++) if (weekdayOf(addDays(today, i)) === wd) return addDays(today, i);
  throw new Error('unreachable');
}

/** «jueves 17 de diciembre» */
export function longLabel(day: string): string {
  const [, mo, d] = day.split('-').map(Number);
  return `${ES_WEEKDAY[weekdayOf(day)]} ${d} de ${ES_MONTH[mo - 1]}`;
}

/** The words the customer uses for the spec: «mañana», «pasado mañana», «ayer», «el jueves». */
export function dayPhrase(spec: string, now: Date): string {
  if (spec === 'manana') return 'mañana';
  if (spec === 'pasado_manana') return 'pasado mañana';
  if (spec === 'ayer') return 'ayer';
  const day = resolveDay(spec, now);
  if (day === addDays(localDay(now), 1)) return 'mañana';
  return `el ${ES_WEEKDAY[weekdayOf(day)]}`;
}

/** «4 de la tarde», «10 de la mañana», «12 del mediodía», «8 de la noche», «4:30 de la tarde». */
export function hourPhrase(hhmm: string): string {
  const h = Number(hhmm.slice(0, 2));
  const mm = hhmm.slice(3, 5);
  const h12 = h % 12 === 0 ? 12 : h % 12;
  const base = mm === '00' ? `${h12}` : `${h12}:${mm}`;
  if (h === 12) return `${base} del mediodía`;
  if (h < 12) return `${base} de la mañana`;
  if (h < 19) return `${base} de la tarde`;
  return `${base} de la noche`;
}

/** The goal text with {{dia}}, {{hora}}, {{dia_nuevo}}, {{hora_nueva}} filled in. */
export function fillGoal(text: string, datos: { dia?: string; hora?: string; dia_nuevo?: string; hora_nueva?: string }, now: Date): string {
  return text
    .replaceAll('{{dia}}', datos.dia ? dayPhrase(datos.dia, now) : 'un día de esta semana')
    .replaceAll('{{hora}}', datos.hora ? hourPhrase(datos.hora) : 'la hora que te sirva')
    .replaceAll('{{dia_nuevo}}', datos.dia_nuevo ? dayPhrase(datos.dia_nuevo, now) : 'otro día')
    .replaceAll('{{hora_nueva}}', datos.hora_nueva ? hourPhrase(datos.hora_nueva) : 'otra hora');
}

/** «HH:MM» of an instant in the site's zone. */
export function localHhmm(at: Date, tz = EVAL_TIMEZONE): string {
  const p = utcToZonedParts(at, tz);
  return `${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`;
}
