/**
 * The period every results screen shows (Pipeline, Campañas, Ventas, Ocupación, Valor de la
 * automatización). data-2 / D2: there is ONE resolver — `resolveMetricsPeriod` in
 * src/metrics/period.ts — and this file only adds the presentation fields the shared control and the
 * Pipeline's cohort strip need. No window is computed here.
 *
 *  - default: the current calendar month (site timezone), compared with the previous calendar month;
 *  - «Últimos N días»: N full local days ending today, compared with the N days before;
 *  - «Todo»: only on the Pipeline board (`allowAll`).
 */
import {
  PERIOD_SETTLING_DAYS,
  periodMonthOptions,
  periodPresetOptions as sharedPresets,
  resolveMetricsPeriod,
  type MetricsPeriod,
  type PeriodOption,
  type ResolveOptions,
} from "@worker/metrics/period.js";

export { PERIOD_SETTLING_DAYS, periodMonthOptions };
export type { PeriodOption, ResolveOptions };

const DAY_MS = 86_400_000;

/**
 * The cohort strip's settling badge:
 *  - "en_curso": the window reaches past now — its sales are still active, the %s will rise;
 *  - "incluye_recientes": a closed window whose tail falls inside the settling days;
 *  - null: a fully settled past window.
 */
export type PeriodBadge = "en_curso" | "incluye_recientes" | null;

export interface Period extends MetricsPeriod {
  /** The window as instants [fromIso, toIso); both absent only for «Todo». */
  fromIso?: string;
  toIso?: string;
  /** The control's trigger text («Nov 2026» / «Últimos 30 días» / «Todo»). */
  controlLabel: string;
  /** The Pipeline strip's title: «Ventas que entraron en noviembre». */
  cohortTitle: string;
  badge: PeriodBadge;
}

function badgeFor(toIso: string | undefined, nowMs: number): PeriodBadge {
  if (!toIso) return "en_curso";
  const toMs = Date.parse(toIso);
  if (toMs > nowMs) return "en_curso";
  if (toMs > nowMs - PERIOD_SETTLING_DAYS * DAY_MS) return "incluye_recientes";
  return null;
}

/** Resolve the URL params with THE shared resolver and add the presentation fields. */
export function resolvePeriod(
  params: { period?: string | null; from?: string | null; to?: string | null },
  now: Date,
  tz: string,
  opts: ResolveOptions = {},
): Period {
  const p = resolveMetricsPeriod(params, now, tz, opts);
  const fromIso = p.window?.fromIso;
  const toIso = p.window?.toIso;
  return {
    ...p,
    fromIso,
    toIso,
    controlLabel: p.label,
    cohortTitle: p.key === "all" ? "Todas las ventas" : `Ventas que entraron ${p.inPhrase}`,
    badge: badgeFor(toIso, now.getTime()),
  };
}

/** The menu presets (static + pure → the client builds the menu without a round-trip). */
export function periodPresetOptions(opts: { allowAll?: boolean } = {}): PeriodOption[] {
  return sharedPresets(opts);
}
