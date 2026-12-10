/**
 * saas-3.3 — the parts of the prompt that change on every turn, rendered EXACTLY the way Gallery's
 * n8n workflow renders them today (node «AI Agent», system message), so the assembled prompt is
 * identical character by character:
 *
 *   - «Ahora en Bogotá: …»  ← $now.setZone(tz).setLocale('es').toFormat("cccc d 'de' LLLL 'de' yyyy, h:mm a")
 *   - the 8-day calendar     ← Array.from({length: 8}, …) with HOY / MAÑANA and toFormat('yyyy-MM-dd')
 *   - the hours block        ← the IIFE that reads node «Datos de la sede» (GET /api/scheduling/v1/sites)
 *
 * n8n formats with Luxon in Spanish. MAI does not depend on Luxon, and the names Intl prints change
 * with the runtime's ICU (n8n prints «p. m.» with a plain space; Node 22's ICU prints a narrow
 * no-break space). So the Spanish weekday, month and meridiem texts are fixed here, exactly as the
 * prompts stored in production show them, and the same input always gives the same prompt on any
 * runtime. Only the local date and time come from Intl (numbers). Pure, no I/O.
 */

/** The response of GET /api/scheduling/v1/sites (or the engine's equivalent), as n8n reads it. */
export interface SitesPayload {
  sites?: unknown;
  closures_window_days?: unknown;
}

interface LocalDate {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
}

function localParts(now: Date, timeZone: string): LocalDate {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone, year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', hourCycle: 'h23',
  }).formatToParts(now);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  return { year: get('year'), month: get('month'), day: get('day'), hour: get('hour') % 24, minute: get('minute') };
}

/** A local calendar date as a UTC instant at noon, so its UTC fields are that date. */
const civil = (y: number, m: number, d: number) => new Date(Date.UTC(y, m - 1, d, 12));

/** Luxon's Spanish names (cccc, LLLL) and meridiems (a), as n8n renders them for Gallery today. */
const WEEKDAY_ES = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'] as const;
const MONTH_ES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'] as const;
const MERIDIEM_ES = ['a. m.', 'p. m.'] as const;

const weekdayEs = (d: Date) => WEEKDAY_ES[d.getUTCDay()];
const monthEs = (d: Date) => MONTH_ES[d.getUTCMonth()];

const pad = (n: number, w: number) => String(n).padStart(w, '0');

/** «martes 9 de diciembre de 2026, 9:14 p. m.» in the site's time zone. */
export function nowLabel(now: Date, timeZone: string): string {
  const p = localParts(now, timeZone);
  const date = civil(p.year, p.month, p.day);
  const h12 = p.hour % 12 === 0 ? 12 : p.hour % 12;
  return `${weekdayEs(date)} ${p.day} de ${monthEs(date)} de ${pad(p.year, 4)}, ${h12}:${pad(p.minute, 2)} ${MERIDIEM_ES[p.hour < 12 ? 0 : 1]}`;
}

/** The 8 lines «HOY = martes 2026-12-09», «MAÑANA = miércoles 2026-12-10», «jueves 2026-12-11»… */
export function calendarLines(now: Date, timeZone: string): string {
  const p = localParts(now, timeZone);
  return Array.from({ length: 8 }, (_, i) => {
    const d = civil(p.year, p.month, p.day + i);
    const ymd = `${pad(d.getUTCFullYear(), 4)}-${pad(d.getUTCMonth() + 1, 2)}-${pad(d.getUTCDate(), 2)}`;
    return (i === 0 ? 'HOY = ' : i === 1 ? 'MAÑANA = ' : '') + weekdayEs(d) + ' ' + ymd;
  }).join('\n');
}

/** How the time zone is named in «Ahora en …». */
export function zoneLabel(timeZone: string): string {
  const known: Record<string, string> = { 'America/Bogota': 'Bogotá' };
  return known[timeZone] ?? (timeZone.split('/').pop() ?? timeZone).replace(/_/g, ' ');
}

/**
 * The hours block, ported line by line from the n8n expression (including its fallbacks). `siteId`
 * is the conversation's site: n8n hard-coded Gallery's; the engine passes the resolved one.
 */
export function hoursBlock(payload: SitesPayload | null | undefined, siteId: string | null): string {
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const r: any = payload || {};
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const list: any[] = Array.isArray(r.sites) ? r.sites : [];
    const s = list.find((x) => x.id === siteId) || list[0];
    if (!s || !Array.isArray(s.hours)) return 'Horario no disponible en este momento.';
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const h = s.hours.length ? s.hours.map((x: any) => x.days + ': ' + x.hours).join('\n') : 'Sin horario configurado.';
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const c = (Array.isArray(s.upcoming_closures) ? s.upcoming_closures : []).map((x: any) => '- ' + x.customer_message).join('\n');
    return 'Horario semanal:\n' + h + '\nCierres de los próximos ' + (r.closures_window_days || 14) + ' días:' + (c ? '\n' + c : ' ninguno registrado.');
  } catch {
    return 'Horario no disponible en este momento.';
  }
}
