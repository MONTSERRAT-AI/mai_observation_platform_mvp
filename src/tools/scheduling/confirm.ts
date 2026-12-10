import { toolAccepted, toolOk, type Step, type ToolOutcome, type ToolScope } from "../outcome.js";
import { appointmentFailure, projectSingleAppointment, resolveLabels, schedulingFailure } from "./common.js";
import { isUuid } from "../lib/uuid.js";
import { transitionStatus } from "../../scheduling/booking.js";
import { LEGACY_BOT_VALUE } from "../../scheduling/botValues.js";
import { assistantRoutingForNamespace } from "../../assistant/bridge.js";
import { recordReminderTap, REMINDER_CONFIRM_REASON } from "../../assistant/reminderTaps.js";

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

// The history entry of a reminder confirmation (defined with the bridge rule that reads it back).
export { REMINDER_CONFIRM_REASON };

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

type Labels = Extract<ReturnType<typeof resolveLabels>, { ok: true }>["value"];

/** The input checks, in their order: labels → id → body. */
function validateConfirmInput(input: ConfirmAppointmentInput): Step<{ labels: Labels; source: string | null }> {
  const labelsStep = resolveLabels(input.tz, input.locale);
  if (!labelsStep.ok) return labelsStep;
  if (!isUuid(input.appointmentId)) return schedulingFailure("bad_request", "invalid_request", "appointment id must be a valid UUID.");
  const body = readSource(input.bodyText);
  if (!body.ok) return schedulingFailure("bad_request", "invalid_request", 'The body is optional; when sent it must be {"source":"reminder"}.');
  return { ok: true, value: { labels: labelsStep.value, source: body.source } };
}

/** Confirm the appointment. The engine calls this directly; it always confirms. */
export async function confirmAppointmentTool(scope: ToolScope, input: ConfirmAppointmentInput): Promise<ToolOutcome> {
  const valid = validateConfirmInput(input);
  if (!valid.ok) return valid;
  const body = valid.value;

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
    appointment: await projectSingleAppointment(scope, result.value, body.labels),
    already_confirmed: result.deduped === true,
  });
}

/** The 202 body while the bridge defers a tap: no `appointment`, no `error` — n8n's «¿Cita
 *  confirmada?» reads «not 200» and «Contexto del botón» falls back without failing. */
export const DEFERRED_TO_ASSISTANT = { deferred_to: "assistant" } as const;

/**
 * saas-3.4-0 (option C) — the route n8n calls (POST /appointments/:id/confirm). Same checks and
 * answers as confirmAppointmentTool, EXCEPT while the 2.6 bridge is active for the call's thread
 * namespace (client on 'mai' with an available engine — never in production before 3.4): then the
 * tap is recorded for the engine and nothing is confirmed → 202 DEFERRED_TO_ASSISTANT, so n8n sends
 * no fixed text (src/assistant/reminderTaps.ts explains the whole path). Routing unreadable → it
 * confirms as before (the bridge's fail-safe: n8n answers).
 */
export async function confirmFromN8nTool(
  scope: ToolScope,
  input: ConfirmAppointmentInput,
  // Tests only: the routing read (the route never passes it).
  deps: { routing: typeof assistantRoutingForNamespace } = { routing: assistantRoutingForNamespace },
): Promise<ToolOutcome> {
  const valid = validateConfirmInput(input);
  if (!valid.ok) return valid;
  const routing = await deps.routing(scope.tenantId, scope.workflowRef);
  if (routing.relay) {
    await recordReminderTap(scope, input.appointmentId);
    return toolAccepted({ ...DEFERRED_TO_ASSISTANT });
  }
  return confirmAppointmentTool(scope, input);
}
