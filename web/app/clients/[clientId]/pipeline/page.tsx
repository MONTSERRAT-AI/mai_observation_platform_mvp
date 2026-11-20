import { Suspense } from "react";
import { connection } from "next/server";
import { requireClientModulePage } from "@/lib/clientModuleAccess";
import {
  getClientTimezone,
  getCohortFunnel,
  getEarliestCohortMonth,
  getPipelineSettings,
  readPipelinePage,
  getPipelineBoardDetail,
  type BoardFilters,
  type OpportunityStatus,
  type PipelineTab,
  type OpportunityStage,
  type LostReason,
} from "@worker/db/repositories/pipeline.js";
import { listAdsWithStats, listCampaignsWithStats } from "@worker/db/repositories/attribution.js";
import { isOriginGroupKey, kindsForGroup } from "@/lib/originDisplay";
import { isUuid } from "@/lib/clientModuleValidation";
import { can } from "@/lib/access";
import { cohortFunnelSteps, cohortTopLoss, toBoardCard } from "@/lib/pipelineBoard";
import { periodMonthOptions, resolvePeriod } from "@/lib/pipelinePeriod";
import { PipelinePanel, type PipelinePanelProps } from "@/components/pipeline/PipelinePanel";
import { PipelineResultsLoading } from "@/components/pipeline/PipelineResultsLoading";
import { ResultsFrame } from "@/components/results/ResultsFrame";
import { resultsQaEnabled, resultsQaState, resultsQaCanMoney } from "@/lib/resultsQa";
import { buildPipelineResults, makePipelineReferenceFixture, unavailablePipelineResults } from "@/lib/pipelineResults";

const STATUSES = new Set<OpportunityStatus>(["open", "won", "lost"]);

/**
 * SALES PIPELINE board (PL-2), inside the CRM module. Gating: `requireClientModulePage(clientId,
 * "crm")` (staff 404'd) + belt `canReadCampaigns` (agency/owner/setter) — the same audience as the
 * contact's Origen card. Every write is a server action that re-enforces the gate.
 */
export default async function PipelinePage({
  params,
  searchParams,
}: {
  params: Promise<{ clientId: string }>;
  searchParams: Promise<Record<string, string | undefined>>;
}) {
  await connection();
  const { clientId } = await params;
  const access = await requireClientModulePage(clientId, "crm", "pipeline.view");
  const sp = await searchParams;
  return <ResultsFrame clientId={access.client.id} current="pipeline"><Suspense fallback={<PipelineResultsLoading/>}><PipelineCalculation access={access} sp={sp}/></Suspense></ResultsFrame>;
}

