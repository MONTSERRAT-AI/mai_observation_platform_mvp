/**
 * JP-9b §1 — the ONE period control. A single choice ("Entraron: …") drives the WHOLE page from one
 * shared, URL-synced state: the board/list (opportunities OPENED in the period), the cohort strip
 * (that same group's funnel), the tab counts and the column totals. It replaces the two period
 * controls that didn't talk to each other (the strip's cohort month selector + the board's
 * "Abierta desde/hasta" buried in "Más filtros").
 *
 * This module is PURE (no React, no DB, no `Date.now()` of its own — the clock is passed in), so
 * the window, the labels, the strip title and the "en curso" rule are all unit-testable.
 */

/** How recent a period can be before its conversions are still "settling": leads opened within this
 *  many days can still advance, so the funnel %s will rise. A window that reaches this near the
 *  present is flagged in the strip. One place to tune. */
export const PERIOD_SETTLING_DAYS = 14;

const MESES = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"];
const MES_ABBR = ["ene", "feb", "mar", "abr", "may", "jun", "jul", "ago", "sep", "oct", "nov", "dic"];
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const MONTH_RE = /^\d{4}-\d{2}$/;
const DAY_MS = 86_400_000;

const utc = (y: number, m0: number, d: number) => new Date(Date.UTC(y, m0, d));
const iso = (d: Date) => d.toISOString();
const pad2 = (n: number) => String(n).padStart(2, "0");
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const monthKey = (y: number, m0: number) => `${y}-${pad2(m0 + 1)}`;

/**
 * The strip's settling badge:
 *  - "en_curso": the window is open toward now (Todo / Este mes / Últimos N días / the current month) —
 *    its leads are still active, so the %s will rise.
 *  - "incluye_recientes": a past-dated window whose tail merely falls inside the settling days
 *    (e.g. "octubre" seen in early November) — a softer note, never "en curso" on a closed period.
 *  - null: a fully settled past window.
 */
export type PeriodBadge = "en_curso" | "incluye_recientes" | null;

export interface Period {
  /** The canonical URL value: "all" | "this_month" | "last_month" | "last_7|30|90" | "YYYY-MM" | "custom". */
  key: string;
  /** Opened-in window [fromIso, toIso). Either side omitted = unbounded (Todo has neither; rolling
   *  windows open toward now have no upper bound). */
  fromIso?: string;
  toIso?: string;
  /** Short label for the control + chip: "Todo" / "Este mes" / "Noviembre" / "1–9 nov". */
  label: string;
  /** The control's full label: "Entraron: Todo". */
  controlLabel: string;
  /** The cohort strip's title, matched to the period: "Todos los leads" / "Leads de noviembre" /
   *  "Leads del 1 al 9 nov". */
  cohortTitle: string;
  badge: PeriodBadge;
  /** Echoed back for the custom range inputs (YYYY-MM-DD) or "". */
  customFrom: string;
  customTo: string;
}

export interface PeriodOption {
  key: string;
  label: string;
  group: "preset" | "month";
}

function badgeFor(toMs: number | null, nowMs: number): PeriodBadge {
  if (toMs === null) return "en_curso"; // open toward now
  if (toMs > nowMs) return "en_curso"; // ends in the future (the current month)
  if (toMs > nowMs - PERIOD_SETTLING_DAYS * DAY_MS) return "incluye_recientes"; // tail within settling days
  return null;
}

function monthLabel(m0: number, y: number, curY: number): string {
  return cap(MESES[m0]) + (y !== curY ? ` ${y}` : "");
}

function customLabel(fy: number, fm0: number, fd: number, ty: number, tm0: number, td: number, curY: number): string {
  const yr = (y: number) => (y !== curY ? ` ${y}` : "");
  if (fy === ty && fm0 === tm0) return `${fd}–${td} ${MES_ABBR[fm0]}${yr(fy)}`;
  if (fy === ty) return `${fd} ${MES_ABBR[fm0]} – ${td} ${MES_ABBR[tm0]}${yr(fy)}`;
  return `${fd} ${MES_ABBR[fm0]} ${fy} – ${td} ${MES_ABBR[tm0]} ${ty}`;
}

function customTitle(fy: number, fm0: number, fd: number, ty: number, tm0: number, td: number): string {
  if (fy === ty && fm0 === tm0) return `Leads del ${fd} al ${td} ${MES_ABBR[fm0]}`;
  if (fy === ty) return `Leads del ${fd} ${MES_ABBR[fm0]} al ${td} ${MES_ABBR[tm0]}`;
  return `Leads del ${fd} ${MES_ABBR[fm0]} ${fy} al ${td} ${MES_ABBR[tm0]} ${ty}`;
}

function make(partial: Omit<Period, "controlLabel">): Period {
  return { ...partial, controlLabel: `Entraron: ${partial.label}` };
}

