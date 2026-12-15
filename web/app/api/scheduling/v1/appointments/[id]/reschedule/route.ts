import { authenticateScheduling } from "@/lib/schedulingApi";
import { readJsonBody, toolResponse } from "@/lib/toolHttp";
import { rescheduleAppointmentTool } from "@worker/tools/scheduling/changes.js";

/**
 * POST /api/scheduling/v1/appointments/{id}/reschedule — move an appointment to a new start
 * (and optionally a new staff), keeping the SAME id. Re-validates availability for the new
 * interval and records old→new in an event. MACHINE endpoint. SEMANTIC alternatives:
 *   - {id} may be a UUID OR the literal `by-time`, then the body identifies the appointment
 *     by `phone`/`email`/`external_id` + `current_day` + `current_time`.
 *   - the NEW slot may be `start_at` (ISO) OR `day` + `time` (site-local).
 *   - the new staff may be `staff_id` OR `staff` (name); omit to keep the current staff.
 */
export const dynamic = "force-dynamic";

// saas-3.1: a thin adapter — the logic is rescheduleAppointmentTool (src/tools), shared with the engine.
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  const auth = await authenticateScheduling(req, "scheduling.write");
  if (!auth.ok) return auth.response;
  const p = new URL(req.url).searchParams;
  const { id } = await params;
  return toolResponse(
    await rescheduleAppointmentTool(auth.auth, { appointmentId: id, body: await readJsonBody(req), tz: p.get("tz"), locale: p.get("locale") }),
  );
}
