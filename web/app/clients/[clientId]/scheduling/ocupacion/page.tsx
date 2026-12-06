import { connection } from "next/server";
import { notFound } from "next/navigation";
import { loadOccupancyScreen } from "@/lib/occupancyScreen";
import { OccupancyPanel } from "@/components/scheduling/OccupancyPanel";
import { ResultsFrame } from "@/components/results/ResultsFrame";

/**
 * fase-5 B — the Ocupación screen (docs/ux/occupancy.md). Gating and the whole payload come from
 * `loadOccupancyScreen`: `agenda.view` under the scheduling module (an indistinguishable 404 on
 * failure), a professional login sees only itself, money only with `analytics.view`. Every number
 * is a sum of the metrics module's day rows (docs/data/metrics.md §2.7).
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
  const res = await loadOccupancyScreen(clientId, { period: sp.period, from: sp.from, to: sp.to, site: sp.site, pro: sp.pro, tab: sp.tab });
  if (!res.ok) notFound();
  return (
    <ResultsFrame clientId={res.view.clientId} current="occupancy">
      <OccupancyPanel view={res.view} />
    </ResultsFrame>
  );
}
