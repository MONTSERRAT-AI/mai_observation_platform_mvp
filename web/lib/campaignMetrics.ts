/**
 * PHASE 4 §2 — the PURE campaign-performance math (no DB, no React, no clock of its own). The repo
 * (src/db/repositories/campaignMetrics.ts) returns cohort counts + recorded payments + prorated
 * spend; this file turns them into the numbers on screen:
 *
 *   Costo por lead             = inversión ÷ leads
 *   Costo por cliente que pagó = inversión ÷ pagos
 *   Retorno (ROAS)             = ventas ÷ inversión
 *   % sin respuesta            = sin respuesta del negocio ÷ leads   (and dejaron de responder ÷ leads)
 *
 * A division by zero is null (shown as "—"), never 0 or ∞; with no spend recorded the costs are
 * null too (unknown, not free). MONEY fields are ABSENT (not just null)
 * when the viewer may not see money, so a Setter's payload carries no spend, ventas or cost at all.
 */
import { utcToZonedParts } from "@worker/scheduling/timezone.js";
import type { CampaignCohortRow, InstrumentationDates } from "@worker/db/repositories/campaignMetrics.js";
import { priceLabelCOP } from "./money";

export interface Funnel {
  leads: number;
  qualified: number;
  booked: number;
  attended: number;
  paid: number;
  /** Never reached Reserva; the customer spoke last (the business owes the reply). */
  sinRespuesta: number;
  /** Never reached Reserva; the business spoke last ≥ 24 h ago (the customer went quiet). */
  dejaron: number;
}

export interface Money {
  /** Spend inside the period (prorated by week share). */
  spend: number;
  /** Recorded payments of the cohort (cobrado). */
  ventas: number;
  costPerLead: number | null;
  costPerPaid: number | null;
  roas: number | null;
}

export interface MetricsRow extends Funnel {
  /** Present ONLY for a money viewer. */
  money?: Money;
}

export const EMPTY_FUNNEL: Funnel = { leads: 0, qualified: 0, booked: 0, attended: 0, paid: 0, sinRespuesta: 0, dejaron: 0 };

export function safeDiv(a: number, b: number): number | null {
  return b > 0 && Number.isFinite(a) ? a / b : null;
}

export function funnelOf(r: CampaignCohortRow | undefined): Funnel {
  if (!r) return { ...EMPTY_FUNNEL };
  return {
    leads: r.leads,
    qualified: r.reached_qualified,
    booked: r.reached_booked,
    attended: r.reached_attended,
    paid: r.reached_paid,
    sinRespuesta: r.sin_respuesta,
    dejaron: r.dejaron_de_responder,
  };
}

/** No spend recorded in the period → the costs are UNKNOWN ("—"), never "$0 per lead". */
export function moneyOf(f: Funnel, spend: number, ventas: number): Money {
  const known = spend > 0;
  return {
    spend,
    ventas,
    costPerLead: known ? safeDiv(spend, f.leads) : null,
    costPerPaid: known ? safeDiv(spend, f.paid) : null,
    roas: safeDiv(ventas, spend),
  };
}

/** One row: the funnel, plus money only when `canMoney`. */
export function metricsRow(cohort: CampaignCohortRow | undefined, spend: number, canMoney: boolean): MetricsRow {
  const f = funnelOf(cohort);
  return canMoney ? { ...f, money: moneyOf(f, spend, Number(cohort?.ventas ?? 0)) } : f;
}

