import { connection } from "next/server";
import { notFound } from "next/navigation";
import Link from "next/link";
import { loadCampaignComparison } from "@/lib/campaignResultsData";
import { lastClosedMonthKey } from "@/lib/campaignMetrics";
import { ModuleSurface, SurfaceHeader } from "@/components/ui/module/ModuleSurface";
import { buttonClass } from "@/components/ui/controls";
import { EmptyState } from "@/components/ui/module/States";
import { CampaignComparisonTable, DataQualityBanner, ResultsPeriod } from "@/components/campaigns/CampaignResults";

/**
 * PHASE 4 §2 — «Resultados»: every campaign side by side for one period (default the last closed
 * month). The whole payload — gating (campaigns.view; Staff 404'd) and the money strip for a viewer
 * without analytics.view — comes from `loadCampaignComparison`.
 */
export default async function CampaignComparisonPage({
  params,
  searchParams,
}: {
  params: Promise<{ clientId: string }>;
  searchParams: Promise<Record<string, string | undefined>>;
}) {
  await connection();
  const { clientId } = await params;
  const sp = await searchParams;
  const now = new Date();
  const res = await loadCampaignComparison(clientId, { period: sp.period, from: sp.from, to: sp.to }, now);
  if (!res.ok) notFound();
  // Carry the period into each campaign link so the drill-down shows the same window.
  const q = new URLSearchParams();
  if (sp.period) q.set("period", sp.period);
  if (sp.period === "custom" && sp.from && sp.to) {
    q.set("from", sp.from);
    q.set("to", sp.to);
  }
  const query = q.toString() ? `?${q.toString()}` : "";

  return (
    <ModuleSurface label="Resultados de campañas">
      <SurfaceHeader
        title="Resultados de campañas"
        summary={res.canMoney ? "Cuánto se invirtió, cuántos leads llegaron y cuánto se cobró, por campaña." : "Cuántos leads llegó a traer cada campaña y hasta dónde avanzaron."}
        actions={
          <>
            <Link href={`/clients/${res.clientId}/campaigns?vista=campanas`} className={buttonClass({ size: "sm", variant: "tertiary" })}>
              Volver a campañas
            </Link>
            <ResultsPeriod period={res.period} months={res.periodMonths} defaultKey={lastClosedMonthKey(now, res.tz)} />
          </>
        }
      />
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto pb-6">
        <DataQualityBanner notice={res.dataQuality} />
        {res.rows.length === 0 ? (
          <EmptyState title="Aún no hay campañas" body="Crea una campaña y asígnale sus anuncios para ver aquí sus resultados." />
        ) : (
          <div className="mt-3">
            <CampaignComparisonTable clientId={res.clientId} rows={res.rows} total={res.total} canMoney={res.canMoney} query={query} />
          </div>
        )}
      </div>
    </ModuleSurface>
  );
}
