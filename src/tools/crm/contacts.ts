import { toolError, type ToolFailure, type ToolScope } from "../outcome.js";
import { withTransaction } from "../../db/client.js";
import { getContactById, setContactConsent, type ContactRow, type MessagingConsent } from "../../db/repositories/contacts.js";
import { listIdentitiesForContact, findContactIdsByIdentity } from "../../db/repositories/contactIdentities.js";
import { isUuid } from "../lib/uuid.js";
import { listNotesForContact } from "../../db/repositories/contactNotes.js";
import { listTagsForContact } from "../../db/repositories/contactTags.js";
import { listAppointmentsForContact } from "../../db/repositories/scheduling/appointments.js";
import { listSites } from "../../db/repositories/scheduling/sites.js";
import { recordCrmActivity, type CrmEventType } from "../../db/repositories/crmActivityEvents.js";
import { summarizeAppointments } from "../lib/appointmentSummary.js";
import { DEFAULT_LABEL_LOCALE, localMomentFields, localStartFields } from "../lib/localTime.js";

/**
 * saas-3.1 — the CRM tools' shared contact logic (moved from web/lib/crmApi.ts, which keeps the HTTP
 * side: Bearer + X-Workflow-Ref + the crm module gate, and the Response wrappers). CHANNEL-BLIND:
 * nothing here names a channel; identities are phone/email/external as C-2 defined them.
 */

type ClientScope = Pick<ToolScope, "tenantId" | "clientId">;

/** The path segment that means "resolve the contact from the body identity, not a UUID"
 *  — the CRM analogue of scheduling's `by-time` (semanticParams.BY_TIME). Same convention:
 *  a literal sentinel occupying the existing `[contactId]` dynamic segment; the identity
 *  (phone/email/external_id) rides in the request body. */
export const BY_IDENTITY = "by-identity";

const hasText = (v: string | null | undefined): v is string => v != null && v.trim() !== "";

/**
 * §1: resolve which contact a write (notes / tags) targets. `pathId` is either a UUID
 * (existing callers, byte-identical) or the literal `by-identity`, in which case the body
 * carries phone/email/external_id and we resolve — READ-ONLY, through the C-2 normalization
 * (findContactIdsByIdentity: E.164 for phones, lowercased email, never a string compare).
 *
 * These routes NEVER create — creation belongs to `upsert` and to D-2's inbound hook, so a
 * write to an unknown identity is an ERROR, not an invitation: no match → 404
 * contact_not_found (with the actionable next step); more than one → 400 ambiguous_match.
 * A UUID is returned as-is (downstream verifies it belongs to the client → the same 404).
 * Mirrors resolveAppointmentTarget exactly.
 */
export async function resolveContactTarget(
  auth: ClientScope,
  pathId: string,
  identity: { phone?: string | null; email?: string | null; externalId?: string | null },
): Promise<{ ok: true; contactId: string } | ToolFailure> {
  if (isUuid(pathId)) return { ok: true, contactId: pathId };
  if (pathId !== BY_IDENTITY) {
    return toolError("bad_request", "invalid_request", `contact id must be a valid UUID, or “${BY_IDENTITY}” with phone, email, or external_id in the body.`);
  }
  if (!hasText(identity.phone) && !hasText(identity.email) && !hasText(identity.externalId)) {
    return toolError("bad_request", "invalid_request", "Provide phone, email, or external_id in the body to identify the contact.");
  }
  const ids = await findContactIdsByIdentity({
    tenantId: auth.tenantId,
    clientId: auth.clientId,
    phone: identity.phone ?? undefined,
    email: identity.email ?? undefined,
    channelUserId: identity.externalId ?? undefined,
  });
  if (ids.length === 0) {
    return toolError("not_found", "contact_not_found", "No contact matches that identity for this client. Call POST /api/crm/v1/contacts/upsert to create one, or check the phone/email/external id.");
  }
  if (ids.length > 1) {
    return toolError("bad_request", "ambiguous_match", `That identity matches more than one contact (${ids.join(", ")}). Pass the contact id to choose.`);
  }
  return { ok: true, contactId: ids[0] };
}

/** Record an automation-driven CRM audit fact in its own small transaction (actor is the
 *  machine, never a user) so the C-4 timeline attributes it to "Automation". */
