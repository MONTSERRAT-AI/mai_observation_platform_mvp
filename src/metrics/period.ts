/**
 * data-2 — THE period resolver. Every results screen (Valor de la automatización, Ventas, Ocupación,
 * the Pipeline summary and Campañas) turns its URL choice into a window HERE, so the same key gives
 * exactly the same [from, to) everywhere (docs/data/metrics.md §1, decision D2):
 *
 *  - Every boundary is a LOCAL midnight in the site's timezone (the client's primary site; Bogotá
 *    for Gallery), never a UTC midnight and never "now − N × 24 h".
 *  - Default = the CURRENT calendar month, whole ([1st, 1st of next month)), compared with the
 *    previous calendar month. A month in progress is flagged (`inProgress`) so a screen never shows a
 *    misleading % against a closed month: it shows the previous month's value instead.
 *  - «Últimos N días» = N full local days ending TODAY and including it; compared with the N days
 *    right before. A week is Monday–Sunday. A custom range is two local dates (both included),
 *    compared with the same number of days right before.
 *  - «Todo» exists only where a screen allows it (the Pipeline board): unbounded, no comparison.
 *
 * PURE: no DB, no React, no clock of its own (`now` is passed in), so every label and boundary is
 * unit-testable (test/unit/metricsPeriod.test.ts).
 */
import { utcToZonedParts, zonedPartsToUtc } from '../scheduling/timezone.js';

export const MESES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
export const MES_ABBR = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];

const DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MONTH_RE = /^(\d{4})-(\d{2})$/;
const ROLLING: Record<string, number> = { last_7: 7, last_30: 30, last_90: 90 };
/** The longest custom range any screen accepts (a year and a day, for a leap year). */
export const PERIOD_MAX_CUSTOM_DAYS = 366;
/** Leads opened within this many days can still advance (the Pipeline's «en curso» note). */
export const PERIOD_SETTLING_DAYS = 14;

export type PeriodKind = 'day' | 'month' | 'week' | 'rolling' | 'custom' | 'all';

/** A resolved window: local days (both included) + the UTC instants [fromIso, toIso). */
export interface PeriodWindow {
  fromDay: string;
  toDay: string;
  days: number;
  fromIso: string;
  toIso: string;
  /** «Nov 2026» · «Últimos 30 días» · «3–9 nov» — the short name. */
  label: string;
  /** «1 – 30 nov 2026» — the exact days, always. */
  rangeLabel: string;
}

export interface MetricsPeriod {
  /** The canonical URL value: "today" | "this_month" |"last_month" | "YYYY-MM" | "this_week" | "last_7|30|90" | "custom" | "all". */
  key: string;
  kind: PeriodKind;
  /** Null only for «Todo». */
  window: PeriodWindow | null;
  /** The window it is compared with (previous calendar month / previous N days). Null for «Todo». */
  compare: PeriodWindow | null;
  /** The window reaches past now: its numbers still move. */
  inProgress: boolean;
  /** «Nov 2026» / «Todo». */
  label: string;
  /** «Nov 2026 vs Oct 2026» / «Dic 2026 (en curso) vs Nov 2026» / «Todo». */
  compareLine: string;
  /** Phrases for card lines: «de noviembre» / «en noviembre» (year added when not the current one). */
  ofPhrase: string;
  inPhrase: string;
  /** Echoed back for the custom inputs (YYYY-MM-DD) or "". */
  customFrom: string;
  customTo: string;
  /** Set when the requested key was invalid and the default was used instead. */
  fellBack: boolean;
}

export interface PeriodOption {
  key: string;
  label: string;
  group: 'preset' | 'month';
}

const pad2 = (n: number) => String(n).padStart(2, '0');
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** "YYYY-MM-DD" + n calendar days (pure calendar math, no timezone involved). */
export function addDays(day: string, n: number): string {
  const m = DAY_RE.exec(day);
  if (!m) throw new Error(`invalid day ${day}`);
  return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + n)).toISOString().slice(0, 10);
}

export function isValidDay(day: unknown): day is string {
  if (typeof day !== 'string' || !DAY_RE.test(day)) return false;
  return addDays(day, 0) === day; // rejects 2026-02-30
}

export function daysBetweenInclusive(fromDay: string, toDay: string): number {
  return Math.round((Date.parse(`${toDay}T00:00:00Z`) - Date.parse(`${fromDay}T00:00:00Z`)) / 86_400_000) + 1;
}

/** The local calendar day of an instant in `tz`. */
export function localToday(now: Date, tz: string): string {
  const p = utcToZonedParts(now, tz);
  return `${p.year}-${pad2(p.month)}-${pad2(p.day)}`;
}

