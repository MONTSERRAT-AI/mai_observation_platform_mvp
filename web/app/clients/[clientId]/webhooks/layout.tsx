import { notFound, redirect } from "next/navigation";
import { resolveOutboundAccess } from "@/lib/outboundApi";
import { getClientById } from "@worker/db/repositories/clients.js";
import { getClientTimezone } from "@worker/db/repositories/pipeline.js";
import { listServices } from "@worker/db/repositories/scheduling/services.js";
import { listStaff } from "@worker/db/repositories/scheduling/staff.js";
import { listSites } from "@worker/db/repositories/scheduling/sites.js";
import type { CatalogOption, OutboundCatalog } from "@/lib/outbound/types";
import { OutboundDataProvider } from "@/components/outbound/OutboundData";

/**
 * hooks-2 — «Envíos a otras apps» (outbound webhooks). Access GATE in the LAYOUT (same reason as
 * Costos de IA): a refused request is a real 404 (401 → /login) before anything streams, for the
 * list, /nueva and /editar/<id> alike. Rule = resolveOutboundAccess, the one the JSON API uses:
 * the agency or the client's Dueño (`automations.outbound.manage`), never the default client.
 *
 * Then, server-side, what only the server knows: the client's name, its site timezone and its
 * catalog (services / staff / sites, INACTIVE rows included — a saved filter may still point at
 * them; listStaff, never the admin read: no personal data). Plain {id,name,active} only. The layout
 * never branches on pathname (App Router reuses it across the sibling routes).
 */
export default async function ClientWebhooksLayout({
  params,
  children,
}: {
  params: Promise<{ clientId: string }>;
  children: React.ReactNode;
}) {
  const { clientId } = await params;
  const access = await resolveOutboundAccess(clientId);
  if (!access.ok) {
    if (access.status === 401) redirect("/login");
    notFound();
  }
  const { tenantId } = access.ctx;
  const [client, timeZone, services, staff, sites] = await Promise.all([
    getClientById({ tenantId, clientId }),
    getClientTimezone(tenantId, clientId),
    listServices(tenantId, clientId, true),
    listStaff(tenantId, { clientId, includeInactive: true }),
    listSites(tenantId, { clientId, includeInactive: true }),
  ]);
  if (!client) notFound();
  const opt = (r: { id: string; name: string; active: boolean }): CatalogOption => ({ id: r.id, name: r.name, active: r.active });
  const catalog: OutboundCatalog = { services: services.map(opt), staff: staff.map(opt), sites: sites.map(opt) };
  return (
    <OutboundDataProvider clientId={clientId} clientName={client.name} timeZone={timeZone} catalog={catalog}>
      {children}
    </OutboundDataProvider>
  );
}
