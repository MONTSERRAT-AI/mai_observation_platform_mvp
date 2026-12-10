import { appointmentErrorResponse, authenticateScheduling, projectSingleAppointment, resolveLabelParams, schedulingError } from "@/lib/schedulingApi";
import { isUuid } from "@/lib/clientModuleValidation";
import { transitionStatus } from "@worker/scheduling/booking.js";
import { LEGACY_BOT_VALUE } from "@worker/scheduling/botValues.js";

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
 */
export const dynamic = "force-dynamic";

const REMINDER_CONFIRM_REASON = "Confirmada por el cliente desde el recordatorio";

const REFUSAL: Record<string, { code: string; message: string }> = {
  cancelled: { code: "appointment_cancelled", message: "This appointment was cancelled; it cannot be confirmed." },
  completed: { code: "appointment_completed", message: "This appointment is already completed." },
  no_show: { code: "appointment_no_show", message: "This appointment was marked as a no-show." },
};

async function readSource(req: Request): Promise<{ ok: true; source: string | null } | { ok: false }> {
  const raw = await req.text().catch(() => "");
  if (raw.trim() === "") return { ok: true, source: null };
  try {
    const body: unknown = JSON.parse(raw);
    if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false };
    const s = (body as Record<string, unknown>).source;
    if (s === undefined || s === null) return { ok: true, source: null };
    return s === "reminder" ? { ok: true, source: s } : { ok: false };
  } catch {
    return { ok: false };
  }
}

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  const auth = await authenticateScheduling(req, "scheduling.write");
  if (!auth.ok) return auth.response;
  const labels = resolveLabelParams(req);
  if (!labels.ok) return labels.response;
  const { id } = await params;
  if (!isUuid(id)) return schedulingError(400, "invalid_request", "appointment id must be a valid UUID.");
  const body = await readSource(req);
  if (!body.ok) return schedulingError(400, "invalid_request", 'The body is optional; when sent it must be {"source":"reminder"}.');

  const result = await transitionStatus("confirmed", {
    tenantId: auth.auth.tenantId,
    appointmentId: id,
    actorType: LEGACY_BOT_VALUE,
    scopeClientId: auth.auth.clientId,
    reason: body.source === "reminder" ? REMINDER_CONFIRM_REASON : null,
    idempotentRepeat: true,
    refuseIfStarted: true,
  });
  if (!result.ok) {
    const refusal = result.error === "invalid_transition" && result.from ? REFUSAL[result.from] : undefined;
    if (refusal) return schedulingError(409, refusal.code, refusal.message);
    if (result.error === "already_started") return schedulingError(409, "appointment_in_past", "This appointment has already started or passed; it cannot be confirmed.");
    return appointmentErrorResponse(result);
  }
  return Response.json({
    appointment: await projectSingleAppointment(auth.auth, result.value, labels),
    already_confirmed: result.deduped === true,
  });
}