/** Sum rows (the comparison table's total line). Ratios are recomputed from the sums, never averaged. */
export function sumRows(rows: MetricsRow[], canMoney: boolean): MetricsRow {
  const f = { ...EMPTY_FUNNEL };
  let spend = 0;
  let ventas = 0;
  for (const r of rows) {
    f.leads += r.leads;
    f.qualified += r.qualified;
    f.booked += r.booked;
    f.attended += r.attended;
    f.paid += r.paid;
    f.sinRespuesta += r.sinRespuesta;
    f.dejaron += r.dejaron;
    spend += r.money?.spend ?? 0;
    ventas += r.money?.ventas ?? 0;
  }
  return canMoney ? { ...f, money: moneyOf(f, round2(spend), round2(ventas)) } : f;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

// ── formatting ("—" whenever a value is undefined) ───────────────────────────────────────────────
export const DASH = "—";
export const fmtMoney = (n: number | null | undefined): string => (n === null || n === undefined ? DASH : priceLabelCOP(Math.round(n)) ?? DASH);
export const fmtPct = (part: number, whole: number): string => {
  const p = safeDiv(part, whole);
  return p === null ? DASH : `${Math.round(p * 100)}%`;
};
export const fmtRoas = (n: number | null | undefined): string =>
  n === null || n === undefined ? DASH : `${n.toLocaleString("es-CO", { minimumFractionDigits: 1, maximumFractionDigits: 1 })}×`;

/** The definitions shown in the tooltips (one source for the UI and the report). */
export const DEFINITIONS = {
  cohort: "Oportunidades que entraron en el periodo y cuyo propio origen es un anuncio de la campaña. Cada etapa cuenta cuántas de ellas llegaron hasta ahí, en cualquier momento hasta hoy.",
  ventas: "Lo cobrado (pagos registrados, sin anulados) en las citas de esas oportunidades. No es el precio de lista.",
  spend: "Inversión registrada de las semanas (lunes a domingo) que caen en el periodo. Una semana partida entre dos meses se reparte por días.",
  costPerLead: "Inversión ÷ leads. Sin inversión registrada en el periodo se muestra «—».",
  costPerPaid: "Inversión ÷ clientes que pagaron. Sin inversión o sin pagos se muestra «—».",
  roas: "Ventas ÷ inversión. 2,0× significa que cada peso invertido volvió dos veces en cobros.",
  sinRespuesta: "Leads que no llegaron a reservar y cuyo último mensaje es del cliente: el negocio no le respondió.",
  dejaron: "Leads que no llegaron a reservar y cuyo último mensaje es del negocio, hace 24 h o más: el cliente dejó de responder.",
} as const;

// ── the period default ──────────────────────────────────────────────────────────────────────────
/** The last CLOSED month as a period key ("YYYY-MM") in the business timezone. */
export function lastClosedMonthKey(now: Date, tz: string): string {
  const p = utcToZonedParts(now, tz);
  const y = p.month === 1 ? p.year - 1 : p.year;
  const m = p.month === 1 ? 12 : p.month - 1;
  return `${y}-${String(m).padStart(2, "0")}`;
}

// ── the data-quality banner ──────────────────────────────────────────────────────────────────────
export interface DataQuality {
  /** The banner title: "Datos incompletos antes del 23 oct". */
  title: string;
  /** One line per signal that is not complete for the period. */
  items: string[];
}

const MES_ABBR = ["ene", "feb", "mar", "abr", "may", "jun", "jul", "ago", "sep", "oct", "nov", "dic"];
function localDayStart(d: Date, tz: string): { key: string; label: string } {
  const p = utcToZonedParts(d, tz);
  return { key: `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`, label: `${p.day} ${MES_ABBR[p.month - 1]}` };
}

/**
 * Is the period (its start) before the instrumentation was complete? Each signal counts from the
 * local DAY it started (a period starting that day is complete for it). A period with no start
 * ("Todo") always reaches back before. Attribution never started → always incomplete. The bot
 * never having qualified a sale is not a gap (a business may not use the bot). Null = no banner.
 */
export function dataQualityNotice(dates: InstrumentationDates, periodFromIso: string | undefined, tz: string): DataQuality | null {
  const fromKey = periodFromIso ? localDayStart(new Date(periodFromIso), tz).key : null;
  const signals: Array<{ what: string; at: Date | null; required: boolean }> = [
    { what: "el origen de los leads (atribución de anuncios)", at: dates.attribution, required: true },
    { what: "la calificación del bot", at: dates.bot_qualification, required: false },
    { what: "los pagos", at: dates.payments, required: true },
  ];
  const items: string[] = [];
  let latest: { key: string; label: string } | null = null;
  for (const s of signals) {
    if (!s.at) {
      if (s.required) items.push(`Aún no se registra ${s.what}.`);
      continue;
    }
    const day = localDayStart(s.at, tz);
    if (fromKey === null || fromKey < day.key) {
      items.push(`Se registra ${s.what} desde el ${day.label}.`);
      if (!latest || day.key > latest.key) latest = day;
    }
  }
  if (items.length === 0) return null;
  return { title: latest ? `Datos incompletos antes del ${latest.label}` : "Datos incompletos", items };
}
