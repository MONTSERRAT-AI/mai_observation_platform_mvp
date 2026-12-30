import { z } from "zod";
import { INVALID_JSON, toolOk, type JsonBody, type ToolOutcome, type ToolScope, writerValue } from "../outcome.js";
import {
  appointmentFailure,
  bookingErrorKind,
  projectSingleAppointment,
  resolveLabels,
  schedulingFailure,
  slotRefusal,
  staffNameMap,
} from "./common.js";
import { buildAlternatives, offGridHint } from "../lib/bookingAlternatives.js";
import { nearestTimesHint, resolveAppointmentTarget, resolveStaffParam, resolveStartParam } from "./params.js";
import { rescheduleAppointment, transitionStatus } from "../../scheduling/booking.js";
import { getSiteById } from "../../db/repositories/scheduling/sites.js";
import { getAppointmentById } from "../../db/repositories/scheduling/appointments.js";

/**
 * cancelar_cita and reprogramar_cita — POST /api/scheduling/v1/appointments/{id}/(cancel|reschedule).
 * saas-3.1: the routes' logic, moved verbatim. `appointmentId` is either a UUID (unchanged) or the
 * literal `by-time` (BY_TIME), in which case the body identifies the appointment by
 * `phone`/`email`/`external_id` + `current_day` + `current_time` — a wrong id is the most
 * destructive transcription error, so that path never guesses.
 */

export interface CancelAppointmentInput {
  /** Internal engine evidence only. Never read from a request body or the model. */
  confirmed?: { id: string; askedAt: Date };
  /** The path segment: a UUID or `by-time`. */
  appointmentId: string;
  /** Optional on the UUID path; no / invalid JSON is tolerated (treated as `{}`). */
  body: JsonBody;
  tz?: string | null;
  locale?: string | null;
}

/** Cancel (a status change; never a physical delete). Body: { reason?, phone?, email?, external_id?,
 *  current_day?, current_time? }. */
export async function cancelAppointmentTool(scope: ToolScope, input: CancelAppointmentInput): Promise<ToolOutcome> {
  const labelsStep = resolveLabels(input.tz, input.locale);
  if (!labelsStep.ok) return labelsStep;
  const labels = labelsStep.value;

  // Body is optional on the UUID path (existing callers). Tolerate no/invalid JSON.
  const b = (input.body === INVALID_JSON ? {} : ((input.body ?? {}) as {
    reason?: unknown; phone?: string; email?: string; external_id?: string; current_day?: string; current_time?: string;
  }));

  const target = await resolveAppointmentTarget(scope, input.appointmentId, {
    phone: b.phone, email: b.email, externalId: b.external_id, currentDay: b.current_day, currentTime: b.current_time,
  });
  if (!target.ok) return target;
  if (input.confirmed && input.confirmed.id !== target.value) {
    return schedulingFailure("not_found", "appointment_not_found", "La cita cambió. Consulta la agenda y vuelve a confirmar.");
  }
  const reason = typeof b.reason === "string" ? b.reason : null;

  const result = await transitionStatus("cancelled", {
    tenantId: scope.tenantId,
    appointmentId: target.value,
    unchangedSince: input.confirmed?.askedAt,
    actorType: writerValue(scope),
    reason,
    scopeClientId: scope.clientId,
  });
  if (!result.ok) return appointmentFailure(result);
  return toolOk({ appointment: await projectSingleAppointment(scope, result.value, labels) });
}

export const RescheduleAppointmentBody = z.object({
  // §3 identify (only when the path segment is `by-time`):
  phone: z.string().max(64).optional(),
  email: z.string().max(256).optional(),
  external_id: z.string().max(256).optional(),
  current_day: z.string().max(10).optional(),
  current_time: z.string().max(16).optional(),
  // new slot (§2):
  start_at: z.string().min(1).optional(),
  day: z.string().max(10).optional(),
  time: z.string().max(16).optional(),
  // new staff:
  staff_id: z.string().uuid().optional(),
  staff: z.string().max(256).optional(),
});

