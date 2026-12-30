import { z } from "zod";
import { INVALID_JSON, toolOk, type JsonBody, type ToolOutcome, type ToolScope, writerValue } from "../outcome.js";
import {
  bookingErrorKind,
  createFailure,
  parseIsoDate,
  projectAppointment,
  projectSingleAppointment,
  resolveLabels,
  resolveOwnedSite,
  schedulingFailure,
  slotRefusal,
  staffNameMap,
} from "./common.js";
import { buildAlternatives, offGridHint } from "../lib/bookingAlternatives.js";
import { nearestTimesHint, resolveServiceParam, resolveStaffParam, resolveStartParam } from "./params.js";
import { dateLabel, localClock24, localDay, timeLabel } from "../lib/localTime.js";
import { isUuid } from "../lib/uuid.js";
import { identitiesSchema } from "../lib/identities.js";
import { createAppointment } from "../../scheduling/booking.js";
import { listAppointments, type AppointmentStatus } from "../../db/repositories/scheduling/appointments.js";
import { staffBelongsToClient } from "../../db/repositories/scheduling/staff.js";
import { findContactIdsByIdentity, contactBelongsToClient } from "../../db/repositories/contactIdentities.js";
import { isSentinelIdentifier } from "../../identity/sentinel.js";

/**
 * ver_mis_citas (list) and agendar_cita (create) — /api/scheduling/v1/appointments. saas-3.1: the
 * route's logic, moved verbatim; the route keeps auth, the query-shape checks (unknown / empty
 * params, which only exist for a URL) and the Idempotency-Key header.
 */

const STATUSES = ["scheduled", "confirmed", "completed", "cancelled", "no_show"] as const;

export interface ListAppointmentsInput {
  /** Each value may itself be comma-separated (`status=a,b&status=c`). */
  status?: string[];
  active?: string | null;
  from?: string | null;
  to?: string | null;
  site_id?: string | null;
  staff_id?: string | null;
  contact_id?: string | null;
  conversation_id?: string | null;
  phone?: string | null;
  email?: string | null;
  external_id?: string | null;
  tz?: string | null;
  locale?: string | null;
  compact?: string | null;
}

/**
 * Appointments of the scope's client only (clientId is ALWAYS applied). Identity filters
 * (phone/email/external_id) resolve through the C-2 identity spine to a contact-id set; an identity
 * that matches NObody yields 0 rows (never the whole client) and excludes walk-ins. `status` accepts
 * one-or-more values WITHOUT a time bound; `active=true` is the different "still actionable" filter:
 * status IN (scheduled, confirmed) AND service_end_at >= now.
 */