/** Local midnight (00:00 in `tz`) of a calendar day, as a UTC instant. */
export function localMidnightUtc(day: string, tz: string): Date {
  const m = DAY_RE.exec(day);
  if (!m) throw new Error(`invalid day ${day}`);
  return zonedPartsToUtc(Number(m[1]), Number(m[2]), Number(m[3]), 0, 0, tz);
}

/** ISO weekday: 1 = Monday … 7 = Sunday. */
function isoWeekday(day: string): number {
  const wd = new Date(`${day}T12:00:00Z`).getUTCDay();
  return wd === 0 ? 7 : wd;
}

function lastDayOfMonth(y: number, m: number): string {
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10); // m is 1-based → day 0 of next month
}

const ymd = (day: string) => day.split('-').map(Number) as [number, number, number];

/** «Nov 2026». The year is always shown: «Nov 2026 vs Oct 2026» must read the same in any month. */
export function monthShortLabel(y: number, m: number): string {
  return `${cap(MES_ABBR[m - 1])} ${y}`;
}

/** «1 – 30 nov 2026», «27 oct – 2 nov 2026», «20 dic 2025 – 18 ene 2026», «3 dic 2026». */
export function rangeLabel(fromDay: string, toDay: string): string {
  const [fy, fm, fd] = ymd(fromDay);
  const [ty, tm, td] = ymd(toDay);
  if (fromDay === toDay) return `${td} ${MES_ABBR[tm - 1]} ${ty}`;
  if (fy !== ty) return `${fd} ${MES_ABBR[fm - 1]} ${fy} – ${td} ${MES_ABBR[tm - 1]} ${ty}`;
  if (fm === tm) return `${fd} – ${td} ${MES_ABBR[tm - 1]} ${ty}`;
  return `${fd} ${MES_ABBR[fm - 1]} – ${td} ${MES_ABBR[tm - 1]} ${ty}`;
}

/** «3–9 nov», «27 oct – 2 nov», with the year when it is not `curYear`. */
function shortRange(fromDay: string, toDay: string, curYear: number): string {
  const [fy, fm, fd] = ymd(fromDay);
  const [ty, tm, td] = ymd(toDay);
  const yr = (y: number) => (y !== curYear ? ` ${y}` : '');
  if (fromDay === toDay) return `${td} ${MES_ABBR[tm - 1]}${yr(ty)}`;
  if (fy !== ty) return `${fd} ${MES_ABBR[fm - 1]} ${fy} – ${td} ${MES_ABBR[tm - 1]} ${ty}`;
  if (fm === tm) return `${fd}–${td} ${MES_ABBR[tm - 1]}${yr(ty)}`;
  return `${fd} ${MES_ABBR[fm - 1]} – ${td} ${MES_ABBR[tm - 1]}${yr(ty)}`;
}

function windowOf(fromDay: string, toDay: string, tz: string, label: string): PeriodWindow {
  return {
    fromDay,
    toDay,
    days: daysBetweenInclusive(fromDay, toDay),
    fromIso: localMidnightUtc(fromDay, tz).toISOString(),
    toIso: localMidnightUtc(addDays(toDay, 1), tz).toISOString(),
    label,
    rangeLabel: rangeLabel(fromDay, toDay),
  };
}

function monthWindow(y: number, m: number, tz: string): PeriodWindow {
  return windowOf(`${y}-${pad2(m)}-01`, lastDayOfMonth(y, m), tz, monthShortLabel(y, m));
}

export interface ResolveOptions {
  /** Offer and accept «Todo» (only the Pipeline board does). */
  allowAll?: boolean;
  /** The key used when the URL has none (or an invalid one). Default "this_month". */
  defaultKey?: string;
  /** A custom range may not end after today (screens that only measure the past). */
  customNotAfterToday?: boolean;
  /** The longest custom range this screen accepts. Default PERIOD_MAX_CUSTOM_DAYS. */
  maxCustomDays?: number;
}

/** Why a custom range is not acceptable, or null. Shared by the resolver and the client's form. */
export function customRangeError(from: string, to: string, today: string, opts: ResolveOptions = {}): string | null {
  if (!isValidDay(from) || !isValidDay(to)) return 'Elige dos fechas válidas.';
  if (from > to) return 'La fecha inicial debe ser anterior a la final.';
  if (opts.customNotAfterToday && to > today) return 'El periodo no puede terminar después de hoy.';
  const max = opts.maxCustomDays ?? PERIOD_MAX_CUSTOM_DAYS;
  if (daysBetweenInclusive(from, to) > max) return `El periodo puede tener como máximo ${max} días.`;
  if (from < addDays(today, -1100)) return 'El periodo no puede empezar hace más de tres años.';
  return null;
}

/**
 * Resolve a period from untrusted URL params. Unknown / invalid input → the screen's default
 * (`fellBack` says so). All boundaries are local midnights in `tz`.
 */
