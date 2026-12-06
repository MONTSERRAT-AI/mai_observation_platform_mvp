import "server-only";
import { can } from "./access";
import { resolveClientModuleContext } from "./clientModuleAccess";
import { isUuid } from "./clientModuleValidation";
import { MONEY_PERMISSION, RESULTS_READ } from "./campaignMetricsAccess";
import { periodMonthOptions, resolvePeriod, type Period, type PeriodOption } from "./pipelinePeriod";
import {
  dataQualityNotice,
  metricsRow,
  moneyOf,
  sumRows,
  type DataQuality,
  type MetricsRow,
} from "./campaignMetrics";
import { getCampaignById, listCampaignsWithStats, type CampaignStatus } from "@worker/db/repositories/attribution.js";
import { getClientTimezone, getEarliestCohortMonth } from "@worker/db/repositories/pipeline.js";
import {
  campaignCohorts,
  campaignSpendInWindow,
  earliestSpendWeek,
  getInstrumentationDates,
  type CampaignCohortRow,
} from "@worker/db/repositories/campaignMetrics.js";
import { weekLabel, weekShareInWindow, weeksOverlapping, weekWindow } from "@worker/metrics/weeks.js";
import { utcToZonedParts } from "@worker/scheduling/timezone.js";

/**
 * PHASE 4 §2 — the server loaders for «Resultados» (one campaign) and the comparison across
 * campaigns. ALL enforcement lives here; the pages only render what this returns:
 *   - gate: campaigns.view under the campaigns module (agency / Dueño / Setter; Staff → 404).
 *   - MONEY (inversión, ventas, costos, ROAS) is attached ONLY with analytics.view (agency, Dueño):
 *     a Setter's payload has the counts and nothing else (`money` is absent, not zeroed).
 * The period is the pipeline's (Bogotá / business-tz boundaries), default = the last closed month.
 */

export interface ResultsParams {
  period?: string;
  from?: string;
  to?: string;
}

export interface WeekRow {
  week: string;
  label: string;
  /** Share of this Monday–Sunday week inside the period (1 = whole week). */
  share: number;
  m: MetricsRow;
}

export interface CampaignResultRow {
  /** null = ads without a campaign. */
  id: string | null;
  name: string;
  status: CampaignStatus | null;
  m: MetricsRow;
}

interface Base {
  clientId: string;
  tz: string;
  period: Period;
  periodMonths: PeriodOption[];
  canMoney: boolean;
  dataQuality: DataQuality | null;
  /** D2: the same totals in the comparison window (previous calendar month / previous N days). */
  compare: { label: string; total: MetricsRow } | null;
}

export type ComparisonResult = ({ ok: true } & Base & { rows: CampaignResultRow[]; total: MetricsRow }) | { ok: false };
export type CampaignResult =
  | ({ ok: true } & Base & { campaign: { id: string; name: string; status: CampaignStatus }; total: MetricsRow; weeks: WeekRow[] })
  | { ok: false };

async function resolveBase(clientId: string, params: ResultsParams, now: Date) {
  const res = await resolveClientModuleContext(clientId, "campaigns", RESULTS_READ);
  if (!res.ok) return null;
  const { scope, client } = res.context;
  const tz = await getClientTimezone(scope.tenantId, client.id);
  // data-2 / D2: the shared resolver, default = this calendar month (vs the previous one).
  const period = resolvePeriod({ period: params.period, from: params.from, to: params.to }, now, tz);
  const [earliest, dates] = await Promise.all([getEarliestCohortMonth(scope.tenantId, client.id), getInstrumentationDates(scope.tenantId, client.id)]);
  return {
    scope,
    client,
    tz,
    period,
    earliest,
    canMoney: can(scope, MONEY_PERMISSION, client.id),
    periodMonths: periodMonthOptions(earliest, now, tz),
    dataQuality: dataQualityNotice(dates, period.fromIso, tz),
  };
}

const spendMap = (rows: Array<{ campaign_id: string; week: string | null; in_window: string }>, key: (r: { campaign_id: string; week: string | null }) => string) => {
  const m = new Map<string, number>();
  for (const r of rows) m.set(key(r), (m.get(key(r)) ?? 0) + Number(r.in_window));
  return m;
};

/** The totals of the comparison window (all campaigns, or one), money only with analytics.view. */
async function compareTotal(b: NonNullable<Awaited<ReturnType<typeof resolveBase>>>, period: Period | null, campaignId?: string): Promise<Base["compare"]> {
  const c = period?.compare;
  if (!c) return null;
  const w = { fromIso: c.fromIso, toIso: c.toIso };
  const [cohorts, spend] = await Promise.all([
    campaignCohorts(b.scope.tenantId, b.client.id, w, campaignId ? { campaignId } : {}),
    b.canMoney ? campaignSpendInWindow(b.scope.tenantId, b.client.id, b.tz, w, campaignId ? { campaignId } : {}) : Promise.resolve([]),
  ]);
  const spendSum = spend.reduce((s, r) => s + Number(r.in_window), 0);
  const rows = cohorts.map((r) => metricsRow(r, 0, b.canMoney));
  const total = sumRows(rows, b.canMoney);
  // Ratios recomputed from the sums with the window's spend (never averaged).
  return { label: c.label, total: total.money ? { ...total, money: moneyOf(total, Math.round(spendSum * 100) / 100, total.money.ventas) } : total };
}

