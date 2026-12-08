import { connection } from "next/server";
import { requireFullAccessOrLand } from "@/lib/access";
import { loadAlerts } from "@/lib/alertsView";
import { AlertsPage } from "@/components/alerts/AlertsList";

/**
 * /alertas — business alerts for MAI staff (saas-2.7, design saas-1 §12.1). The agency tier only
 * (a business member is sent to their own business); installation-wide alerts only for platform
 * administrators (web/lib/alertsView.ts). The last 100, open first.
 */
export const dynamic = "force-dynamic";

export default async function AlertasPage() {
  await connection();
  const scope = await requireFullAccessOrLand();
  const alerts = (await loadAlerts(scope, { limit: 100, openOnly: false })) ?? [];
  return <AlertsPage alerts={alerts} now={new Date().toISOString()} />;
}
