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

/**
 * PHASE 4 — one campaign: its «Inversión» (spend by week). Gating: `campaigns.view` under the
 * campaigns module (Staff 404'd; any failure is an indistinguishable 404). SPEND is money: it is
 * loaded — and so present in the payload — ONLY for a viewer with `analytics.view` (agency, Dueño);
 * the add/edit/delete controls additionally need `campaigns.manage`. The actions re-check all of it.
 */
export default async function CampaignPage({
  params,
}: {
  params: Promise<{ clientId: string; campaignId: string }>;
}) {
  await connection();
  const { clientId, campaignId } = await params;
  const { scope, client } = await requireClientModulePage(clientId, "campaigns", RESULTS_READ);
  if (!isUuid(campaignId)) notFound();
  const campaign = await getCampaignById(scope.tenantId, client.id, campaignId);
  if (!campaign) notFound();

  const canMoney = can(scope, MONEY_PERMISSION, client.id);
  const canEditSpend = canMoney && can(scope, "campaigns.manage", client.id);
  const tz = await getClientTimezone(scope.tenantId, client.id);
  const now = new Date();
  const curYear = utcToZonedParts(now, tz).year;
  const ledger = canMoney ? await loadCampaignSpendAction(client.id, campaign.id) : null;

  return (
    <ModuleSurface label={campaign.name}>
      <SurfaceHeader
        title={campaign.name}
        summary={campaign.status === "ended" ? "Campaña finalizada." : campaign.status === "paused" ? "Campaña en pausa." : "Campaña activa."}
        actions={
          <Link href={`/clients/${client.id}/campaigns?vista=campanas`} className={buttonClass({ size: "sm", variant: "tertiary" })}>
            Volver a campañas
          </Link>
        }
      />
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto pb-6">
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