export async function listAppointmentsTool(scope: ToolScope, input: ListAppointmentsInput): Promise<ToolOutcome> {
  const labelsStep = resolveLabels(input.tz, input.locale);
  if (!labelsStep.ok) return labelsStep;
  const labels = labelsStep.value;

  // status: one or more (comma-separated and/or repeated). An unknown value is refused.
  const statusSet = new Set<AppointmentStatus>();
  for (const raw of input.status ?? []) {
    for (const part of raw.split(",")) {
      const s = part.trim();
      if (!s) continue;
      if (!(STATUSES as readonly string[]).includes(s)) {
        return schedulingFailure("bad_request", "invalid_request", `Unknown status value: ${s}.`);
      }
      statusSet.add(s as AppointmentStatus);
    }
  }
  // active=true → "still actionable" (see above). Only true/false allowed; `active=false` is a
  // no-op. The boundary is an absolute instant, so `tz` cannot shift what the filter returns.
  let activeAt: Date | undefined;
  const activeParam = input.active ?? null;
  if (activeParam != null) {
    if (activeParam !== "true" && activeParam !== "false") {
      return schedulingFailure("bad_request", "invalid_request", "active must be 'true' or 'false'.");
    }
    if (activeParam === "true") activeAt = new Date();
  }
  const status = statusSet.size ? [...statusSet] : undefined;

  // from/to: an invalid datetime is refused rather than silently dropping the window.
  let from: Date | undefined;
  const fromParam = input.from ?? null;
  if (fromParam != null) {
    const d = parseIsoDate(fromParam);
    if (!d) return schedulingFailure("bad_request", "invalid_request", "from must be an ISO-8601 datetime.");
    from = d;
  }
  let to: Date | undefined;
  const toParam = input.to ?? null;
  if (toParam != null) {
    const d = parseIsoDate(toParam);
    if (!d) return schedulingFailure("bad_request", "invalid_request", "to must be an ISO-8601 datetime.");
    to = d;
  }

  // Optional site_id must be OWNED by the client. NO requireActive: a read of EXISTING data, so a
  // deactivated site's appointments stay listable — a foreign/unknown site is still site_not_found.
  const siteIdParam = input.site_id ?? null;
  let siteId: string | undefined;
  if (siteIdParam) {
    const owned = await resolveOwnedSite(scope, siteIdParam);
    if (!owned.ok) return owned;
    siteId = owned.site.id;
  }
  // UUID-validate the other id filters so a malformed value can't 22P02.
  const staffIdParam = input.staff_id ?? null;
  const contactIdParam = input.contact_id ?? null;
  const conversationIdParam = input.conversation_id ?? null;
  for (const v of [staffIdParam, contactIdParam, conversationIdParam]) {
    if (v && !isUuid(v)) return schedulingFailure("bad_request", "invalid_request", "Filter ids must be UUIDs.");
  }
  // §3: a well-formed but NONEXISTENT filter id must fail LOUDLY — never a silent empty list (that
  // is how a fabricated contact_id read back as "you have no appointments").
  if (staffIdParam && !(await staffBelongsToClient(scope.tenantId, scope.clientId, staffIdParam))) {
    return schedulingFailure("not_found", "staff_not_found", "No staff with that id exists for this client. Call GET /api/scheduling/v1/staff?site_id=… to get valid staff ids.");
  }
  if (contactIdParam && !(await contactBelongsToClient(scope.tenantId, scope.clientId, contactIdParam))) {
    return schedulingFailure("not_found", "contact_not_found", "No contact with that id exists for this client. Resolve it via GET /api/crm/v1/contacts/lookup or POST /api/crm/v1/contacts/upsert.");
  }

  // Identity filters (C-2 spine): when ANY is present we pass `contactIds` (possibly []), so
  // no-match → 0 rows, never the whole client. `= ANY(...)` excludes NULL, so walk-ins are excluded.
  const phoneParam = input.phone ?? null;
  const emailParam = input.email ?? null;
  const externalIdParam = input.external_id ?? null;
  let contactIds: string[] | undefined;
  if (phoneParam != null || emailParam != null || externalIdParam != null) {
    contactIds = await findContactIdsByIdentity({
      tenantId: scope.tenantId,
      clientId: scope.clientId,
      phone: phoneParam ?? undefined,
      email: emailParam ?? undefined,
      channelUserId: externalIdParam ?? undefined,
    });
  }

  const rows = await listAppointments(scope.tenantId, {
    clientId: scope.clientId, // MANDATORY — never removed by other filters
    siteId,
    staffId: staffIdParam ?? undefined,
    contactId: contactIdParam ?? undefined,
    contactIds,
    conversationId: conversationIdParam ?? undefined,
    status,
    activeAt,
    from,
    to,
    limit: 500,
  });
  // Per-row timezone (the list can span sites): the tz override, else each row's site tz.
  const compact = input.compact === "true";
  return toolOk({
    appointments: rows.map((r) => {
      const tz = labels.tzOverride ?? r.site_timezone;
      const contact = r.contact_id ? { id: r.contact_id, name: r.contact_name, primary_identity: r.primary_identity } : null;
      if (!compact) return projectAppointment(r, tz, labels.locale, contact, r.staff_name);
      // E-4 compact: only what a conversational caller needs to read + act on.
      return {
        id: r.id,
        status: r.status,
        service_name: r.service_name_snapshot,
        staff_name: r.staff_name,
        day: localDay(r.start_at, tz),
        date_label: dateLabel(r.start_at, tz, labels.locale),
        start_label: timeLabel(r.start_at, tz, labels.locale),
        end_label: timeLabel(r.service_end_at, tz, labels.locale),
        time: localClock24(r.start_at, tz),
        contact: contact ? { name: contact.name } : null,
      };
    }),
  });
}

