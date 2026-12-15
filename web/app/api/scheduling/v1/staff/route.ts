import { authenticateScheduling } from "@/lib/schedulingApi";
import { toolResponse } from "@/lib/toolHttp";
import { staffTool } from "@worker/tools/scheduling/staff.js";

/**
 * GET /api/scheduling/v1/staff?site_id=&(service_id|service)=&bookable=true — active staff at
 * a site OWNED BY the resolved client. When a service is given (by `service_id` UUID or
 * `service` NAME), only staff who can perform it. MACHINE endpoint; foreign/unknown site_id → 404.
 *
 * `bookable=true` (optional) drops staff who hold no chair (takes_bookings = false, e.g. the
 * front desk) on BOTH paths — so the bot answering "which barbers are there?" sees only the
 * bookable team. Absent → behavior is exactly as before. Any other value → 400 invalid_request.
 *
 * Each item carries only public, non-PII fields: id, name, site_id, and the published
 * `public_title` / `public_bio` (null when empty). No photo, takes_bookings, internal title
 * or employee PII. Results are ordered by name, case- and accent-insensitive, identically on
 * both paths.
 */
export const dynamic = "force-dynamic";

// saas-3.1: a thin adapter — the logic is staffTool (src/tools), shared with the engine.
export async function GET(req: Request): Promise<Response> {
  const auth = await authenticateScheduling(req, "scheduling.read");
  if (!auth.ok) return auth.response;
  const p = new URL(req.url).searchParams;
  return toolResponse(
    await staffTool(auth.auth, { site_id: p.get("site_id"), service_id: p.get("service_id"), service: p.get("service"), bookable: p.get("bookable") }),
  );
}
