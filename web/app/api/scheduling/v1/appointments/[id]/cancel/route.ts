import { authenticateScheduling } from "@/lib/schedulingApi";
import { readJsonBody, toolResponse } from "@/lib/toolHttp";
import { cancelAppointmentTool } from "@worker/tools/scheduling/changes.js";

/**
 * POST /api/scheduling/v1/appointments/{id}/cancel — cancel (status change; never a
 * physical delete). MACHINE endpoint. The {id} may be a UUID (unchanged) OR the literal
 * `by-time`, in which case the body identifies the appointment by
 * `phone`/`email`/`external_id` + `current_day` + `current_time` — a wrong id on cancel is
 * the most destructive transcription error, so that path never guesses. Body: { reason? }.
 */
export const dynamic = "force-dynamic";

// saas-3.1: a thin adapter — the logic is cancelAppointmentTool (src/tools), shared with the engine.
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  const auth = await authenticateScheduling(req, "scheduling.write");
  if (!auth.ok) return auth.response;
  const p = new URL(req.url).searchParams;
  const { id } = await params;
  return toolResponse(
    await cancelAppointmentTool(auth.auth, { appointmentId: id, body: await readJsonBody(req), tz: p.get("tz"), locale: p.get("locale") }),
  );
}