export async function recordAutomationActivity(input: {
  tenantId: string;
  clientId: string;
  contactId: string;
  eventType: CrmEventType;
  detail?: Record<string, unknown>;
}): Promise<void> {
  await withTransaction((client) =>
    recordCrmActivity(client, {
      tenantId: input.tenantId,
      clientId: input.clientId,
      contactId: input.contactId,
      eventType: input.eventType,
      actorUserId: null,
      actorKind: "automation",
      detail: input.detail,
    }),
  );
}

/** Overwrite consent (an explicit opt-out must stick) + record consent_changed as the
 *  automation, atomically. Consent is store-only — it never gates replies. */
export async function applyConsentAsAutomation(
  tenantId: string,
  clientId: string,
  contactId: string,
  consent: MessagingConsent,
  source: string | null,
): Promise<void> {
  await withTransaction(async (client) => {
    await setContactConsent(tenantId, clientId, contactId, consent, source, client);
    await recordCrmActivity(client, {
      tenantId,
      clientId,
      contactId,
      eventType: "consent_changed",
      actorUserId: null,
      actorKind: "automation",
      detail: { consent, source },
    });
  });
}

/** The machine-facing contact summary (channel-blind). */
export interface MachineContact {
  id: string;
  name: string | null;
  stage: string;
  is_customer: boolean;
  visits: number;
  no_shows: number;
  consent: string;
  custom_fields: Record<string, unknown>;
  identities: Array<{ kind: string; value: string; label: string | null }>;
  tags: string[];
  next_appointment: {
    id: string;
    public_reference: string;
    service_name: string;
    staff_name: string | null;
    // UTC stays the canonical wire value; the *_local / *_label / day fields are the C-6
    // labels an agent reads aloud (in the appointment's SITE tz unless `tz` overrides).
    start_at: string;
    start_local: string;
    start_label: string;
    date_label: string;
    day: string;
    status: string;
  } | null;
  recent_notes: Array<{
    id: string;
    body: string;
    author: "user" | "automation" | "system";
    created_at: string;
    created_at_local: string;
    created_at_label: string;
  }>;
}

const RECENT_NOTES = 5;

/** E-4 compact contact for a conversational caller (`?compact=true`): drop the fields an
 *  agent never reads — next_appointment.public_reference + its raw UTC pair, identity labels,
 *  and note created_at + created_at_local (keep the spoken label). The full shape stays the
 *  default. (§5 removed owner_user_id from the full shape too — Dueño was retired.) */
export interface CompactContact {
  id: string;
  name: string | null;
  stage: string;
  is_customer: boolean;
  visits: number;
  no_shows: number;
  consent: string;
  custom_fields: Record<string, unknown>;
  identities: Array<{ kind: string; value: string }>;
  tags: string[];
  next_appointment: { id: string; service_name: string; staff_name: string | null; start_label: string; date_label: string; day: string; status: string } | null;
  recent_notes: Array<{ id: string; body: string; author: "user" | "automation" | "system"; created_at_label: string }>;
}

export function toCompactContact(c: MachineContact): CompactContact {
  const n = c.next_appointment;
  return {
    id: c.id,
    name: c.name,
    stage: c.stage,
    is_customer: c.is_customer,
    visits: c.visits,
    no_shows: c.no_shows,
    consent: c.consent,
    custom_fields: c.custom_fields,
    identities: c.identities.map((i) => ({ kind: i.kind, value: i.value })),
    tags: c.tags,
    next_appointment: n
      ? { id: n.id, service_name: n.service_name, staff_name: n.staff_name, start_label: n.start_label, date_label: n.date_label, day: n.day, status: n.status }
      : null,
    recent_notes: c.recent_notes.map((r) => ({ id: r.id, body: r.body, author: r.author, created_at_label: r.created_at_label })),
  };
}

/** Optional presentation controls for a machine contact response (mirrors the scheduling
 *  routes' `tz`/`locale`). tz defaults to the appointment's / client's site timezone. */
export interface ContactLabelOpts {
  tzOverride?: string | null;
  locale?: string;
}

/** Load + project a contact for the API. Returns null when the contact isn't found under
 *  this client (missing OR cross-client — indistinguishable). Bounded queries only. */
