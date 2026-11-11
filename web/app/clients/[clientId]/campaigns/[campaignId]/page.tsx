import { connection } from "next/server";
import { notFound } from "next/navigation";
import Link from "next/link";
import { can } from "@/lib/access";
import { requireClientModulePage } from "@/lib/clientModuleAccess";
import { isUuid } from "@/lib/clientModuleValidation";
import { getCampaignById } from "@worker/db/repositories/attribution.js";
import { getClientTimezone } from "@worker/db/repositories/pipeline.js";
import { utcToZonedParts } from "@worker/scheduling/timezone.js";
import { loadCampaignSpendAction } from "@/lib/campaignSpendActions";
import { selectableWeeks } from "@/lib/campaignSpendValidation";
import { MONEY_PERMISSION, RESULTS_READ } from "@/lib/campaignMetricsAccess";
import { ModuleSurface, SurfaceHeader } from "@/components/ui/module/ModuleSurface";
import { buttonClass } from "@/components/ui/controls";
import { CampaignSpendSection } from "@/components/campaigns/CampaignSpendSection";
import { CampaignResultsSection, DataQualityBanner, ResultsPeriod } from "@/components/campaigns/CampaignResults";
import { loadCampaignResults } from "@/lib/campaignResultsData";
import { lastClosedMonthKey } from "@/lib/campaignMetrics";

/**
 * PHASE 4 — one campaign: «Resultados» for the chosen period (§2, default the last closed month) and
 * its «Inversión» (spend by week, §1). The results payload comes from `loadCampaignResults` (counts
 * for every campaigns reader; money only with analytics.view). Gating: `campaigns.view` under the
 * campaigns module (Staff 404'd; any failure is an indistinguishable 404). SPEND is money: it is
 * loaded — and so present in the payload — ONLY for a viewer with `analytics.view` (agency, Dueño);
 * the add/edit/delete controls additionally need `campaigns.manage`. The actions re-check all of it.
 */
export default async function CampaignPage({
  params,
  searchParams,
}: {
  params: Promise<{ clientId: string; campaignId: string }>;
  searchParams: Promise<Record<string, string | undefined>>;
}) {
  await connection();
  const { clientId, campaignId } = await params;
  const sp = await searchParams;
  const { scope, client } = await requireClientModulePage(clientId, "campaigns", RESULTS_READ);
  if (!isUuid(campaignId)) notFound();
  const campaign = await getCampaignById(scope.tenantId, client.id, campaignId);
  if (!campaign) notFound();

  const canMoney = can(scope, MONEY_PERMISSION, client.id);
  const canEditSpend = canMoney && can(scope, "campaigns.manage", client.id);
  const tz = await getClientTimezone(scope.tenantId, client.id);
  const now = new Date();
  const curYear = utcToZonedParts(now, tz).year;
  const [ledger, results] = await Promise.all([
    canMoney ? loadCampaignSpendAction(client.id, campaign.id) : Promise.resolve(null),
    loadCampaignResults(client.id, campaign.id, { period: sp.period, from: sp.from, to: sp.to }, now),
  ]);
  if (!results.ok) notFound();

  return (
    <ModuleSurface label={campaign.name}>
      <SurfaceHeader
        title={campaign.name}
        summary={campaign.status === "ended" ? "Campaña finalizada." : campaign.status === "paused" ? "Campaña en pausa." : "Campaña activa."}
        actions={
          <>
            <Link href={`/clients/${client.id}/campaigns/resultados`} className={buttonClass({ size: "sm", variant: "tertiary" })}>
              Comparar campañas
            </Link>
            <ResultsPeriod period={results.period} months={results.periodMonths} defaultKey={lastClosedMonthKey(now, tz)} />
          </>
        }
      />
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto pb-6">
        <DataQualityBanner notice={results.dataQuality} />
        <CampaignResultsSection m={results.total} weeks={results.weeks} canMoney={results.canMoney} />
        {ledger && ledger.ok ? (
          <CampaignSpendSection
            clientId={client.id}
            campaignId={campaign.id}
            canEdit={canEditSpend}
            entries={ledger.entries}
            events={ledger.events}
            weeks={selectableWeeks(now, tz)}
            curYear={curYear}
            tz={tz}
          />
        ) : null}
      </div>
    </ModuleSurface>
  );
}
