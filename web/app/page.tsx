import { connection } from "next/server";
import { requireFullAccessOrLand } from "@/lib/access";
import { getServerSession } from "@/lib/session";
import { buildAgencyHome } from "@/lib/agencyHome";
import { AgencyHomeView } from "@/components/home/AgencyHomeView";
import { loadAlerts } from "@/lib/alertsView";

/**
 * `/` — the agency's landing (the header logo links here): what needs attention, each business
 * with its doors (Inbox, value dashboard, agenda), and the agency tools with one status line.
 * Owner/admin only: a member is sent to their own business (requireFullAccessOrLand). saas-C1: n8n
 * is optional (legacy bots only), so a tenant without an n8n connection gets the same home — that
 * is where a new business is created («＋ Nuevo negocio»).
 */
export default async function HomePage() {
  await connection();
  const scope = await requireFullAccessOrLand();
  const { tenantId } = scope;

  const [home, session, alerts] = await Promise.all([
    buildAgencyHome(tenantId),
    getServerSession(),
    // saas-2.7: the «Alertas» panel (open alerts only; web/lib/alertsView.ts decides the audience).
    loadAlerts(scope, { limit: 5, openOnly: true }).catch(() => null),
  ]);
  const firstName = session?.user?.name?.trim().split(/\s+/)[0] ?? null;
  return <AgencyHomeView home={home} firstName={firstName} today={new Date().toISOString()} alerts={alerts} />;
}