// workflow_ref is deliberately ABSENT from the body: provenance comes ONLY from the scope
// (the web route: the X-Workflow-Ref header). conversation_ref still may come in the body.
export const CreateAppointmentBody = z.object({
  conversation_ref: z.string().min(1).max(256).optional(),
  channel: z.string().min(1).max(64).optional(),
  channel_user_id: z.string().min(1).max(256).optional(),
  customer_name: z.string().max(256).optional(),
  customer_phone: z.string().max(64).optional(),
  customer_email: z.string().max(256).optional(),
  // C-2: an automation may record consent on the resolved contact (STORE-ONLY).
  messaging_consent: z.enum(["unknown", "opted_in", "opted_out"]).optional(),
  consent_source: z.string().max(256).optional(),
  site_id: z.string().uuid(),
  // Service/staff by opaque id OR by NAME (an LLM transcribes a name reliably; a UUID it
  // sometimes corrupts by one character). start by ISO `start_at` OR local `day` + `time`.
  service_id: z.string().uuid().optional(),
  service: z.string().min(1).max(256).optional(),
  staff_id: z.string().uuid().optional(),
  staff: z.string().min(1).max(256).optional(),
  start_at: z.string().min(1).optional(),
  day: z.string().min(1).max(10).optional(),
  time: z.string().min(1).max(16).optional(),
  // I-1: additional identities for the appointment's contact (the attendee), attached through
  // the same identity chokepoint. Ignored on the explicit contact_id path (never mutates).
  identities: identitiesSchema,
});

export interface CreateAppointmentInput {
  /** Engine only, outside the public body. The writer gave their own name in chat. */
  verifiedSelfContactId?: string | null;
  /** The request's idempotency key (n8n: the wamid of the turn's message). Required. */
  idempotencyKey: string | null;
  /** The JSON body (see CreateAppointmentBody), or INVALID_JSON. */
  body: JsonBody;
  tz?: string | null;
  locale?: string | null;
}

/**
 * Create an appointment for the scope's client. Provenance is scope.workflowRef, NEVER a body field;
 * scopeClientId pins the booking to the client. A replay of the same key returns the stored booking
 * (created=false).
 */
