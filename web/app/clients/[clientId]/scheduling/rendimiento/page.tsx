import { connection } from "next/server";
import { notFound } from "next/navigation";
import { loadPerformanceView } from "@/lib/performanceData";
import { PerformancePanel } from "@/components/scheduling/PerformancePanel";
import { ResultsFrame } from "@/components/results/ResultsFrame";

/**
 * fase-4 — «Mi rendimiento» (a professional's home: only its own numbers) and «Rendimiento por
 * profesional» (Dueño, agency: any professional + the team). Gating and the whole payload come from
 * `loadPerformanceView` (web/lib/performanceAccess.ts is the rule); any failure is a 404.
 */
export default async function RendimientoPage({
  params,
  searchParams,
}: {
  params: Promise<{ clientId: string }>;
  searchParams: Promise<Record<string, string | undefined>>;
}) {
  await connection();
  const { clientId } = await params;
  const sp = await searchParams;
  const res = await loadPerformanceView(clientId, { period: sp.period, from: sp.from, to: sp.to, pro: sp.pro });
  if (!res.ok) notFound();
  return (
    <ResultsFrame clientId={res.clientId} current="performance">
      <PerformancePanel view={res} />
    </ResultsFrame>
  );
}
