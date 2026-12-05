import "server-only";
import { getContactById, listContactConversations } from "@worker/db/repositories/contacts.js";
import { getContactOriginDetail } from "@worker/db/repositories/attribution.js";
import { getContactValueProfile, listAppointmentsForContact, type AppointmentListItem } from "@worker/db/repositories/scheduling/appointments.js";
import { listNotesForContact } from "@worker/db/repositories/contactNotes.js";
import { listTags, listTagsForContact } from "@worker/db/repositories/contactTags.js";
import { listCandidatesForContact } from "@worker/db/repositories/contactIdentities.js";
import { listSites } from "@worker/db/repositories/scheduling/sites.js";
import { listFieldDefinitions } from "@worker/db/repositories/clientFieldDefinitions.js";
import { getLatestOpportunityForContact, getOpportunityById, getOpportunityPaymentSummary, getPipelineSettings } from "@worker/db/repositories/pipeline.js";
import { listMessages } from "@worker/db/repositories/handoff.js";
import { isConversationOwnedBy } from "@worker/conversations/owner.js";
import { isClientModuleEnabled } from "@worker/db/repositories/clientModules.js";
import { listStaff, type StaffRow } from "@worker/db/repositories/scheduling/staff.js";
import { getRecordedPaymentForAppointment } from "@worker/db/repositories/scheduling/payments.js";
import { listPaymentMethods } from "@worker/db/repositories/scheduling/paymentMethods.js";
import { getServiceById } from "@worker/db/repositories/scheduling/services.js";
import { serviceColorOf } from "@/lib/serviceColor";
import { formatInternational } from "@/lib/phone";
import type { TimelineSource } from "@worker/db/repositories/contactTimeline.js";
import type { AppointmentStatus } from "@/components/scheduling/agenda/status";
import { buildPersonFicha, type AppointmentRaw, type ApptRaw, type FichaViewer, type PersonRaw } from "./build";
import type { FichaContext, PersonFichaView, PersonIdentity } from "./model";
import { isRawChannelId, personInitials, personTitle } from "./rules";

/**
 * SERVER LOADERS for the ficha system: they gather, from EXISTING repository reads only, the raw
 * shapes lib/ficha/build.ts turns into views. Every read is scoped by (tenant, client).
 *
 * They skip what the viewer could never see (no messages without inbox.view, no payment without
 * payments.view, no sale without pipeline.view), so a ficha never fetches more than its screen
 * already may show; the builder applies the same rules again when it draws.
 */

export interface FichaModules {
  crm: boolean;
  scheduling: boolean;
  inbox: boolean;
  /** The campaigns screen (where an ad origin leads). Optional: the review page doesn't need it. */
  campaigns?: boolean;
}

export async function loadModules(tenantId: string, clientId: string): Promise<FichaModules> {
  const [crm, scheduling, inbox, campaigns] = await Promise.all([
    isClientModuleEnabled(tenantId, clientId, "crm"),
    isClientModuleEnabled(tenantId, clientId, "scheduling"),
    isClientModuleEnabled(tenantId, clientId, "inbox"),
    isClientModuleEnabled(tenantId, clientId, "campaigns"),
  ]);
  return { crm, scheduling, inbox, campaigns };
}

/**
 * Which timeline sources this viewer may read on the full page — the ficha's rules: conversation
 * messages need the Inbox (module + inbox.view, not a professional login), appointments need the
 * agenda (module + agenda.view); notes and CRM activity come with contacts.view (the page's gate).
 * Used by the page AND the paging action, so «Cargar más» can't widen what the page showed.
 */
export function timelineSourcesFor(modules: FichaModules, viewer: FichaViewer): TimelineSource[] {
  const out: TimelineSource[] = ["note", "activity"];
  if (modules.inbox && viewer.perms.has("inbox.view") && !viewer.isProfessional) out.unshift("conversation");
  if (modules.scheduling && viewer.perms.has("agenda.view")) out.splice(out.indexOf("note"), 0, "appointment");
  return out;
}

/** The requested sources narrowed to the allowed ones; an empty result means «nothing to show»
 *  (never «everything», which is what an empty list means to getContactTimeline). */
export function narrowTimelineSources(requested: TimelineSource[], allowed: TimelineSource[]): TimelineSource[] {
  return requested.length === 0 ? allowed : requested.filter((k) => allowed.includes(k));
}

