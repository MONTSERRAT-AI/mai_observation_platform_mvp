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
import { can, hasFullAccess } from "@/lib/access";
import { cohortFunnelSteps, cohortTopLoss, toBoardCard } from "@/lib/pipelineBoard";
import { periodMonthOptions, resolvePeriod } from "@/lib/pipelinePeriod";
import { PipelinePanel } from "@/components/pipeline/PipelinePanel";
import type { PipelineColumnScope } from "@/lib/pipelineColumnScope";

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
  const { scope, client } = await requireClientModulePage(clientId, "crm", "pipeline.view");
  const sp = await searchParams;
  // JP-6: only a viewer with payments.view sees per-card amounts (the paid amount + the list price).
  const canViewPayments = can(scope, "payments.view", client.id);
  // JP-7: the column/funnel MONEY TOTALS are a revenue view — Client Owner + agency, NEVER a Setter
  // (analytics.view; the Setter is explicitly "No ve resultados"). Enforced server-side: a Setter's
  // payload carries no totals at all (see `moneyTotals` below).
  const canViewRevenue = can(scope, "analytics.view", client.id);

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
  // data-2 / D2: THE shared resolver; default = this calendar month, «Todo» allowed on the board.
  const period = resolvePeriod({ period: sp.period, from: sp.from, to: sp.to }, now, tz, { allowAll: true });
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
  const [result, cohortRaw, compareRaw, earliestMonth, detail] = await Promise.all([
    readPipelinePage(scope.tenantId, client.id, { ...filters, status: statusFilter, stage, tab, lossReason, page }, canViewRevenue),
    getCohortFunnel(scope.tenantId, client.id, { originKinds, campaignId, adId, includeTest }, period.fromIso, period.toIso),
    // D2: the same cohort for the comparison window (previous calendar month / previous N days).
    period.compare ? getCohortFunnel(scope.tenantId, client.id, { originKinds, campaignId, adId, includeTest }, period.compare.fromIso, period.compare.toIso) : null,
    getEarliestCohortMonth(scope.tenantId, client.id),
    openOppId ? getPipelineBoardDetail(scope.tenantId, client.id, openOppId) : null,
  ]);
  const cohort = {
    steps: cohortFunnelSteps(cohortRaw),
    size: cohortRaw.cohort,
    lost: cohortRaw.lost,
    topLoss: cohortTopLoss(cohortRaw),
    compare: compareRaw && period.compare ? { label: period.compare.label, size: compareRaw.cohort, paid: compareRaw.reached_paid } : null,
  };
  const periodMonths = periodMonthOptions(earliestMonth, now, tz);

  const cards = result.rows.map(r => toBoardCard(r, canViewPayments, now.getTime()));
  const initialCard = detail ? toBoardCard(detail, canViewPayments, now.getTime()) : null;
  // pipeline-board-2 §1: the board's columns load on their own under exactly this resolved scope.
  const boardScope: PipelineColumnScope = {
    origin: originGroup ?? "", campaign: campaignId ?? "", ad: adId ?? "",
    openedFrom: openedFrom ?? "", openedTo: openedTo ?? "", status: statusFilter ?? "", q: search ?? "",
    stage: stage ?? "", tab, loss: lossReason ?? "", test: includeTest,
  };

  return (
    <PipelinePanel
      clientId={client.id}
      cards={cards}
      initialCard={initialCard}
      summary={result.summary}
      boardScope={boardScope}
      columnTotals={result.columns}
      pagination={{ page: result.page, pageSize: result.pageSize, total: result.total }}
      period={period}
      periodMonths={periodMonths}
      timezone={tz}
      cohort={cohort}
      reopenWindowDays={reopenWindowDays}
      canEdit={can(scope, "pipeline.edit", client.id)}
      lostRules={{
        // §4: explained from the CURRENT settings; only the agency (who can edit them) gets the link.
        autoLostAfterHours: pipelineSettings?.auto_lost_after_hours ?? 72,
        settingsHref: hasFullAccess(scope) ? `/clients/${client.id}/campaigns/settings` : null,
      }}
      campaigns={campaigns.map((c) => ({ id: c.id, name: c.name }))}
      ads={ads.map((a) => ({ id: a.id, label: a.name || a.headline || a.external_id, campaignId: a.campaign_id }))}
      filters={{
        origin: originGroup ?? "",
        campaign: campaignId ?? "",
        ad: adId ?? "",
        status: statusFilter ?? "",
        q: search ?? "",
        stage: stage ?? "",
        tab,
        loss: lossReason ?? "",
      }}
    />
  );
}
