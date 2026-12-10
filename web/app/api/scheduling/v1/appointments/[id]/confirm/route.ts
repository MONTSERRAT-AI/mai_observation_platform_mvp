import { authenticateScheduling } from "@/lib/schedulingApi";
import { toolResponse } from "@/lib/toolHttp";
import { confirmFromN8nTool } from "@worker/tools/scheduling/confirm.js";

/**
 * POST /api/scheduling/v1/appointments/{id}/confirm — MACHINE endpoint.
 *
 * rem-2 — the bot's «Confirmo» button on the appointment reminder:
 *   scheduled → confirmed                → 200 { appointment, already_confirmed: false }
 *   already confirmed                    → 200 { appointment, already_confirmed: true }  (nothing written)
 *   cancelled / completed / no_show      → 409 appointment_cancelled / appointment_completed / appointment_no_show
 *   already started (start_at ≤ now)     → 409 appointment_in_past
 *   not this client's (or no such id)    → 404 appointment_not_found
 * Optional JSON body `{ "source": "reminder" }` records the history entry «Confirmada por el
 * cliente desde el recordatorio». No body = a plain confirmation (no reason), as before.
 *
 * saas-3.4-0: while the client is on MAI (bridge active — never in production before 3.4) the tap is
 * handed to the engine instead → 202 { deferred_to: "assistant" }, nothing confirmed, so n8n sends
 * no fixed text (src/assistant/reminderTaps.ts).
 */
export const dynamic = "force-dynamic";

// saas-3.4-0: a thin adapter — the logic is in src/tools (confirmAppointmentTool is shared with the engine).
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  const auth = await authenticateScheduling(req, "scheduling.write");
  if (!auth.ok) return auth.response;
  const p = new URL(req.url).searchParams;
  const { id } = await params;
  const bodyText = await req.text().catch(() => "");
  return toolResponse(await confirmFromN8nTool(auth.auth, { appointmentId: id, bodyText, tz: p.get("tz"), locale: p.get("locale") }));
}
