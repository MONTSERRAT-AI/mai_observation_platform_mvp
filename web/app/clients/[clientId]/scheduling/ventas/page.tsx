import { connection } from "next/server";
import { notFound } from "next/navigation";
import { loadSalesView } from "@/lib/salesData";
import { SalesPanel } from "@/components/scheduling/SalesPanel";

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
  return <SalesPanel view={res} />;
}
