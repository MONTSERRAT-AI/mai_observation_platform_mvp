import { authenticateScheduling } from "@/lib/schedulingApi";
import { projectPublicSite } from "@/lib/publicBookingApi";
import { listAssistantSites } from "@worker/tools/scheduling/sites.js";

/**
 * GET /api/scheduling/v1/sites — active sites for the RESOLVED client only.
 * MACHINE endpoint (Bearer token + X-Workflow-Ref). Tenant AND client are derived
 * from the token+workflow, never input — a token never lists another client's sites.
 *
 * Besides the ids, each site carries what an assistant needs to answer "¿a qué hora
 * abren?" from the agenda itself (edited in Horarios y ausencias), never from a prompt:
 * the weekly hours as the booking page shows them, the public contact, and the
 * whole-site closures of the next SITE_CLOSURE_WINDOW_DAYS days with their PUBLIC
 * reason only (the internal block text is never read). The hours and closures come from
 * listAssistantSites (src/tools/scheduling/sites.ts), the same function the engine's prompt uses.
 */
export const dynamic = "force-dynamic";

export async function GET(req: Request): Promise<Response> {
  const auth = await authenticateScheduling(req, "scheduling.read");
  if (!auth.ok) return auth.response;
  const { sites, closures_window_days } = await listAssistantSites({
    tenantId: auth.auth.tenantId,
    clientId: auth.auth.clientId,
    now: new Date(),
  });
  const out = sites.map(({ row: s, hours, upcoming_closures }) => {
    const pub = projectPublicSite(s);
    return {
      id: s.id,
      slug: s.slug,
      name: s.name,
      address: s.address,
      timezone: s.timezone,
      scheduling_config: s.scheduling_config,
      hours,
      closed_weekdays: pub.closed_weekdays,
      whatsapp: pub.whatsapp,
      directions_url: pub.directions_url,
      upcoming_closures,
    };
  });
  return Response.json({ sites: out, closures_window_days });
}