/**
 * Resolve the period from the URL params + the clock. Unknown / invalid input → "Todo" (the default,
 * so day-to-day work sees every open opportunity). The clock is passed in (the server reads it once
 * at render) so this stays pure.
 */
export function resolvePeriod(params: { period?: string; from?: string; to?: string }, now: Date): Period {
  const nowMs = now.getTime();
  const curY = now.getUTCFullYear();
  const curM0 = now.getUTCMonth();
  const key = (params.period || "all").trim();

  const all = (): Period =>
    make({ key: "all", label: "Todo", cohortTitle: "Todos los leads", badge: badgeFor(null, nowMs), customFrom: "", customTo: "" });

  if (key === "all") return all();

  if (key === "this_month") {
    const from = utc(curY, curM0, 1);
    return make({ key, fromIso: iso(from), label: "Este mes", cohortTitle: "Leads de este mes", badge: badgeFor(null, nowMs), customFrom: "", customTo: "" });
  }

  if (key === "last_month") {
    const from = utc(curY, curM0 - 1, 1);
    const to = utc(curY, curM0, 1);
    return make({ key, fromIso: iso(from), toIso: iso(to), label: "Mes pasado", cohortTitle: "Leads del mes pasado", badge: badgeFor(to.getTime(), nowMs), customFrom: "", customTo: "" });
  }

  const rolling: Record<string, number> = { last_7: 7, last_30: 30, last_90: 90 };
  if (key in rolling) {
    const n = rolling[key];
    const from = new Date(nowMs - n * DAY_MS);
    return make({ key, fromIso: iso(from), label: `Últimos ${n} días`, cohortTitle: `Leads de los últimos ${n} días`, badge: badgeFor(null, nowMs), customFrom: "", customTo: "" });
  }

  if (MONTH_RE.test(key)) {
    const [y, m] = key.split("-").map(Number);
    const from = utc(y, m - 1, 1);
    const to = utc(y, m, 1);
    return make({ key, fromIso: iso(from), toIso: iso(to), label: monthLabel(m - 1, y, curY), cohortTitle: `Leads de ${MESES[m - 1]}${y !== curY ? ` de ${y}` : ""}`, badge: badgeFor(to.getTime(), nowMs), customFrom: "", customTo: "" });
  }

  if (key === "custom") {
    const cf = params.from ?? "";
    const ct = params.to ?? "";
    if (DAY_RE.test(cf) && DAY_RE.test(ct) && cf <= ct) {
      const [fy, fm, fd] = cf.split("-").map(Number);
      const [ty, tm, td] = ct.split("-").map(Number);
      const from = utc(fy, fm - 1, fd);
      const to = utc(ty, tm - 1, td + 1); // inclusive end day
      return make({
        key: "custom",
        fromIso: iso(from),
        toIso: iso(to),
        label: customLabel(fy, fm - 1, fd, ty, tm - 1, td, curY),
        cohortTitle: customTitle(fy, fm - 1, fd, ty, tm - 1, td),
        badge: badgeFor(to.getTime(), nowMs),
        customFrom: cf,
        customTo: ct,
      });
    }
    return all(); // invalid custom range → Todo
  }

  return all(); // unknown key → Todo
}

/** The fixed presets, in menu order. Static + pure → the client can build these without a round-trip. */
export function periodPresetOptions(): PeriodOption[] {
  return [
    { key: "all", label: "Todo", group: "preset" },
    { key: "this_month", label: "Este mes", group: "preset" },
    { key: "last_month", label: "Mes pasado", group: "preset" },
    { key: "last_7", label: "Últimos 7 días", group: "preset" },
    { key: "last_30", label: "Últimos 30 días", group: "preset" },
    { key: "last_90", label: "Últimos 90 días", group: "preset" },
  ];
}

/**
 * The month options for the period menu: the current month back to the first month with data (never
 * stopping short of the last closed month, which is always offered), most recent first. Plain month
 * names — the "en curso" note lives on the strip, not every menu row.
 */
export function periodMonthOptions(earliest: Date | null, now: Date): PeriodOption[] {
  const curY = now.getUTCFullYear();
  const curM0 = now.getUTCMonth();
  const floor = utc(curY, curM0 - 1, 1); // last month — always offered
  const floorKey = monthKey(floor.getUTCFullYear(), floor.getUTCMonth());
  const earliestKey = earliest ? monthKey(earliest.getUTCFullYear(), earliest.getUTCMonth()) : floorKey;
  const stopKey = earliestKey < floorKey ? earliestKey : floorKey;
  const out: PeriodOption[] = [];
  let y = curY;
  let m0 = curM0;
  for (let i = 0; i < 48; i++) {
    const k = monthKey(y, m0);
    out.push({ key: k, label: monthLabel(m0, y, curY), group: "month" });
    if (k <= stopKey) break;
    m0 -= 1;
    if (m0 < 0) {
      m0 = 11;
      y -= 1;
    }
  }
  return out;
}
