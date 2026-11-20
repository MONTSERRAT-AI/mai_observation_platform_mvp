import { connection } from "next/server";
import { notFound } from "next/navigation";
import { loadSalesView } from "@/lib/salesData";
import { SalesPanel } from "@/components/scheduling/SalesPanel";
import { ResultsFrame } from "@/components/results/ResultsFrame";
import { resultsQaEnabled, resultsQaState, resultsQaCanMoney } from "@/lib/resultsQa";
import { makeSalesReferenceFixture } from "@/lib/salesReferenceFixture";
import { salesWithoutMoney } from "@/lib/salesResults";

/**
 * PHASE 4 §3 — «Qué se vende» (client level, in the Agenda area beside Ocupación). Gating + the whole
 * payload come from `loadSalesView`: `agenda.view` under the scheduling module (indistinguishable 404
 * on failure), a Staff login sees only its own rows, and money only with `analytics.view`.
 */
export default async function VentasPage({
  params,
  searchParams,
}: {
  params: Promise<{ clientId: string }>;
  searchParams: Promise<Record<string, string | undefined>>;
}) {
  await connection();
  const { clientId } = await params;
  const sp = await searchParams;
  const res = await loadSalesView(clientId, { period: sp.period, from: sp.from, to: sp.to, pro: sp.pro });
  if (!res.ok) notFound();
  const canMoney = resultsQaCanMoney(res.canMoney, sp);
  // The real access gate always runs first. A Staff session keeps its real, own-only rows.
  const view = resultsQaEnabled() && sp.qaData !== "real" && !res.isStaff
    ? { ...makeSalesReferenceFixture(resultsQaState(sp), canMoney), clientId }
    : canMoney ? res : salesWithoutMoney(res);
  return <ResultsFrame clientId={clientId} current="sales"><SalesPanel view={view} /></ResultsFrame>;
}