export interface RescheduleAppointmentInput {
  /** The path segment: a UUID or `by-time`. */
  appointmentId: string;
  /** The JSON body (see RescheduleAppointmentBody), or INVALID_JSON. */
  body: JsonBody;
  tz?: string | null;
  locale?: string | null;
}

/**
 * Move an appointment to a new start (and optionally a new staff), keeping the SAME id. Re-validates
 * availability for the new interval and records old→new in an event. The NEW slot may be `start_at`
 * (ISO) OR `day` + `time` (site-local); the new staff `staff_id` OR `staff` (name), omitted = keep.
 */
export async function rescheduleAppointmentTool(scope: ToolScope, input: RescheduleAppointmentInput): Promise<ToolOutcome> {
  const labelsStep = resolveLabels(input.tz, input.locale);
  if (!labelsStep.ok) return labelsStep;
  const labels = labelsStep.value;

  if (input.body === INVALID_JSON) return schedulingFailure("unprocessable", "invalid_body", "Request body must be valid JSON.");
  const parsed = RescheduleAppointmentBody.safeParse(input.body);
  if (!parsed.success) return schedulingFailure("unprocessable", "invalid_body", parsed.error.issues[0]?.message ?? "Invalid body.");
  const b = parsed.data;

  // Identify the appointment (UUID path OR by-time from the body).
  const target = await resolveAppointmentTarget(scope, input.appointmentId, {
    phone: b.phone, email: b.email, externalId: b.external_id, currentDay: b.current_day, currentTime: b.current_time,
  });
  if (!target.ok) return target;

  // Need the appointment's SITE tz to interpret a local day+time (and for the response).
  const appt = await getAppointmentById(scope.tenantId, target.value);
  if (!appt || appt.client_id !== scope.clientId) {
    return schedulingFailure("not_found", "appointment_not_found", "No appointment with that id exists for this client. Call GET /api/scheduling/v1/appointments to list valid ids.");
  }
  const siteTz = (await getSiteById(scope.tenantId, appt.site_id))?.timezone ?? "UTC";

  const start = resolveStartParam(b.start_at, b.day, b.time, siteTz);
  if (!start.ok) return start;
  const stf = await resolveStaffParam(scope, appt.site_id, b.staff_id, b.staff);
  if (!stf.ok) return stf;

  const result = await rescheduleAppointment({
    tenantId: scope.tenantId,
    appointmentId: target.value,
    startAt: start.value,
    staffId: stf.value,
    actorType: writerValue(scope),
    scopeClientId: scope.clientId,
  });
  if (!result.ok) {
    if (result.error === "unavailable" || result.error === "no_staff" || result.error === "conflict_slot") {
      const hint = await nearestTimesHint(scope, appt.site_id, appt.service_id, stf.value, start.value, siteTz, labels.locale);
      // FASE 3 (ADDITIVE): nearest valid starts on the booking grid for THIS move — the
      // appointment's own time is free for it and its booked duration is what must fit.
      const alternatives = await buildAlternatives({
        tenantId: scope.tenantId, siteId: appt.site_id, serviceId: appt.service_id, staffId: stf.value ?? appt.staff_id, at: start.value,
        excludeAppointmentId: appt.id,
        timingOverride: { durationMin: appt.duration_min_snapshot, bufferBeforeMin: appt.buffer_before_min_snapshot, bufferAfterMin: appt.buffer_after_min_snapshot },
        nameById: await staffNameMap(scope.tenantId, appt.site_id), tz: labels.tzOverride ?? siteTz, locale: labels.locale,
      });
      return slotRefusal(bookingErrorKind(result.error), result.error, result.message + offGridHint(alternatives) + hint, alternatives);
    }
    return appointmentFailure(result);
  }
  return toolOk({ appointment: await projectSingleAppointment(scope, result.value, labels) });
}