export function resolveMetricsPeriod(
  params: { period?: string | null; from?: string | null; to?: string | null },
  now: Date,
  tz: string,
  opts: ResolveOptions = {},
): MetricsPeriod {
  const defaultKey = opts.defaultKey ?? 'this_month';
  const raw = (params.period ?? '').trim();
  const r = tryResolve(raw || defaultKey, params, now, tz, opts);
  if (r) return { ...r, fellBack: false };
  const d = tryResolve(defaultKey, {}, now, tz, opts) ?? tryResolve('this_month', {}, now, tz, opts)!;
  return { ...d, fellBack: raw !== '' };
}

function tryResolve(
  key: string,
  params: { from?: string | null; to?: string | null },
  now: Date,
  tz: string,
  opts: ResolveOptions,
): Omit<MetricsPeriod, 'fellBack'> | null {
  const today = localToday(now, tz);
  const [cy, cm] = ymd(today);
  const nowMs = now.getTime();
  const done = (k: string, kind: PeriodKind, w: PeriodWindow, c: PeriodWindow, phrases: { of: string; in: string }, custom = { from: '', to: '' }) => {
    const inProgress = Date.parse(w.toIso) > nowMs;
    return {
      key: k,
      kind,
      window: w,
      compare: c,
      inProgress,
      label: w.label,
      compareLine: `${w.label}${inProgress && kind !== 'rolling' ? ' (en curso)' : ''} vs ${c.label}`,
      ofPhrase: phrases.of,
      inPhrase: phrases.in,
      customFrom: custom.from,
      customTo: custom.to,
    };
  };
  const monthPhrases = (y: number, m: number) => {
    const name = MESES[m - 1] + (y !== cy ? ` de ${y}` : '');
    return { of: `de ${name}`, in: `en ${name}` };
  };

  if (key === 'all') {
    if (!opts.allowAll) return null;
    return { key, kind: 'all', window: null, compare: null, inProgress: true, label: 'Todo', compareLine: 'Todo', ofPhrase: 'de todo el historial', inPhrase: 'en todo el historial', customFrom: '', customTo: '' };
  }

  if (key === 'this_month' || key === 'last_month' || MONTH_RE.test(key)) {
    let y = cy;
    let m = cm;
    if (key === 'last_month') [y, m] = m === 1 ? [y - 1, 12] : [y, m - 1];
    else if (key !== 'this_month') {
      [y, m] = key.split('-').map(Number) as [number, number];
      if (m < 1 || m > 12 || y < 2000 || y > 2100) return null;
    }
    const [py, pm] = m === 1 ? [y - 1, 12] : [y, m - 1];
    return done(key, 'month', monthWindow(y, m, tz), monthWindow(py, pm, tz), monthPhrases(y, m));
  }

  // fase-4: «Hoy» — today's local day, compared with yesterday (the previous equivalent period).
  if (key === 'today') {
    const yesterday = addDays(today, -1);
    return done(key, 'day', windowOf(today, today, tz, 'Hoy'), windowOf(yesterday, yesterday, tz, 'Ayer'), { of: 'de hoy', in: 'hoy' });
  }

  if (key === 'this_week') {
    const mon = addDays(today, 1 - isoWeekday(today));
    const prevMon = addDays(mon, -7);
    const w = windowOf(mon, addDays(mon, 6), tz, 'Esta semana');
    const c = windowOf(prevMon, addDays(prevMon, 6), tz, shortRange(prevMon, addDays(prevMon, 6), cy));
    return done(key, 'week', w, c, { of: 'de esta semana', in: 'esta semana' });
  }

  if (key in ROLLING) {
    const n = ROLLING[key];
    const fromDay = addDays(today, -(n - 1));
    const prevFrom = addDays(fromDay, -n);
    const w = windowOf(fromDay, today, tz, `Últimos ${n} días`);
    const c = windowOf(prevFrom, addDays(fromDay, -1), tz, `${n} días anteriores`);
    return done(key, 'rolling', w, c, { of: `de los últimos ${n} días`, in: `en los últimos ${n} días` });
  }

  if (key === 'custom') {
    const from = params.from ?? '';
    const to = params.to ?? '';
    if (customRangeError(from, to, today, opts)) return null;
    const n = daysBetweenInclusive(from, to);
    const prevFrom = addDays(from, -n);
    const label = shortRange(from, to, cy);
    const w = windowOf(from, to, tz, label);
    const c = windowOf(prevFrom, addDays(from, -1), tz, shortRange(prevFrom, addDays(from, -1), cy));
    return done(key, 'custom', w, c, { of: `del ${label}`, in: `del ${label}` }, { from, to });
  }

  return null;
}

