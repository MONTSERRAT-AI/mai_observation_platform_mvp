import { toolOk, type ToolOutcome, type ToolScope } from "../outcome.js";
import { appointmentFailure, projectSingleAppointment, resolveLabels, schedulingFailure } from "./common.js";
import { isUuid } from "../lib/uuid.js";
import { transitionStatus } from "../../scheduling/booking.js";
import { LEGACY_BOT_VALUE } from "../../scheduling/botValues.js";

/**
 * The reminder's «Confirmo» button — POST /api/scheduling/v1/appointments/{id}/confirm (rem-2).
 * saas-3.4-0: the route's logic, moved verbatim so the engine (a separate service) confirms through
 * the SAME function n8n's «Confirmar cita (recordatorio)» reaches over HTTP.
 *
 *   scheduled → confirmed                → 200 { appointment, already_confirmed: false }
 *   already confirmed                    → 200 { appointment, already_confirmed: true }  (nothing written)
 *   cancelled / completed / no_show      → 409 appointment_cancelled / appointment_completed / appointment_no_show
 *   already started (start_at ≤ now)     → 409 appointment_in_past
 *   not this client's (or no such id)    → 404 appointment_not_found
 *
 * The body is optional: empty = a plain confirmation (no reason); `{"source":"reminder"}` records the
 * history entry «Confirmada por el cliente desde el recordatorio». It is taken as the RAW text
 * because an empty body is valid here (a JSON parser would call it invalid).
 */

export const REMINDER_CONFIRM_REASON = "Confirmada por el cliente desde el recordatorio";

const REFUSAL: Record<string, { code: string; message: string }> = {
  cancelled: { code: "appointment_cancelled", message: "This appointment was cancelled; it cannot be confirmed." },
  completed: { code: "appointment_completed", message: "This appointment is already completed." },
  no_show: { code: "appointment_no_show", message: "This appointment was marked as a no-show." },
};

export interface ConfirmAppointmentInput {
  /** The path segment; must be a UUID. */
  appointmentId: string;
  /** The raw request body: "" (or absent) = no body. */
  bodyText?: string | null;
  tz?: string | null;
  locale?: string | null;
}

function readSource(raw: string | null | undefined): { ok: true; source: string | null } | { ok: false } {
  if ((raw ?? "").trim() === "") return { ok: true, source: null };
  try {
    const body: unknown = JSON.parse(raw as string);
    if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false };
    const s = (body as Record<string, unknown>).source;
    if (s === undefined || s === null) return { ok: true, source: null };
    return s === "reminder" ? { ok: true, source: s } : { ok: false };
  } catch {
    return { ok: false };
  }
}

export async function confirmAppointmentTool(scope: ToolScope, input: ConfirmAppointmentInput): Promise<ToolOutcome> {
  const labelsStep = resolveLabels(input.tz, input.locale);
  if (!labelsStep.ok) return labelsStep;
  if (!isUuid(input.appointmentId)) return schedulingFailure("bad_request", "invalid_request", "appointment id must be a valid UUID.");
  const body = readSource(input.bodyText);
  if (!body.ok) return schedulingFailure("bad_request", "invalid_request", 'The body is optional; when sent it must be {"source":"reminder"}.');

  const result = await transitionStatus("confirmed", {
    tenantId: scope.tenantId,
    appointmentId: input.appointmentId,
    actorType: LEGACY_BOT_VALUE,
    scopeClientId: scope.clientId,
    reason: body.source === "reminder" ? REMINDER_CONFIRM_REASON : null,
    idempotentRepeat: true,
    refuseIfStarted: true,
  });
  if (!result.ok) {
    const refusal = result.error === "invalid_transition" && result.from ? REFUSAL[result.from] : undefined;
    if (refusal) return schedulingFailure("conflict", refusal.code, refusal.message);
    if (result.error === "already_started") return schedulingFailure("conflict", "appointment_in_past", "This appointment has already started or passed; it cannot be confirmed.");
    return appointmentFailure(result);
  }
  return toolOk({
    appointment: await projectSingleAppointment(scope, result.value, labelsStep.value),
    already_confirmed: result.deduped === true,
  });
}
