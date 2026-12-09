import { toolError, type Step, type ToolFailure, type ToolFailureKind, type ToolScope } from "../outcome.js";
import { isUuid } from "../lib/uuid.js";
import { localTimeFields, isValidTimeZone, isSupportedLocale, DEFAULT_LABEL_LOCALE } from "../lib/localTime.js";
import type { AppointmentRow } from "../../db/repositories/scheduling/appointments.js";
import type { BookingError } from "../../scheduling/booking.js";
import { getSiteById, type SiteRow } from "../../db/repositories/scheduling/sites.js";
import { getStaffById, listStaff } from "../../db/repositories/scheduling/staff.js";
import { getContactCardById } from "../../db/repositories/contactIdentities.js";

/**
 * saas-3.1 — what every scheduling tool shares (moved out of web/lib/schedulingApi.ts, which keeps
 * only the HTTP side: Bearer + X-Workflow-Ref auth, the Response wrappers and the public rate limit).
 * Post-AUTH resource errors are SPECIFIC (the caller already has full access to this client's data,
 * so naming the resource leaks nothing), and another client's row is indistinguishable from a
 * nonexistent one.
 */

/** Only tenant + client are read; any richer scope (the web auth) fits. */
export type ClientScope = Pick<ToolScope, "tenantId" | "clientId">;

/** The `{ error: { code, message } }` refusal of the scheduling tools. */
export const schedulingFailure = (kind: ToolFailureKind, code: string, message: string): ToolFailure =>
  toolError(kind, code, message);

/** A refused booking / reschedule: the usual error (unchanged) plus, ADDITIVELY, the nearest valid
 *  starts on the booking grid (FASE 3 · bookingAlternatives). */
export function slotRefusal(kind: ToolFailureKind, code: string, message: string, alternatives: unknown | null): ToolFailure {
  return toolError(kind, code, message, alternatives ? { alternatives } : undefined);
}

/** id → name for every staff of a site (incl. inactive), for read-aloud staff names. */
export async function staffNameMap(tenantId: string, siteId: string): Promise<Map<string, string | null>> {
  const rows = await listStaff(tenantId, { siteId, includeInactive: true });
  return new Map(rows.map((r) => [r.id, r.name] as const));
}

/**
 * Resolve a `site_id` value to a site OWNED BY the scope's client:
 *   - malformed UUID              → bad_request invalid_request (a client mistake, never a 404)
 *   - unknown / another client's  → not_found site_not_found  (actionable: list valid ids)
 *   - exists but deactivated,     → conflict site_inactive   (only when opts.requireActive)
 * `requireActive` is TRUE for availability / services / staff / new bookings and FALSE for reads of
 * EXISTING data (the appointments list still shows a deactivated site's history).
 */
export async function resolveOwnedSite(
  scope: ClientScope,
  siteId: string | null | undefined,
  opts: { requireActive?: boolean } = {},
): Promise<{ ok: true; site: SiteRow } | ToolFailure> {
  if (!siteId || !isUuid(siteId)) {
    return schedulingFailure("bad_request", "invalid_request", "site_id must be a valid UUID.");
  }
  const site = await getSiteById(scope.tenantId, siteId);
  if (!site || site.client_id !== scope.clientId) {
    return schedulingFailure(
      "not_found",
      "site_not_found",
      "No site with that id exists for this client. Call GET /api/scheduling/v1/sites to list valid site ids.",
    );
  }
  if (opts.requireActive && !site.active) {
    return schedulingFailure(
      "conflict",
      "site_inactive",
      "This site exists but is deactivated, so it can’t be used for availability or new bookings. Reactivate it in scheduling settings, or use a different site_id (GET /api/scheduling/v1/sites lists active sites).",
    );
  }
  return { ok: true, site };
}

/** A booking domain error → the kind of refusal (web: the HTTP status). */
export function bookingErrorKind(error: BookingError): ToolFailureKind {
  switch (error) {
    case "not_found":
      return "not_found";
    case "module_disabled":
      return "forbidden";
    case "conflict_slot":
    case "conflict_idempotency":
    case "unavailable":
    case "no_staff":
    case "invalid_transition":
      return "conflict";
    default:
      return "bad_request";
  }
}

/** A transition/read only fails "not found" because the appointment doesn't exist for this client
 *  (cross-client stays indistinguishable); every other engine error keeps its own code + message. */