/** The business's own clock: its first site's timezone (Bogotá when it has none yet). */
export async function loadClientTimezone(tenantId: string, clientId: string): Promise<string> {
  const sites = await listSites(tenantId, { clientId });
  return sites[0]?.timezone ?? "America/Bogota";
}

/** Staff photos by id (the PII-free operational read the Agenda already uses). */
export async function loadStaffPhotos(tenantId: string, clientId: string): Promise<Map<string, StaffRow>> {
  const rows = await listStaff(tenantId, { clientId, includeInactive: true });
  return new Map(rows.map((s) => [s.id, s]));
}

export function toApptRaw(a: AppointmentListItem, staff: Map<string, StaffRow>): ApptRaw {
  return {
    id: a.id,
    staffId: a.staff_id,
    startAt: a.start_at.toISOString(),
    endAt: a.service_end_at.toISOString(),
    status: a.status as AppointmentStatus,
    serviceName: a.service_name_snapshot,
    staffName: a.staff_name,
    staffPhotoUrl: staff.get(a.staff_id)?.public_photo_url ?? null,
    siteTimezone: a.site_timezone,
  };
}

export async function loadPersonRaw(
  tenantId: string,
  clientId: string,
  contactId: string,
  viewer: FichaViewer,
  ctx: {
    modules: FichaModules;
    staff: Map<string, StaffRow>;
    timezone: string;
    conversationId?: string | null;
    /** Contactos' «Más acciones» needs the open duplicate candidates (contacts.delete only). */
    withDuplicates?: boolean;
    /** Pipeline: the ficha is about THIS sale, not the person's latest one. */
    opportunityId?: string;
    /** The full page: the derived value profile (value, usual professional/service, cadence). */
    withProfile?: boolean;
  },
): Promise<PersonRaw | null> {
  const contact = await getContactById(tenantId, contactId, clientId);
  if (!contact) return null;
  const p = viewer.perms;
  const { modules } = ctx;
  const wantCrm = modules.crm && p.has("contacts.view");
  const wantSale = modules.crm && p.has("pipeline.view");
  const wantInbox = modules.inbox && p.has("inbox.view") && !viewer.isProfessional;
  const wantAgenda = modules.scheduling && p.has("agenda.view");
  const wantOriginAd = wantCrm && p.has("campaigns.view") && (contact.origin_kind === "meta_ad" || contact.origin_kind === "meta_post");
  const wantCatalogue = wantCrm && p.has("contacts.edit");
  const wantDuplicates = wantCrm && p.has("contacts.delete") && ctx.withDuplicates === true;

  const [appts, notes, tags, fieldDefs, opp, conversations, origin, catalogue, candidates] = await Promise.all([
    wantAgenda ? listAppointmentsForContact(tenantId, contactId, clientId) : Promise.resolve([]),
    wantCrm ? listNotesForContact(tenantId, clientId, contactId) : Promise.resolve([]),
    wantCrm ? listTagsForContact(tenantId, clientId, contactId) : Promise.resolve([]),
    wantCrm ? listFieldDefinitions(tenantId, clientId, { enabledOnly: true }) : Promise.resolve([]),
    wantSale
      ? ctx.opportunityId
        ? getOpportunityById(tenantId, clientId, ctx.opportunityId).then((o) => (o && o.contact_id === contactId ? o : null))
        : getLatestOpportunityForContact(tenantId, clientId, contactId)
      : Promise.resolve(null),
    wantInbox && ctx.conversationId === undefined ? listContactConversations(tenantId, contactId, clientId) : Promise.resolve([]),
    wantOriginAd ? getContactOriginDetail(tenantId, clientId, contactId) : Promise.resolve(null),
    wantCatalogue ? listTags(tenantId, clientId) : Promise.resolve([]),
    wantDuplicates ? listCandidatesForContact(tenantId, clientId, contactId) : Promise.resolve([]),
  ]);
  const profile = wantAgenda && ctx.withProfile ? await getContactValueProfile(tenantId, clientId, contactId) : null;
  const candidateConversationId = wantInbox ? (ctx.conversationId !== undefined ? ctx.conversationId : (conversations[0]?.id ?? opp?.conversation_id ?? null)) : null;
  // The owner resolver is the gate: a conversation id from the caller or from an opportunity is
  // shown (messages + link) only if it resolves to THIS client; anything else reads as no thread.
  const conversationId =
    candidateConversationId && (await isConversationOwnedBy(tenantId, clientId, candidateConversationId)) ? candidateConversationId : null;
  const [messages, payment, settings] = await Promise.all([
    conversationId ? listMessages(tenantId, conversationId, { limit: 2 }) : Promise.resolve([]),
    opp && p.has("payments.view") ? getOpportunityPaymentSummary(tenantId, opp.id) : Promise.resolve(null),
    opp?.status === "lost" && p.has("pipeline.edit") ? getPipelineSettings(tenantId, clientId) : Promise.resolve(null),
  ]);
  const iso = (d: Date | null) => (d ? d.toISOString() : null);

  return {
    clientId,
    timezone: ctx.timezone,
    modules,
    contact: {
      id: contact.id,
      name: contact.name,
      phoneE164: contact.phone_e164,
      phoneDisplay: contact.phone_e164 ? formatInternational(contact.phone_e164) : null,
      whatsappUsername: contact.whatsapp_username,
      email: contact.email,
      channel: contact.channel,
      channelUserId: contact.channel_user_id,
      customerType: contact.customer_type,
      consent: contact.messaging_consent,
      origin: {
        kind: contact.origin_kind,
        adName: null,
        adHeadline: origin?.ad?.headline ?? null,
        adIsTest: origin?.ad ? /^TEST-/i.test(origin.ad.externalId) : null,
        campaignName: origin?.campaign?.name ?? null,
        campaignId: origin?.campaign?.id ?? null,
      },
      customFields: contact.custom_fields ?? {},
    },
    fieldDefs: fieldDefs.map((d) => ({ key: d.key, label: d.label, type: d.type })),
    appointments: appts.map((a) => toApptRaw(a, ctx.staff)),
    sale: opp
      ? {
          id: opp.id,
          stage: opp.stage,
          status: opp.status,
          stamps: { lead: iso(opp.lead_at), qualified: iso(opp.qualified_at), booked: iso(opp.booked_at), attended: iso(opp.attended_at), paid: iso(opp.paid_at) },
          lostReason: opp.lost_reason,
          lostNote: opp.lost_note,
          closedAt: iso(opp.closed_at),
          qualService: opp.qualification_service,
          qualTimeframe: opp.qualification_timeframe,
          payment,
          reopenWindowDays: settings?.reopen_window_days ?? null,
        }
      : null,
    conversationId,
    // listMessages is newest-first; the builder wants oldest → newest.
    messages: messages
      .slice()
      .reverse()
      .map((m) => ({ id: m.id, sender: m.sender, text: m.text, at: m.occurred_at.toISOString() })),
    notes: notes.map((n) => ({ id: n.id, body: n.body, authorName: n.author_name, createdAt: n.created_at.toISOString() })),
    tags: tags.map((t) => ({ id: t.id, name: t.name, color: t.color })),
    tagCatalogue: catalogue.map((t) => ({ id: t.id, name: t.name, color: t.color })),
    duplicates: candidates.map((d) => {
      const otherIsKeep = d.contact_id_keep !== contactId;
      return {
        candidateId: d.id,
        keepId: d.contact_id_keep,
        duplicateId: d.contact_id_duplicate,
        otherName: personTitle({ name: otherIsKeep ? d.keep_name : d.dup_name, whatsappUsername: null }).name,
      };
    }),
    campaignsModule: modules.campaigns ?? true,
    profile: profile
      ? {
          lifetimeValue: profile.lifetime_value,
          averageTicket: profile.average_ticket,
          usualStaffName: profile.usual_staff_name,
          usualServiceName: profile.usual_service_name,
          avgDaysBetweenVisits: profile.avg_days_between_visits,
        }
      : null,
  };
}