export async function loadMachineContact(
  tenantId: string,
  clientId: string,
  contactId: string,
  labels: ContactLabelOpts = {},
): Promise<MachineContact | null> {
  const contact = await getContactById(tenantId, contactId, clientId);
  if (!contact) return null;
  const [identities, appts, notes, tags] = await Promise.all([
    listIdentitiesForContact(tenantId, clientId, contactId),
    listAppointmentsForContact(tenantId, contactId, clientId),
    listNotesForContact(tenantId, clientId, contactId),
    listTagsForContact(tenantId, clientId, contactId),
  ]);
  // A single presentation tz for site-less fields (notes): the ?tz override, else any of
  // this contact's appointment site tzs, else the client's first site, else UTC. One extra
  // query only when there is no override and no appointment to borrow a tz from.
  const locale = labels.locale ?? DEFAULT_LABEL_LOCALE;
  let notesTz = labels.tzOverride ?? appts[0]?.site_timezone ?? null;
  if (!notesTz) notesTz = (await listSites(tenantId, { clientId }))[0]?.timezone ?? "UTC";
  return projectContact(contact, identities, appts, notes, tags, { tzOverride: labels.tzOverride ?? null, locale, notesTz });
}

/**
 * D-3: the response for a contact ENRICHMENT WRITE (upsert / PATCH / tag change). It carries
 * ONLY the CRM profile the caller just touched — and DELIBERATELY nothing appointment-shaped:
 * no next_appointment, no appointment id/time/status, nothing a model could read as "the
 * booking is done". A non-booking write must never look like a booking (the phantom-appointment
 * failure mode that got the old registrar_cliente tool removed). Reads (GET / lookup) still
 * return the full MachineContact with next_appointment. It also skips the appointment + notes
 * queries entirely, so a write is cheaper than a read.
 */
export interface EnrichmentContact {
  id: string;
  name: string | null;
  stage: string;
  consent: string;
  custom_fields: Record<string, unknown>;
  identities: Array<{ kind: string; value: string; label: string | null }>;
  tags: string[];
}

/** Load the lean enrichment projection (no appointment data). Null when the contact isn't
 *  this client's (missing OR cross-client — indistinguishable). */
export async function loadEnrichmentContact(
  tenantId: string,
  clientId: string,
  contactId: string,
): Promise<EnrichmentContact | null> {
  const contact = await getContactById(tenantId, contactId, clientId);
  if (!contact) return null;
  const [identities, tags] = await Promise.all([
    listIdentitiesForContact(tenantId, clientId, contactId),
    listTagsForContact(tenantId, clientId, contactId),
  ]);
  return {
    id: contact.id,
    name: contact.name,
    stage: contact.stage,
    consent: contact.messaging_consent,
    custom_fields: contact.custom_fields ?? {},
    identities: identities.map((i) => ({ kind: i.kind, value: i.value, label: i.label })),
    tags: tags.map((t) => t.name),
  };
}

export function projectContact(
  contact: ContactRow,
  identities: Array<{ kind: string; value: string; label: string | null }>,
  appts: Parameters<typeof summarizeAppointments>[0],
  notes: Array<{ id: string; body: string; author_kind: "user" | "automation"; created_by_user_id: string | null; created_at: Date }>,
  tags: Array<{ name: string }>,
  labels: { tzOverride: string | null; locale: string; notesTz: string },
): MachineContact {
  const summary = summarizeAppointments(appts);
  const next = summary.next;
  // next_appointment labels use the appointment's OWN site tz (unless `tz` overrides), since
  // it happens at a physical place; a raw UTC alone made the agent say "4 p. m." for 11 a. m.
  const nextTz = labels.tzOverride ?? next?.siteTimezone ?? labels.notesTz;
  return {
    id: contact.id,
    name: contact.name,
    stage: contact.stage,
    is_customer: summary.isCustomer,
    visits: summary.visitCount,
    no_shows: summary.noShowCount,
    consent: contact.messaging_consent,
    custom_fields: contact.custom_fields ?? {},
    identities: identities.map((i) => ({ kind: i.kind, value: i.value, label: i.label })),
    tags: tags.map((t) => t.name),
    next_appointment: next
      ? {
          id: next.id,
          public_reference: next.publicReference,
          service_name: next.serviceName,
          staff_name: next.staffName,
          start_at: next.startAt,
          ...localStartFields(new Date(next.startAt), nextTz, labels.locale),
          status: next.status,
        }
      : null,
    recent_notes: notes.slice(0, RECENT_NOTES).map((n) => {
      const m = localMomentFields(n.created_at, labels.notesTz, labels.locale);
      return {
        id: n.id,
        body: n.body,
        author: n.author_kind === "automation" ? "automation" : n.created_by_user_id ? "user" : "system",
        created_at: n.created_at.toISOString(),
        created_at_local: m.local,
        created_at_label: m.label,
      };
    }),
  };
}
