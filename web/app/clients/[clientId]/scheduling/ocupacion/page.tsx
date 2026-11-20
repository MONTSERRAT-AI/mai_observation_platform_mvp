import { connection } from "next/server";
import { notFound } from "next/navigation";
import { loadOccupancyView } from "@/lib/occupancyData";
import { OccupancyPanel } from "@/components/scheduling/OccupancyPanel";
import { ResultsFrame } from '@/components/results/ResultsFrame';
import { resultsQaEnabled, resultsQaState } from '@/lib/resultsQa';
import { makeOccupancyReferenceFixture } from '@/lib/occupancyReference';

/**
 * JP-8 §3 — the Ocupación screen (client level, in the Agenda area). Gating + the whole payload come
 * from `loadOccupancyView`: `agenda.view` under the scheduling module (indistinguishable 404 on
 * failure), a staff login sees only its own site + row, and money is attached only for a viewer with
 * `analytics.view`. Every number traces to the rollup, which traces to the availability engine.
 */
export default async function OcupacionPage({
  params,
  searchParams,
}: {
  params: Promise<{ clientId: string }>;
  searchParams: Promise<Record<string, string | undefined>>;
}) {
  await connection();
  const { clientId } = await params;
  const sp = await searchParams;
  const qa=resultsQaEnabled();
  const res = await loadOccupancyView(clientId, { vista:sp.vista,month:sp.mes,g: sp.g, d: sp.d, site: sp.site, staff: sp.staff, hideMoney:qa&&sp.qaMoney==='0' });
  if (!res.ok) notFound();
  // The fixture comes after the real client/module/site/professional gate. It
  // never expands an account's access, and is unavailable outside explicit QA.
  const view=qa&&sp.qaData!=='real'?makeOccupancyReferenceFixture(resultsQaState(sp),res.view.canMoney,{
    isStaff:res.view.isStaff,staffId:res.view.isStaff?res.view.heatmapStaffId??res.view.rows[0]?.staffId:sp.staff,
    anchor:sp.d,siteId:res.view.selectedSiteId??undefined,vista:sp.vista,g:sp.g,month:sp.mes,
  }):res.view;
  return <ResultsFrame clientId={res.clientId} current="occupancy"><OccupancyPanel clientId={res.clientId} clientName={res.clientName} canSites={res.canSites} view={view} /></ResultsFrame>;
}