async function PipelineCalculation({access,sp}:{access:Awaited<ReturnType<typeof requireClientModulePage>>;sp:Record<string,string|undefined>}) {
  const {scope,client}=access;
  // JP-7: the column/funnel MONEY TOTALS are a revenue view — Client Owner + agency, NEVER a Setter
  // (analytics.view; the Setter is explicitly "No ve resultados"). Enforced server-side: a Setter's
  // payload carries no totals at all (see `moneyTotals` below).
  const canViewRevenue = resultsQaCanMoney(can(scope, "analytics.view", client.id), sp);
  // Resultados never serializes per-sale amounts to a viewer without aggregate-money access.
  const canViewPayments = canViewRevenue && can(scope, "payments.view", client.id);

  let panelProps: PipelinePanelProps;
  try {
  if (resultsQaEnabled() && sp.qaData === 'error') throw new Error('Local QA read failure');
  const [campaigns, ads, tz, pipelineSettings] = await Promise.all([
    listCampaignsWithStats(scope.tenantId, client.id),
    listAdsWithStats(scope.tenantId, client.id), // non-test by default
    getClientTimezone(scope.tenantId, client.id), // B-01: period boundaries in the business tz
    getPipelineSettings(scope.tenantId, client.id), // §8: reopen window for the drawer's "Reabrir"
  ]);
  const reopenWindowDays = pipelineSettings?.reopen_window_days ?? 30;

  // Validate every facet (unknown → no filter), mirroring the contacts list.
  const originGroup = isOriginGroupKey(sp.origin) ? sp.origin : undefined;
  const originKinds = originGroup ? kindsForGroup(originGroup) : undefined;
  const campaignId = sp.campaign && campaigns.some((c) => c.id === sp.campaign) ? sp.campaign : undefined;
  const adId = sp.ad && ads.some((a) => a.id === sp.ad) ? sp.ad : undefined;
  const statusFilter = sp.status && STATUSES.has(sp.status as OpportunityStatus) ? (sp.status as OpportunityStatus) : undefined;
  const search = sp.q?.trim() || undefined;

  // JP-9b §1: ONE period control. This single choice ("Entraron: …") is the opened-in window for the
  // board/list, the cohort strip, the tab counts and the column totals — everything, from one state.
  const now = new Date();
  const period = resolvePeriod({ period: sp.period, from: sp.from, to: sp.to }, now, tz);
  const openedFrom = period.fromIso;
  const openedTo = period.toIso;

  // §4: test data (test-ad origins, the "TEST" contact) is hidden everywhere by default; ?test=1 shows it.
  const includeTest = sp.test === "1" || sp.test === "true";
  const filters: BoardFilters = { originKinds, campaignId, adId, openedFrom, openedTo, search, includeTest };
  const stage = ["lead","qualified","booked","attended","paid"].includes(sp.stage ?? "") ? sp.stage as OpportunityStage : undefined;
  const tab: PipelineTab = ["all","reply","waiting","lost"].includes(sp.tab ?? "") ? sp.tab as PipelineTab : statusFilter === "lost" ? "lost" : "all";
  const lossReason = ["precio","horario","no_respondio","no_asistio","otro"].includes(sp.loss ?? "") ? sp.loss as LostReason : undefined;
  const page = /^\d{1,7}$/.test(sp.page ?? "") ? Number(sp.page) : 1;
  const openOppId = sp.opp && isUuid(sp.opp) ? sp.opp : undefined;
  const [result, cohortRaw, earliestMonth, detail] = await Promise.all([
    readPipelinePage(scope.tenantId, client.id, { ...filters, status: statusFilter, stage, tab, lossReason, page, stalled: sp.stalled === '1' }, canViewRevenue),
    getCohortFunnel(scope.tenantId, client.id, { originKinds, campaignId, adId, includeTest }, period.fromIso, period.toIso),
    getEarliestCohortMonth(scope.tenantId, client.id),
    openOppId ? getPipelineBoardDetail(scope.tenantId, client.id, openOppId) : null,
  ]);
  const cohort = {
    steps: cohortFunnelSteps(cohortRaw),
    size: cohortRaw.cohort,
    lost: cohortRaw.lost,
    topLoss: cohortTopLoss(cohortRaw),
  };
  const periodMonths = periodMonthOptions(earliestMonth, now, tz);

  const cards = result.rows.map(r => toBoardCard(r, canViewPayments, now.getTime()));
  const initialCard = detail ? toBoardCard(detail, canViewPayments, now.getTime()) : null;
  let panel = { cards, initialCard, summary: result.summary, pagination: { page: result.page, pageSize: result.pageSize, total: result.total }, period, periodMonths, cohort, results: buildPipelineResults(period, result.summary, now, tz) };
  if (resultsQaEnabled() && sp.qaData !== 'real') {
    const fixture = makePipelineReferenceFixture(canViewRevenue, resultsQaState(sp));
    let rows = fixture.cards;
    if (stage) rows = rows.filter(c => c.stage === stage);
    if (sp.stalled === '1') rows = fixture.cards.filter(c => c.spokeLast !== 'customer' && ['lead', 'qualified', 'booked'].includes(c.stage)).slice(0, 6);
    if (search) rows = rows.filter(c => c.name.toLocaleLowerCase().includes(search.toLocaleLowerCase()));
    if (statusFilter) rows = rows.filter(c => c.status === statusFilter);
    if (tab === 'lost') rows = [];
    const fixturePage = Math.min(Math.max(1, page), Math.ceil(rows.length / 10) || 1);
    panel = { ...panel, ...fixture, cards: rows.slice((fixturePage - 1) * 10, fixturePage * 10), initialCard: null, pagination: { page: fixturePage, pageSize: 10, total: rows.length } };
  }

  panelProps = {
    clientId: client.id, ...panel, reopenWindowDays,
    campaigns: campaigns.map(c => ({ id:c.id, name:c.name })),
    ads: ads.map(a => ({ id:a.id, label:a.name || a.headline || a.external_id, campaignId:a.campaign_id })),
    filters: { origin:originGroup ?? '', campaign:campaignId ?? '', ad:adId ?? '', status:statusFilter ?? '', q:search ?? '', stage:stage ?? '', tab, loss:lossReason ?? '', stalled:sp.stalled === '1' },
  };
  } catch {
    // Access already succeeded above. A read failure is neither an empty cohort nor a cached result.
    const period = resolvePeriod({ period: sp.period, from: sp.from, to: sp.to }, new Date(), 'America/Bogota');
    panelProps = {
      clientId:client.id, cards:[], initialCard:null,
      summary:null, pagination:null, period, periodMonths:[],
      cohort:null, reopenWindowDays:30, campaigns:[], ads:[],
      filters:{ origin:isOriginGroupKey(sp.origin) ? sp.origin : '', campaign:'', ad:'', status:'', q:sp.q?.trim() ?? '', stage:'', tab:'all', loss:'' },
      results:unavailablePipelineResults(period,canViewRevenue),
    };
  }
  return <PipelinePanel {...panelProps}/>;
}