/**
 * THE server entry for a person's ficha on a product screen: loads only what `viewer` may see and
 * returns the BUILT view (every permission rule already applied), so a field the viewer may not
 * see never leaves the server. Null for a missing or cross-client contact (indistinguishable).
 */
export async function loadPersonFicha(
  tenantId: string,
  clientId: string,
  contactId: string,
  viewer: FichaViewer,
  context: FichaContext,
  opts: { now?: Date; conversationId?: string | null; opportunityId?: string } = {},
): Promise<PersonFichaView | null> {
  const [modules, staff, timezone] = await Promise.all([
    loadModules(tenantId, clientId),
    loadStaffPhotos(tenantId, clientId),
    loadClientTimezone(tenantId, clientId),
  ]);
  const raw = await loadPersonRaw(tenantId, clientId, contactId, viewer, {
    modules,
    staff,
    timezone,
    withDuplicates: context === "contactos" || context === "record",
    withProfile: context === "record",
    ...(opts.opportunityId ? { opportunityId: opts.opportunityId } : {}),
    ...(opts.conversationId !== undefined ? { conversationId: opts.conversationId } : {}),
  });
  return raw ? buildPersonFicha(raw, viewer, context, opts.now ?? new Date()) : null;
}

/**
 * A conversation with no linked contact: what the conversation itself can say about the person.
 * The reference is shown ONLY when it is a phone (formatted for reading); an opaque channel id
 * (a BSUID «CO.…») is never a name or an identity line — agency users find it under «Detalles
 * técnicos».
 */