export async function createAppointmentTool(scope: ToolScope, input: CreateAppointmentInput): Promise<ToolOutcome> {
  const labelsStep = resolveLabels(input.tz, input.locale);
  if (!labelsStep.ok) return labelsStep;
  const labels = labelsStep.value;

  const idempotencyKey = (input.idempotencyKey ?? "").trim();
  if (!idempotencyKey) {
    return schedulingFailure("bad_request", "idempotency_key_required", "An Idempotency-Key header is required.");
  }

  if (input.body === INVALID_JSON) return schedulingFailure("unprocessable", "invalid_body", "Request body must be valid JSON.");
  const parsed = CreateAppointmentBody.safeParse(input.body);
  if (!parsed.success) {
    return schedulingFailure("unprocessable", "invalid_body", parsed.error.issues[0]?.message ?? "Invalid request body.");
  }
  const b = parsed.data;

  // ID-H §1: refuse placeholder attendee identifiers so a misconfigured workflow can't attach a
  // booking to a sentinel-keyed contact (fusing strangers). Fail loud, never a silent create.
  for (const v of [b.customer_phone, b.channel_user_id]) {
    if (v !== undefined && isSentinelIdentifier(v)) {
      return schedulingFailure("unprocessable", "invalid_identity", "customer_phone/channel_user_id is empty or a placeholder, not a real identifier.");
    }
  }
  for (const it of b.identities ?? []) {
    if (isSentinelIdentifier(it.value)) return schedulingFailure("unprocessable", "invalid_identity", "identities: a value is empty or a placeholder, not a real identifier.");
  }

  // PHASE 2 §2: name + email for the attendee's contact. Empty/whitespace → "not provided" (so an
  // empty value never overwrites a stored name/email — the engine only fills blanks). A non-empty
  // email must be a real address (reject a malformed one loudly, never silently store it).
  const customerName = (b.customer_name ?? "").trim() || null;
  const customerEmail = (b.customer_email ?? "").trim() || null;
  if (customerEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customerEmail)) {
    return schedulingFailure("unprocessable", "invalid_email", "customer_email is not a valid email address.");
  }

  // Resolve the semantic parameters (site by id; service/staff by id OR name; start by ISO OR
  // site-local day+time). Each returns a SPECIFIC, actionable error. The engine still re-validates
  // everything under scopeClientId — this is defense-in-depth.
  const site = await resolveOwnedSite(scope, b.site_id, { requireActive: true });
  if (!site.ok) return site;
  const svc = await resolveServiceParam(scope, site.site.id, b.service_id, b.service);
  if (!svc.ok) return svc;
  const stf = await resolveStaffParam(scope, site.site.id, b.staff_id, b.staff);
  if (!stf.ok) return stf;
  const start = resolveStartParam(b.start_at, b.day, b.time, site.site.timezone);
  if (!start.ok) return start;
  const startAt = start.value;

  const result = await createAppointment({
    tenantId: scope.tenantId,
    siteId: b.site_id,
    serviceId: svc.value,
    staffId: stf.value,
    startAt,
    // Provenance is the scope's workflow — the ONLY authority (never the body).
    workflowRef: scope.workflowRef,
    conversationRef: b.conversation_ref ?? null,
    channel: b.channel ?? null,
    channelUserId: b.channel_user_id ?? null,
    customerName,
    verifiedSelfContactId: input.verifiedSelfContactId,
    customerPhone: b.customer_phone ?? null,
    customerEmail,
    identities: b.identities,
    messagingConsent: b.messaging_consent ?? null,
    consentSource: b.consent_source ?? null,
    origin: writerValue(scope),
    createdByType: writerValue(scope),
    idempotencyKey,
    // Pin to the client — a foreign site → not_found, zero writes.
    scopeClientId: scope.clientId,
  });

  if (!result.ok) {
    // A slot problem gets the nearest real times THAT day appended, so the agent can re-offer
    // immediately instead of guessing (§2).
    if (result.error === "unavailable" || result.error === "no_staff" || result.error === "conflict_slot") {
      const hint = await nearestTimesHint(scope, site.site.id, svc.value, stf.value, startAt, site.site.timezone, labels.locale);
      // FASE 3 (ADDITIVE): the nearest valid starts on the booking grid, before and after.
      const alternatives = await buildAlternatives({
        tenantId: scope.tenantId, siteId: site.site.id, serviceId: svc.value, staffId: stf.value, at: startAt,
        nameById: await staffNameMap(scope.tenantId, site.site.id), tz: labels.tzOverride ?? site.site.timezone, locale: labels.locale,
      });
      return slotRefusal(bookingErrorKind(result.error), result.error, result.message + offGridHint(alternatives) + hint, alternatives);
    }
    return createFailure(result);
  }
  // Site tz + contact card + staff_name (E-4) resolved together for the one row.
  const appointment = await projectSingleAppointment(scope, result.value, labels);
  return toolOk({ appointment }, !result.deduped);
}
