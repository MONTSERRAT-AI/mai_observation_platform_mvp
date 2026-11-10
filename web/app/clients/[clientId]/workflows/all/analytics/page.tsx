import { notFound, redirect } from "next/navigation";
import { resolveAiCostsAccess } from "@/lib/aiCosts";

/**
 * «Analíticas técnicas» was folded into COSTOS DE IA → Ejecuciones (the business view): same
 * numbers (executions, errors, by workflow, duration, Inbox sends) with periods and comparison.
 * Kept as a redirect so old links still land.
 *
 * The gate here is the SAME one the /costos-ia target applies (resolveAiCostsAccess — agency, or
 * analytics.view on this business, in THIS tenant, never the default client), run BEFORE the
 * redirect. A request the target would refuse now gets a 404 here instead of a redirect that leaks
 * the client path — a foreign tenant's agency must not even learn the client exists. (The earlier
 * gate only checked the permission, not the tenant, so a foreign agency slipped through to a
 * redirect; see navigationGates.test.ts.)
 */
export default async function LegacyWorkflowAnalyticsPage({ params }: { params: Promise<{ clientId: string }> }) {
  const { clientId } = await params;
  const access = await resolveAiCostsAccess(clientId);
  if (!access.ok) {
    if (access.status === 401) redirect("/login");
    notFound();
  }
  redirect(`/clients/${encodeURIComponent(clientId)}/costos-ia?vista=ejecuciones`);
}