export function appointmentFailure(result: { error: BookingError; message: string }): ToolFailure {
  if (result.error === "not_found") {
    return schedulingFailure(
      "not_found",
      "appointment_not_found",
      "No appointment with that id exists for this client. Call GET /api/scheduling/v1/appointments to list valid ids.",
    );
  }
  return schedulingFailure(bookingErrorKind(result.error), result.error, result.message);
}

/** Same for CREATE: site/service/staff are pre-validated, so a residual engine `not_found` means the
 *  service isn't bookable at this site. */
export function createFailure(result: { error: BookingError; message: string }): ToolFailure {
  if (result.error === "not_found") {
    return schedulingFailure(
      "not_found",
      "service_not_found",
      "That service isn’t bookable at this site. Call GET /api/scheduling/v1/services?site_id=… to get valid service ids.",
    );
  }
  return schedulingFailure(bookingErrorKind(result.error), result.error, result.message);
}

/** The public projection of an appointment (safe to return to n8n / the customer). `start_at` /
 *  `service_end_at` stay UTC; the *_local / *_label / date_label / day fields are display-only, in
 *  `tz` + `locale`. `contact` = { id, name, primary_identity } | null. */
export interface AppointmentContact {
  id: string;
  name: string | null;
  primary_identity: string | null;
}
export function projectAppointment(
  a: AppointmentRow,
  tz: string,
  locale: string = DEFAULT_LABEL_LOCALE,
  contact: AppointmentContact | null = null,
  staffName: string | null = null,
): Record<string, unknown> {
  return {
    id: a.id,
    public_reference: a.public_reference,
    site_id: a.site_id,
    staff_id: a.staff_id,
    // E-4 additive: the staff NAME so an agent can say "con Ana" without mapping a UUID.
    staff_name: staffName,
    service_id: a.service_id,
    contact_id: a.contact_id,
    contact,
    source_conversation_id: a.source_conversation_id,
    start_at: a.start_at,
    service_end_at: a.service_end_at,
    ...localTimeFields(a.start_at, a.service_end_at, tz, locale),
    status: a.status,
    origin: a.origin,
    service_name: a.service_name_snapshot,
    duration_min: a.duration_min_snapshot,
    price: a.price_snapshot,
    version: a.version,
    created_at: a.created_at,
    updated_at: a.updated_at,
  };
}

/** The presentation params (C-6), resolved. */
export interface LabelParams {
  /** The `tz` override, or null = the context default (the site's timezone). */
  tzOverride: string | null;
  locale: string;
}

/**
 * Project ONE appointment returned by a mutation: the site timezone, the contact card and the staff
 * NAME resolved in parallel — one lookup each for the one row, never N.
 */
export async function projectSingleAppointment(
  scope: ClientScope,
  appt: AppointmentRow,
  labels: LabelParams,
): Promise<Record<string, unknown>> {
  const [site, staff, contact] = await Promise.all([
    getSiteById(scope.tenantId, appt.site_id),
    getStaffById(scope.tenantId, appt.staff_id),
    appt.contact_id ? getContactCardById(scope.tenantId, scope.clientId, appt.contact_id) : Promise.resolve(null),
  ]);
  const tz = labels.tzOverride ?? site?.timezone ?? "UTC";
  return projectAppointment(appt, tz, labels.locale, contact, staff?.name ?? null);
}

/**
 * Resolve the optional `tz` + `locale` presentation params (C-6). An unknown IANA tz or unsupported
 * locale → bad_request naming the parameter — NEVER a silent UTC fallback (how a wrong hour reaches a
 * customer). Absent/blank → the context default tz and es-CO.
 */
export function resolveLabels(tz: string | null | undefined, locale: string | null | undefined): Step<LabelParams> {
  const tzParam = (tz ?? "").trim();
  const localeParam = (locale ?? "").trim();
  if (tzParam && !isValidTimeZone(tzParam)) {
    return schedulingFailure("bad_request", "invalid_request", `tz is not a valid IANA timezone name: ${tzParam}`);
  }
  if (localeParam && !isSupportedLocale(localeParam)) {
    return schedulingFailure("bad_request", "invalid_request", `locale is not supported: ${localeParam}`);
  }
  return { ok: true, value: { tzOverride: tzParam || null, locale: localeParam || DEFAULT_LABEL_LOCALE } };
}

/** Parse an ISO-8601 datetime value → Date, or null when invalid. */
export function parseIsoDate(value: unknown): Date | null {
  if (typeof value !== "string" || value.length === 0) return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}