/** The fixed presets, in menu order. Static + pure → the client builds the menu without a round-trip. */
export function periodPresetOptions(opts: { allowAll?: boolean } = {}): PeriodOption[] {
  return [
    { key: 'this_month', label: 'Este mes', group: 'preset' as const },
    { key: 'last_month', label: 'Mes pasado', group: 'preset' as const },
    { key: 'this_week', label: 'Esta semana', group: 'preset' as const },
    { key: 'last_7', label: 'Últimos 7 días', group: 'preset' as const },
    { key: 'last_30', label: 'Últimos 30 días', group: 'preset' as const },
    { key: 'last_90', label: 'Últimos 90 días', group: 'preset' as const },
    ...(opts.allowAll ? [{ key: 'all', label: 'Todo', group: 'preset' as const }] : []),
  ];
}

/**
 * fase-1 A — the period MENU of the shared filter bar (docs/ux/filters.md): the presets people use;
 * every month is one ‹ › step away, so the months are not listed. The resolver still accepts every
 * key above (old links keep working).
 */
export function periodMenuOptions(opts: { allowAll?: boolean } = {}): PeriodOption[] {
  const keep = new Set(['this_month', 'last_month', 'last_7', 'last_30', 'all']);
  return periodPresetOptions(opts).filter((o) => keep.has(o.key));
}

/**
 * fase-4 — the period menu of the professional's dashboard («Mi rendimiento», «Rendimiento por
 * profesional»): a barber thinks in today, this week and this month (docs/ux/filters.md). Same
 * resolver, same keys; only the menu differs.
 */
export function professionalPeriodMenuOptions(): PeriodOption[] {
  // «Hoy» is offered only here; the shared presets (every other screen's menu) stay as they were.
  const all = [{ key: 'today', label: 'Hoy', group: 'preset' as const }, ...periodPresetOptions()];
  return ['today', 'this_week', 'this_month', 'last_month'].map((k) => all.find((o) => o.key === k)!);
}

/**
 * fase-5 — the period menu of Ocupación: a month (its calendar), a week (one row), the last 30 days
 * and Personalizado. Same resolver, same keys; ‹ › step by the period's own length.
 */
export function occupancyPeriodMenuOptions(): PeriodOption[] {
  const all = periodPresetOptions();
  return ['this_month', 'last_month', 'this_week', 'last_30'].map((k) => all.find((o) => o.key === k)!);
}

const WEEKDAY_NAMES =['lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado', 'domingo'];

/**
 * fase-4b — «Mi día»: today's local day, compared with the SAME WEEKDAY one week before (a Friday
 * with the previous Friday; a barber's days are not alike, yesterday is no reference). Not a menu
 * option: «Mi día» is always today. Today is in progress until midnight, so the comparison is shown
 * as a reference figure, never as a percentage (§1.3).
 */
export function myDayPeriod(now: Date, tz: string): MetricsPeriod {
  const today = localToday(now, tz);
  const prev = addDays(today, -7);
  const w = windowOf(today, today, tz, 'Hoy');
  const c = windowOf(prev, prev, tz, `El ${WEEKDAY_NAMES[isoWeekday(prev) - 1]} pasado`);
  const inProgress = Date.parse(w.toIso) > now.getTime();
  return {
    key: 'today',
    kind: 'day',
    window: w,
    compare: c,
    inProgress,
    label: 'Hoy',
    compareLine: `Hoy${inProgress ? ' (en curso)' : ''} vs ${c.label.toLowerCase()}`,
    ofPhrase: 'de hoy',
    inPhrase: 'hoy',
    customFrom: '',
    customTo: '',
    fellBack: false,
  };
}

/**
 * The month options: the current month back to the first month with data (never stopping short of
 * the previous month, which is always offered), most recent first. Months are local to `tz`.
 */
export function periodMonthOptions(earliest: Date | null, now: Date, tz: string): PeriodOption[] {
  const [cy, cm] = ymd(localToday(now, tz));
  const key = (y: number, m: number) => `${y}-${pad2(m)}`;
  const floor = cm === 1 ? key(cy - 1, 12) : key(cy, cm - 1);
  const e = earliest ? localToday(earliest, tz).slice(0, 7) : floor;
  const stop = e < floor ? e : floor;
  const out: PeriodOption[] = [];
  let y = cy;
  let m = cm;
  for (let i = 0; i < 48; i++) {
    const k = key(y, m);
    out.push({ key: k, label: monthShortLabel(y, m), group: 'month' });
    if (k <= stop) break;
    m -= 1;
    if (m === 0) {
      m = 12;
      y -= 1;
    }
  }
  return out;
}

/** The URL params that select this period (what a link to the same window carries). */
export function periodSearchParams(p: Pick<MetricsPeriod, 'key' | 'customFrom' | 'customTo'>): Record<string, string> {
  return p.key === 'custom' ? { period: 'custom', from: p.customFrom, to: p.customTo } : { period: p.key };
}