export function unlinkedIdentity(src: { conversationId: string; conversationRef: string }): PersonIdentity {
  const ref = src.conversationRef.trim();
  const digits = ref.replace(/\D/g, "");
  const isPhone = !isRawChannelId(ref) && /^[+\d\s().-]+$/.test(ref) && digits.length >= 10 && digits.length <= 15;
  const phone = isPhone ? formatInternational(ref.startsWith("+") ? ref : `+${digits}`) || ref : null;
  const title = personTitle({ name: null, whatsappUsername: null });
  return {
    contactId: null,
    name: title.name,
    nameIsPlaceholder: true,
    identityLine: phone,
    initials: personInitials(title.name, true, !!phone),
    avatarSeed: src.conversationId,
    clientType: null,
    origin: null,
  };
}

export async function loadAppointmentRaw(
  tenantId: string,
  clientId: string,
  a: AppointmentListItem,
  viewer: FichaViewer,
  ctx: {
    modules: FichaModules;
    staff: Map<string, StaffRow>;
    timezone: string;
    viewerUserId: string;
    /** The Agenda's own per-appointment answer (gateAppointment with agenda.book); the review page
     *  approximates it. */
    canModify?: boolean;
  },
): Promise<AppointmentRaw> {
  const wantPayment = viewer.perms.has("payments.view");
  const [recorded, methods, person, service] = await Promise.all([
    wantPayment && a.status === "completed" ? getRecordedPaymentForAppointment(tenantId, clientId, a.id) : Promise.resolve(null),
    wantPayment && a.status === "completed" ? listPaymentMethods(tenantId, clientId) : Promise.resolve([]),
    a.contact_id
      ? loadPersonRaw(tenantId, clientId, a.contact_id, viewer, {
          modules: ctx.modules,
          staff: ctx.staff,
          timezone: ctx.timezone,
          // The appointment's own conversation (an agent booking) wins; otherwise the person's latest.
          ...(a.source_conversation_id ? { conversationId: a.source_conversation_id } : {}),
        })
      : Promise.resolve(null),
    // fase-2 A: the live service, only for its colour (archived services keep theirs).
    getServiceById(tenantId, clientId, a.service_id),
  ]);
  return {
    clientId,
    appt: {
      ...toApptRaw(a, ctx.staff),
      publicReference: a.public_reference,
      durationMin: a.duration_min_snapshot,
      origin: a.origin,
      price: a.price_snapshot,
      contactId: a.contact_id,
      guestName: a.guest_name,
      // The agenda computes this per appointment with the server's own gate; an agency viewer
      // passes it (canAccessSchedulingSite/Staff are true for non-professional logins).
      canModify: ctx.canModify ?? !viewer.isProfessional,
      // Known only to a viewer who may see payments — the Agenda's lock reads payment_state, which
      // is likewise only loaded with payments.view (the server refuses the change regardless).
      paymentLocked: !!recorded,
      serviceColor: service ? serviceColorOf(service) : null,
    },
    payment: wantPayment
      ? {
          state: a.status === "completed" ? (recorded ? "recorded" : "pending") : null,
          total: recorded?.total ?? null,
          method: recorded ? (methods.find((m) => m.key === recorded.method_key)?.label ?? recorded.method_key) : null,
          recordedByMe: recorded ? recorded.recorded_by === ctx.viewerUserId : null,
          paidAt: recorded ? recorded.paid_at.toISOString() : null,
        }
      : null,
    person,
  };
}
