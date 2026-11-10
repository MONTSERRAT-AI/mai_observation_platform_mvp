import { connection } from "next/server";
import { requireClientModulePage } from "@/lib/clientModuleAccess";
import {
  getClientTimezone,
  getCohortFunnel,
  getEarliestCohortMonth,
  getPipelineSettings,
  listAwaitingBusinessReply,
  listBoardOpportunities,
  listNeedsFollowup,
  type BoardFilters,
  type OpportunityStatus,
  type QueueFilters,
} from "@worker/db/repositories/pipeline.js";
import { listAdsWithStats, listCampaignsWithStats } from "@worker/db/repositories/attribution.js";
import { listMembersForTenant } from "@worker/db/repositories/tenantMembers.js";
import { isOriginGroupKey, kindsForGroup } from "@/lib/originDisplay";
import { displayContactName } from "@/lib/contactName";
import { can } from "@/lib/access";
import { cohortFunnelSteps, cohortTopLoss, stageTotals, toBoardCard } from "@/lib/pipelineBoard";
import { periodMonthOptions, resolvePeriod } from "@/lib/pipelinePeriod";
import { PipelinePanel } from "@/components/pipeline/PipelinePanel";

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

  const [campaigns, ads, members, tz, pipelineSettings] = await Promise.all([
    listCampaignsWithStats(scope.tenantId, client.id),
    listAdsWithStats(scope.tenantId, client.id), // non-test by default
    listMembersForTenant(scope.tenantId),
    getClientTimezone(scope.tenantId, client.id), // B-01: period boundaries in the business tz
    getPipelineSettings(scope.tenantId, client.id), // §8: reopen window for the drawer's "Reabrir"
  ]);
  const reopenWindowDays = pipelineSettings?.reopen_window_days ?? 30;
  // Owner options for the filter: real members of the tenant (name, else email). ONE query, mapped.
  const ownerName = new Map(members.map((m) => [m.user_id, m.name ?? m.email]));
  const ownerOptions = members.map((m) => ({ id: m.user_id, label: m.name ?? m.email }));

  // Validate every facet (unknown → no filter), mirroring the contacts list.
  const originGroup = isOriginGroupKey(sp.origin) ? sp.origin : undefined;
  const originKinds = originGroup ? kindsForGroup(originGroup) : undefined;
  const campaignId = sp.campaign && campaigns.some((c) => c.id === sp.campaign) ? sp.campaign : undefined;
  const adId = sp.ad && ads.some((a) => a.id === sp.ad) ? sp.ad : undefined;
  const statusFilter = sp.status && STATUSES.has(sp.status as OpportunityStatus) ? (sp.status as OpportunityStatus) : undefined;
  const search = sp.q?.trim() || undefined;
  // Only a real member (or the "unassigned" sentinel) is a valid owner filter.
  const ownerFilter = sp.owner === "unassigned" ? "unassigned" : sp.owner && ownerName.has(sp.owner) ? sp.owner : undefined;

  // JP-9b §1: ONE period control. This single choice ("Entraron: …") is the opened-in window for the
  // board/list, the cohort strip, the tab counts and the column totals — everything, from one state.
  const now = new Date();
  const period = resolvePeriod({ period: sp.period, from: sp.from, to: sp.to }, now, tz);
  const openedFrom = period.fromIso;
  const openedTo = period.toIso;

  // §4: test data (test-ad origins, the "TEST" contact) is hidden everywhere by default; ?test=1 shows it.
  const includeTest = sp.test === "1" || sp.test === "true";
  const filters: BoardFilters = { originKinds, campaignId, adId, openedFrom, openedTo, search, owner: ownerFilter, includeTest };
  // The queues (Te esperan / Sin respuesta) honor the SAME facets + period window, so their tab counts
  // move with the rest of the page (they used to ignore every filter).
  const queueFilters: QueueFilters = { originKinds, campaignId, adId, owner: ownerFilter, search, openedFrom, openedTo, includeTest };
  const [boardRows, lostRows, queueRows, followupRows, cohortRaw, earliestMonth] = await Promise.all([
    // The board columns = everything NOT lost (the status filter narrows further if set).
    listBoardOpportunities(scope.tenantId, client.id, { ...filters, status: statusFilter }),
    listBoardOpportunities(scope.tenantId, client.id, { ...filters, status: "lost" }),
    listAwaitingBusinessReply(scope.tenantId, client.id, queueFilters), // "Te esperan" (customer spoke last)
    listNeedsFollowup(scope.tenantId, client.id, queueFilters), // "Sin respuesta" (business last, ≥ 24 h)
    // The cohort = opportunities OPENED in the period; it respects the origin/campaign/ad/owner facets
    // but not search/status (the cohort is a time group, not a current-state slice).
    getCohortFunnel(scope.tenantId, client.id, { originKinds, campaignId, adId, owner: ownerFilter, includeTest }, period.fromIso, period.toIso),
    getEarliestCohortMonth(scope.tenantId, client.id),
  ]);
  const cohort = {
    steps: cohortFunnelSteps(cohortRaw),
    size: cohortRaw.cohort,
    lost: cohortRaw.lost,
    topLoss: cohortTopLoss(cohortRaw),
  };
  const periodMonths = periodMonthOptions(earliestMonth, now, tz);

  const toQueueItem = (q: (typeof queueRows)[number]) => ({
    id: q.id,
    contactId: q.contact_id,
    conversationId: q.conversation_id,
    name: displayContactName({ name: q.contact_name, phoneE164: q.contact_phone_e164, channelUserId: q.contact_channel_user_id }),
    stage: q.stage,
    lastMessageAt: q.last_message_at.toISOString(),
  });
  const queue = queueRows.map(toQueueItem); // Te esperan
  const followup = followupRows.map(toQueueItem); // Sin respuesta

  // `toBoardCard` reads its own clock for the stale thresholds (a lib call, not render state).
  const cards = boardRows.map((r) => toBoardCard(r, canViewPayments));
  const lostCardsVm = lostRows.map((r) => toBoardCard(r, canViewPayments));
  // Server-gated money totals: computed only for a revenue viewer, so a Setter's payload has none.
  const moneyTotals = canViewRevenue ? stageTotals(cards) : null;

  return (
    <PipelinePanel
      clientId={client.id}
      cards={cards}
      lostCards={lostCardsVm}
      moneyTotals={moneyTotals}
      period={period}
      periodMonths={periodMonths}
      cohort={cohort}
      reopenWindowDays={reopenWindowDays}
      queue={queue}
      followup={followup}
      campaigns={campaigns.map((c) => ({ id: c.id, name: c.name }))}
      ads={ads.map((a) => ({ id: a.id, label: a.name || a.headline || a.external_id, campaignId: a.campaign_id }))}
      owners={ownerOptions}
      filters={{
        origin: originGroup ?? "",
        campaign: campaignId ?? "",
        ad: adId ?? "",
        status: statusFilter ?? "",
        q: search ?? "",
        owner: ownerFilter ?? "",
      }}
    />
  );
}
