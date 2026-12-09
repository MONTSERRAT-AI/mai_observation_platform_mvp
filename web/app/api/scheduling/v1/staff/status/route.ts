import { authenticateScheduling } from "@/lib/schedulingApi";
import { toolResponse } from "@/lib/toolHttp";
import { staffStatusTool } from "@worker/tools/scheduling/staffStatus.js";

/**
 * GET /api/scheduling/v1/staff/status?site_id=&(staff_id|staff)=&date=YYYY-MM-DD[&days=1..14]
 * — MACHINE endpoint (scheduling.read). "¿Trabaja Falla hoy?" WITHOUT a service.
 *
 * Per local day of the site: whether the professional works (shift ∩ opening hours, minus
 * site closures and their own blocks), the shift time left, and — only when a block covers
 * the whole shift and a person chose it in the block form — its PUBLIC reason. No
 * appointment is read and no bookable time is given: slots depend on a service, so for
 * concrete times call /availability (with explain=true for the reasons). Same auth and
 * client → site → staff scoping as /availability; the internal block text never leaves.
 */
export const dynamic = "force-dynamic";

// saas-3.1: a thin adapter — the logic is staffStatusTool (src/tools), shared with the engine.
export async function GET(req: Request): Promise<Response> {
  const auth = await authenticateScheduling(req, "scheduling.read");
  if (!auth.ok) return auth.response;
  const p = new URL(req.url).searchParams;
  return toolResponse(
    await staffStatusTool(auth.auth, {
      site_id: p.get("site_id"), staff_id: p.get("staff_id"), staff: p.get("staff"), date: p.get("date"), days: p.get("days"),
    }),
  );
}
