import { authenticateScheduling } from "@/lib/schedulingApi";
import { toolResponse } from "@/lib/toolHttp";
import { servicesTool } from "@worker/tools/scheduling/services.js";

/**
 * GET /api/scheduling/v1/services?site_id=[&featured=true] — services enabled at a site
 * OWNED BY the resolved client. MACHINE endpoint; a foreign/unknown/invalid site_id → the
 * generic 404 (never lists another client's services).
 *
 * FEATURED (E-2): each service carries `featured`, and featured services are returned FIRST
 * so a caller reading the list in order naturally leads with them. `?featured=true` narrows
 * to only the featured ones — EXCEPT when the client has marked none, where it falls back to
 * the FULL list rather than an empty one, so an agent is never left with nothing to offer.
 */
export const dynamic = "force-dynamic";

// saas-3.1: a thin adapter — the logic is servicesTool (src/tools), shared with the engine.
export async function GET(req: Request): Promise<Response> {
  const auth = await authenticateScheduling(req, "scheduling.read");
  if (!auth.ok) return auth.response;
  const p = new URL(req.url).searchParams;
  return toolResponse(await servicesTool(auth.auth, { site_id: p.get("site_id"), featured: p.get("featured") }));
}