/** The comparison across campaigns for the period: one row per campaign (+ ads without one). */
export async function loadCampaignComparison(clientId: string, params: ResultsParams, now = new Date()): Promise<ComparisonResult> {
  const b = await resolveBase(clientId, params, now);
  if (!b) return { ok: false };
  const window = { fromIso: b.period.fromIso, toIso: b.period.toIso };
  const [campaigns, cohorts, spend] = await Promise.all([
    listCampaignsWithStats(b.scope.tenantId, b.client.id),
    campaignCohorts(b.scope.tenantId, b.client.id, window),
    b.canMoney ? campaignSpendInWindow(b.scope.tenantId, b.client.id, b.tz, window) : Promise.resolve([]),
  ]);
  const byCampaign = new Map<string | null, CampaignCohortRow>(cohorts.map((c) => [c.campaign_id, c]));
  const spendBy = spendMap(spend, (r) => r.campaign_id);
  const compare = await compareTotal(b, window.fromIso ? b.period : null);
  const rows: CampaignResultRow[] = campaigns.map((c) => ({
    id: c.id,
    name: c.name,
    status: c.status,
    m: metricsRow(byCampaign.get(c.id), spendBy.get(c.id) ?? 0, b.canMoney),
  }));
  const unassigned = byCampaign.get(null);
  if (unassigned && unassigned.leads > 0) rows.push({ id: null, name: "Anuncios sin campaña", status: null, m: metricsRow(unassigned, 0, b.canMoney) });
  return {
    ok: true,
    clientId: b.client.id,
    tz: b.tz,
    period: b.period,
    periodMonths: b.periodMonths,
    canMoney: b.canMoney,
    dataQuality: b.dataQuality,
    compare,
    rows,
    total: sumRows(rows.map((r) => r.m), b.canMoney),
  };
}

/** One campaign's results for the period + its week-by-week breakdown. */
export async function loadCampaignResults(clientId: string, campaignId: string, params: ResultsParams, now = new Date()): Promise<CampaignResult> {
  const b = await resolveBase(clientId, params, now);
  if (!b || !isUuid(campaignId)) return { ok: false };
  const campaign = await getCampaignById(b.scope.tenantId, b.client.id, campaignId);
  if (!campaign) return { ok: false };
  const window = { fromIso: b.period.fromIso, toIso: b.period.toIso };
  const [total, byWeek, spendWeeks, firstSpend] = await Promise.all([
    campaignCohorts(b.scope.tenantId, b.client.id, window, { campaignId: campaign.id }),
    campaignCohorts(b.scope.tenantId, b.client.id, window, { campaignId: campaign.id, byWeekTz: b.tz }),
    b.canMoney ? campaignSpendInWindow(b.scope.tenantId, b.client.id, b.tz, window, { campaignId: campaign.id, byWeek: true }) : Promise.resolve([]),
    b.canMoney && !window.fromIso ? earliestSpendWeek(b.scope.tenantId, b.client.id, campaign.id) : Promise.resolve(null),
  ]);
  const spendTotal = spendWeeks.reduce((s, r) => s + Number(r.in_window), 0);
  const compare = await compareTotal(b, b.period, campaign.id);

  // The weeks of the table: every Monday–Sunday week overlapping the period. An unbounded period
  // ("Todo" / rolling) starts at the first data (cohort month or spend week) and ends now.
  const firstData = [b.earliest, firstSpend ? weekWindow(firstSpend, b.tz).start : null].filter((d): d is Date => d !== null);
  const from = window.fromIso ? new Date(window.fromIso) : firstData.length ? new Date(Math.min(...firstData.map((d) => d.getTime()))) : now;
  const to = window.toIso ? new Date(window.toIso) : now;
  const curYear = utcToZonedParts(now, b.tz).year;
  const cohortByWeek = new Map(byWeek.map((r) => [r.week, r]));
  const spendByWeek = spendMap(spendWeeks, (r) => r.week ?? "");
  // The share of each week inside the period, against the period's REAL bounds (an unbounded side
  // counts the whole week) — the same proration the spend query applies.
  const shareFrom = window.fromIso ? from : new Date(-8.64e15);
  const shareTo = window.toIso ? to : new Date(8.64e15);
  const weeks: WeekRow[] = weeksOverlapping(from, to, b.tz).map((w) => ({
    week: w,
    label: weekLabel(w, curYear),
    share: Math.round(weekShareInWindow(w, b.tz, shareFrom, shareTo) * 100) / 100,
    m: metricsRow(cohortByWeek.get(w), spendByWeek.get(w) ?? 0, b.canMoney),
  }));

  return {
    ok: true,
    clientId: b.client.id,
    tz: b.tz,
    period: b.period,
    periodMonths: b.periodMonths,
    canMoney: b.canMoney,
    dataQuality: b.dataQuality,
    compare,
    campaign: { id: campaign.id, name: campaign.name, status: campaign.status },
    total: metricsRow(total[0], Math.round(spendTotal * 100) / 100, b.canMoney),
    weeks: weeks.reverse(), // most recent first
  };
}
