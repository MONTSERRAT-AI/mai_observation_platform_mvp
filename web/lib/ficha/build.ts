import type { OriginKind } from "@worker/db/repositories/attribution.js";
import type { CustomerType, MessagingConsent } from "@worker/db/repositories/contacts.js";
import type { LostReason, OpportunityStage, OpportunityStatus } from "@worker/db/repositories/pipeline.js";
import type { PermissionKey } from "@/lib/permissions/catalog";
import { appointmentActionPlan } from "@/lib/appointmentActionPlan";
import { isUnclosedAppointment, UNCLOSED_LABEL } from "@worker/metrics/state.js";
import { botKey } from "@worker/scheduling/botValues.js";
import { customFieldLabel, customerTypeLabel, CUSTOMER_TYPE_HELP } from "@/lib/contactLabels";
import { priceLabelCOP } from "@/lib/money";
import { originColumnAdName, originColumnChip, originColumnDetail, originGroupOf, originKindLabel } from "@/lib/originDisplay";
import { LOST_REASON_LABEL, STAGE_LABEL, STATUS_LABEL } from "@/lib/pipelineBoard";
import { siteDayKey } from "@/lib/siteCalendar";
import { serviceColorOf } from "@/lib/serviceColor";
import { CANCEL_REASONS, STATUS_NAME, type AppointmentStatus } from "@/components/scheduling/agenda/status";
import { fichaAgo, fichaDate, fichaDay, fichaDuration, fichaTimeRange } from "./format";
import type {
  ApptBrief,
  AppointmentFichaView,
  ClientTypeView,
  DuplicateOption,
  FichaContext,
  OriginChipView,
  PersonFichaView,
  StaffView,
  StateOption,
} from "./model";
import { fichaHref, identityLine, personInitials, personTitle, quickActions, saleSteps, staffInitialsOf, timeInStage } from "./rules";

/**
 * PURE builders: what the server fetched (the *Raw shapes) + who is looking (FichaViewer) +
 * the clock → the view a ficha draws. EVERY permission rule of the ficha system is applied
 * here, in one place, so the components can stay dumb and a test can prove each rule
 * (test/unit/fichaBuild.test.ts). The rules are the ones the screens already enforce today —
 * this file moves them, it does not invent new ones:
 *
 *   contact data, notes, tags, business data   contacts.view (crm on)     — as Contactos
 *   adding notes / editing tags / consent      contacts.edit              — as crmActions
 *   origin chip                                campaigns.view             — as the contacts list
 *   the sale                                   pipeline.view (crm on)     — as the Pipeline page
 *   the sale's payment amount                  payments.view              — as the sale drawer
 *   the sale's actions                         pipeline.edit              — as pipelineActions
 *   appointments, visits                       agenda.view (scheduling on)
 *   «Agendar»                                  agenda.book (scheduling on)
 *   list price of a service                    agenda.view                — unchanged from Agenda
 *   Cobro                                      payments.view; record = payments.record
 *   messages, «Conversación»                   inbox.view (inbox on)
 *   a professional login                       no phone, no Inbox/CRM links — as Agenda
 *   «Detalles técnicos»                        agency users only
 */

export interface FichaViewer {
  perms: ReadonlySet<PermissionKey>;
  /** Agency (tenant owner/admin): may see the collapsed technical details. */
  isAgency: boolean;
  /** A professional login (bound to one staff column): no contact points, no CRM/Inbox links. */
  isProfessional: boolean;
}

export interface OriginSource {
  kind: OriginKind | null;
  adName: string | null;
  adHeadline: string | null;
  adIsTest: boolean | null;
  campaignName: string | null;
  /** The campaign the origin belongs to (its screen), when known. */
  campaignId?: string | null;
}

export interface ApptRaw {
  id: string;
  staffId?: string | null;
  startAt: string;
  endAt: string;
  status: AppointmentStatus;
  serviceName: string;
  staffName: string | null;
  staffPhotoUrl: string | null;
  siteTimezone: string;
}

export interface PersonRaw {
  clientId: string;
  /** The client's timezone for dates that have no site of their own (notes). */
  timezone: string;
  modules: { crm: boolean; scheduling: boolean; inbox: boolean };
  contact: {
    id: string;
    name: string | null;
    phoneE164: string | null;
    /** phoneE164 formatted for reading, on the server («+57 300 123 4567»). */
    phoneDisplay: string | null;
    whatsappUsername: string | null;
    email: string | null;
    channel: string;
    channelUserId: string;
    customerType: CustomerType;
    consent: MessagingConsent;
    origin: OriginSource;
    customFields: Record<string, unknown>;
  };
  fieldDefs: Array<{ key: string; label: string; type: string }>;
  /** start_at ASC, as listAppointmentsForContact returns them. */
  appointments: ApptRaw[];
  sale: {
    id: string;
    stage: OpportunityStage;
    status: OpportunityStatus;
    stamps: Record<OpportunityStage, string | null>;
    lostReason: LostReason | null;
    lostNote: string | null;
    closedAt: string | null;
    qualService: string | null;
    qualTimeframe: string | null;
    payment: { total: string; method: string | null } | null;
    /** The business's reopen window (pipeline_settings.reopen_window_days); absent = no limit known. */
    reopenWindowDays?: number | null;
  } | null;
  conversationId: string | null;
  /** Oldest → newest; the builder keeps the last two. */
  messages: Array<{ id: string; sender: "user" | "bot" | "human_agent"; text: string | null; at: string }>;
  notes: Array<{ id: string; body: string; authorName: string | null; createdAt: string }>;
  tags: Array<{ id: string; name: string; color: string }>;
  /** The business's tag catalogue (loaded only for a viewer who may edit tags). */
  tagCatalogue?: Array<{ id: string; name: string; color: string }>;
  /** Full page: the derived value profile over completed visits (getContactValueProfile). */
  profile?: {
    lifetimeValue: string | null;
    averageTicket: string | null;
    usualStaffName: string | null;
    usualServiceName: string | null;
    avgDaysBetweenVisits: number | null;
  } | null;
  /** Open duplicate candidates of this person (loaded only with contacts.delete). */
  duplicates?: DuplicateOption[];
  /** Which modules beyond the three ficha ones are on (the campaign screen needs `campaigns`). */
  campaignsModule?: boolean;
}

const has = (v: FichaViewer, k: PermissionKey) => v.perms.has(k);

// ── Shared pieces ──────────────────────────────────────────────────────────────────

/** THE origin chip for a person — one label, one tone, one tooltip on every screen. `links`
 *  says where it may lead: the campaign (its screen), else the contacts list filtered to the
 *  same origin; null = a plain chip. */
export function originChipView(src: OriginSource, links: { clientId: string; campaign: boolean; contacts: boolean } | null = null): OriginChipView {
  const chip = originColumnChip(src.kind);
  const col = { originKind: src.kind, adName: src.adName, adHeadline: src.adHeadline, adIsTest: src.adIsTest, campaignName: src.campaignName };
  const ad = originColumnAdName(col);
  const kindLabel = src.kind === "meta_ad" && src.adIsTest ? "Anuncio de prueba" : originKindLabel(src.kind);
  const detail = originColumnDetail(col);
  const title = detail && !kindLabel.includes(detail) ? `${kindLabel} · ${detail}` : kindLabel;
  const href = !links
    ? null
    : src.campaignId && links.campaign
      ? fichaHref.campaign(links.clientId, src.campaignId)
      : links.contacts
        ? fichaHref.contactsByOrigin(links.clientId, originGroupOf(src.kind))
        : null;
  return { kind: src.kind, label: chip.label, detail: ad, title: `Origen: ${title}`, toneClass: chip.tone, href };
}

export function clientTypeView(type: CustomerType): ClientTypeView {
  return { type, label: customerTypeLabel(type), title: CUSTOMER_TYPE_HELP };
}

export function staffView(name: string | null, photoUrl: string | null, id: string | null = null): StaffView | null {
  if (!name) return null;
  return { id, name, photoUrl: photoUrl && /^https:\/\//.test(photoUrl) ? photoUrl : null, initials: staffInitialsOf(name) };
}

function apptBrief(a: ApptRaw, clientId: string, canOpenAgenda: boolean, now: Date): ApptBrief {
  return {
    id: a.id,
    dayLabel: fichaDay(a.startAt, a.siteTimezone, now),
    timeLabel: fichaTimeRange(a.startAt, a.endAt, a.siteTimezone),
    service: a.serviceName,
    staff: staffView(a.staffName, a.staffPhotoUrl, a.staffId ?? null),
    status: a.status,
    unclosed: isUnclosedAppointment(a.status, a.endAt, now.getTime()),
    statusLabel: isUnclosedAppointment(a.status, a.endAt, now.getTime()) ? UNCLOSED_LABEL : (STATUS_NAME[a.status] ?? a.status),
    href: canOpenAgenda ? fichaHref.appointment(clientId, a.id, siteDayKey(a.startAt, a.siteTimezone)) : null,
  };
}

/** Consent as one plain sentence in the «Mensajería» row (the record keeps its long form). */
const CONSENT_LINE: Record<MessagingConsent, string> = {
  opted_in: "Aceptó recibir mensajes",
  opted_out: "No quiere recibir mensajes",
  unknown: "Sin registro de consentimiento",
};

const SENDER: Record<string, string> = { user: "Cliente", bot: "Bot", human_agent: "Agente" };

// ── The person ─────────────────────────────────────────────────────────────────────

export function buildPersonFicha(raw: PersonRaw, viewer: FichaViewer, context: FichaContext, now: Date): PersonFichaView {
  const c = raw.contact;
  const crm = raw.modules.crm && has(viewer, "contacts.view");
  const agenda = raw.modules.scheduling && has(viewer, "agenda.view");
  const inbox = raw.modules.inbox && has(viewer, "inbox.view") && !viewer.isProfessional;
  const contactPoints = !viewer.isProfessional;

  const title = personTitle({ name: c.name, whatsappUsername: c.whatsappUsername });
  const line = contactPoints ? identityLine({ phoneDisplay: c.phoneDisplay, whatsappUsername: c.whatsappUsername, email: c.email, title: title.name }) : null;

  const conversationId = inbox ? raw.conversationId : null;
  const actions = quickActions({
    clientId: raw.clientId,
    contactId: c.id,
    canOpenInbox: inbox,
    conversationId,
    canBook: raw.modules.scheduling && has(viewer, "agenda.book"),
    // On the full page the record IS where we are: no «Abrir ficha completa».
    canOpenRecord: crm && !viewer.isProfessional && context !== "record",
  });

  // Appointments: live + future = upcoming; the rest = past (most recent first).
  const nowMs = now.getTime();
  const upcomingRaw = raw.appointments.filter((a) => (a.status === "scheduled" || a.status === "confirmed") && Date.parse(a.startAt) >= nowMs);
  const pastRaw = raw.appointments.filter((a) => !upcomingRaw.includes(a)).reverse();
  const completed = raw.appointments.filter((a) => a.status === "completed");
  const lastVisit = completed[completed.length - 1] ?? null;
  const brief = (a: ApptRaw) => apptBrief(a, raw.clientId, agenda, now);

  const sale = raw.sale && raw.modules.crm && has(viewer, "pipeline.view") ? raw.sale : null;
  const canEditSale = has(viewer, "pipeline.edit");
  // A lost sale reopens only inside the business's window, as reopenOpportunityAction enforces.
  const lostDays = sale?.status === "lost" && sale.closedAt ? Math.floor((now.getTime() - Date.parse(sale.closedAt)) / 86_400_000) : null;
  const window = sale?.reopenWindowDays ?? null;
  const inReopenWindow = sale?.status === "lost" && (window === null || (lostDays !== null && lostDays <= window));
  const recentMessages = raw.messages.slice(-2);

  const businessData = crm
    ? raw.fieldDefs
        .map((d) => ({ label: d.label, value: customFieldLabel(d.type, c.customFields[d.key]) }))
        .filter((f) => f.value !== "—")
    : null;

  return {
    context,
    clientId: raw.clientId,
    identity: {
      contactId: c.id,
      name: title.name,
      nameIsPlaceholder: title.placeholder,
      identityLine: line,
      initials: personInitials(title.name, title.placeholder, !!c.phoneE164),
      avatarSeed: c.id,
      clientType: crm ? clientTypeView(c.customerType) : null,
      // No chip for a person whose origin was never classified (never an invented «Desconocido»).
      origin:
        crm && has(viewer, "campaigns.view") && c.origin.kind
          ? originChipView(c.origin, { clientId: raw.clientId, campaign: raw.campaignsModule !== false, contacts: !viewer.isProfessional })
          : null,
    },
    actions,
    schedulingVisible: agenda,
    next: agenda && upcomingRaw[0] ? brief(upcomingRaw[0]) : null,
    appointments: agenda
      ? context === "record"
        ? { upcoming: upcomingRaw.slice(1).map(brief), past: pastRaw.slice(0, 10).map(brief), total: raw.appointments.length }
        : { upcoming: upcomingRaw.slice(1, 4).map(brief), past: pastRaw.slice(0, 3).map(brief), total: raw.appointments.length }
      : null,
    visits: agenda
      ? {
          attended: completed.length,
          noShows: raw.appointments.filter((a) => a.status === "no_show").length,
          lastVisitLabel: lastVisit ? `${fichaDate(lastVisit.startAt, lastVisit.siteTimezone, now)} · ${fichaAgo(lastVisit.startAt, now)}` : null,
          // Money: a customer's value is a sum of their cobros, so it follows payments.view
          // (the ficha's money key) — ux-2 audit gap 1, full page.
          value:
            raw.profile && has(viewer, "payments.view") && raw.profile.lifetimeValue
              ? { spent: priceLabelCOP(raw.profile.lifetimeValue) ?? raw.profile.lifetimeValue, average: raw.profile.averageTicket ? priceLabelCOP(raw.profile.averageTicket) : null }
              : null,
          habits:
            raw.profile && (raw.profile.usualStaffName || raw.profile.usualServiceName || raw.profile.avgDaysBetweenVisits)
              ? {
                  staff: raw.profile.usualStaffName,
                  service: raw.profile.usualServiceName,
                  cadence: raw.profile.avgDaysBetweenVisits ? `Cada ${Math.round(raw.profile.avgDaysBetweenVisits)} días` : null,
                }
              : null,
        }
      : null,
    sale: sale
      ? {
          id: sale.id,
          // In the Pipeline the ficha IS the sale: no link back to where we already are.
          href: context === "pipeline" ? null : fichaHref.sale(raw.clientId, sale.id),
          stage: sale.stage,
          stageLabel: STAGE_LABEL[sale.stage],
          status: sale.status,
          statusLabel: STATUS_LABEL[sale.status],
          steps: saleSteps(sale.stage, sale.status, sale.stamps, now),
          inStageLabel: timeInStage(sale.stage, sale.status, sale.stamps[sale.stage], now),
          lost:
            sale.status === "lost" && sale.lostReason
              ? { reason: LOST_REASON_LABEL[sale.lostReason], note: sale.lostNote, atLabel: sale.closedAt ? fichaAgo(sale.closedAt, now) : null }
              : null,
          qualification: sale.qualService || sale.qualTimeframe ? { service: sale.qualService, timeframe: sale.qualTimeframe } : null,
          payment: has(viewer, "payments.view") && sale.payment ? { amount: priceLabelCOP(sale.payment.total) ?? sale.payment.total, method: sale.payment.method } : null,
          actions: {
            qualify: canEditSale && sale.status === "open" && sale.stage === "lead",
            unqualify: canEditSale && sale.status === "open" && sale.stage === "qualified",
            lose: canEditSale && sale.status === "open",
            reopen: canEditSale && sale.status === "lost" && inReopenWindow,
          },
          reopenNote:
            canEditSale && sale.status === "lost" && !inReopenWindow
              ? lostDays === null
                ? "No se puede reabrir: no hay fecha de cierre. Una nueva conversación o reserva abrirá una venta nueva."
                : `No se puede reabrir: pasaron ${lostDays} días desde que se perdió (el límite son ${window}). Una nueva conversación o reserva abrirá una venta nueva.`
              : null,
        }
      : null,
    messages: inbox
      ? {
          items: recentMessages.map((m) => ({
            id: m.id,
            senderLabel: SENDER[m.sender] ?? "Cliente",
            fromCustomer: m.sender === "user",
            text: m.text?.trim() || "(sin texto)",
            atLabel: fichaAgo(m.at, now),
          })),
          href: conversationId ? fichaHref.conversation(raw.clientId, conversationId) : null,
        }
      : null,
    notes: crm
      ? {
          items: raw.notes.slice(0, 3).map((n) => ({ id: n.id, body: n.body, meta: `${n.authorName ?? "Sistema"} · ${fichaDate(n.createdAt, raw.timezone, now)}` })),
          total: raw.notes.length,
          canAdd: has(viewer, "contacts.edit"),
        }
      : null,
    tags: crm
      ? {
          items: raw.tags,
          canEdit: has(viewer, "contacts.edit"),
          catalogue: has(viewer, "contacts.edit") ? (raw.tagCatalogue ?? []).filter((t) => !raw.tags.some((x) => x.id === t.id)) : [],
        }
      : null,
    businessData: businessData && businessData.length > 0 ? businessData : null,
    consent: crm
      ? { state: c.consent, label: CONSENT_LINE[c.consent], actionLabel: c.consent === "unknown" && has(viewer, "contacts.edit") ? "Registrar" : null }
      : null,
    technical: viewer.isAgency
      ? [
          { label: "ID del contacto", value: c.id },
          { label: "ID del canal", value: c.channelUserId },
          { label: "Canal de llegada", value: c.channel },
        ]
      : null,
    canEditContact: crm && has(viewer, "contacts.edit"),
    manage:
      crm && (context === "contactos" || context === "record") && has(viewer, "contacts.delete")
        ? { duplicates: raw.duplicates ?? [], canDelete: true }
        : null,
  };
}

// ── The appointment ────────────────────────────────────────────────────────────────

export interface AppointmentRaw {
  clientId: string;
  appt: ApptRaw & {
    publicReference: string;
    durationMin: number;
    origin: string;
    price: string | null;
    contactId: string | null;
    guestName: string | null;
    /** The server's per-appointment gate (site + staff reach), as the agenda computes it. */
    canModify: boolean;
    /** A recorded payment locks the service and the professional (void → re-charge). */
    paymentLocked: boolean;
    /** fase-2 A: the live service's palette colour (lib/serviceColor); absent when the service no
     *  longer exists — the ficha then uses the family its snapshot name suggests, as the Agenda does. */
    serviceColor?: string | null;
  };
  payment: { state: "recorded" | "pending" | null; total: string | null; method: string | null; recordedByMe: boolean | null; paidAt: string | null } | null;
  person: PersonRaw | null;
}

/** «Reservada por». saas-3.2: the lookup turns either bot value into the "bot" key. */
export const BOOKED_VIA: Record<string, string> = {
  public: "Reserva en línea",
  bot: "Agente de reservas",
  internal: "Mostrador",
  walk_in: "Atención sin cita",
};

export function buildAppointmentFicha(raw: AppointmentRaw, viewer: FichaViewer, now: Date): AppointmentFichaView {
  const a = raw.appt;
  const tz = a.siteTimezone;
  const live = a.status === "scheduled" || a.status === "confirmed";
  const plan = appointmentActionPlan({ canOperate: has(viewer, "agenda.book"), canModify: a.canModify, status: a.status, startAt: a.startAt, now: now.getTime() });
  const range = fichaTimeRange(a.startAt, a.endAt, tz);
  const started = Date.parse(a.startAt) <= now.getTime();
  const ended = Date.parse(a.endAt) <= now.getTime();

  const stateOptions: StateOption[] | null =
    plan.allowed && live
      ? (["scheduled", "confirmed", "completed"] as const).map((key) => ({
          key,
          label: STATUS_NAME[key],
          disabled: key !== a.status && !plan.transitions.includes(key as Exclude<AppointmentStatus, "scheduled">),
          hint: key === "completed" && !started ? "Completada se habilita cuando empiece la cita." : null,
        }))
      : null;

  const person = raw.person ? buildPersonFicha(raw.person, viewer, "agenda", now) : null;
  const canVoid = has(viewer, "payments.void");
  const lockedHint =
    a.paymentLocked && plan.changeService
      ? canVoid
        ? "Servicio y profesional: tiene un cobro registrado; anúlalo para cambiarlos."
        : "Servicio y profesional: tiene un cobro registrado. Pídele al dueño que lo anule."
      : null;

  let payment: AppointmentFichaView["payment"] = null;
  if (has(viewer, "payments.view")) {
    if (a.status === "completed" && raw.payment?.state === "recorded") {
      const who = raw.payment.recordedByMe ? "registrado por ti" : "registrado por el equipo";
      const when = raw.payment.paidAt ? fichaDate(raw.payment.paidAt, tz, now) : null;
      payment = {
        stateLabel: "Cobro registrado",
        tone: "ok",
        total: raw.payment.total ? priceLabelCOP(raw.payment.total) : null,
        detail: [raw.payment.method, who, when].filter(Boolean).join(" · "),
      };
    } else if (a.status === "completed") {
      payment = { stateLabel: "Cobro pendiente", tone: "pending", total: null, detail: "Se puede registrar ahora o después." };
    } else if (a.status === "cancelled") {
      payment = { stateLabel: "Sin cobro", tone: "none", total: null, detail: "Cita cancelada: no hay cobro." };
    } else if (a.status === "no_show") {
      payment = { stateLabel: "Sin cobro", tone: "none", total: null, detail: "Inasistencia: no hay cobro." };
    } else {
      payment = { stateLabel: "Aún sin cobro", tone: "none", total: null, detail: "El cobro se registra al completar la cita." };
    }
  }

  // The footer's one primary (operator decision, 2026-11-28):
  //   Sin confirmar, still ahead           → «Confirmar cita»
  //   Confirmada, or its time has passed   → «Completar y cobrar»: the payments phase's single
  //     operation (the charge step completes + records in one transaction). Before the start it
  //     waits, disabled, like «Completada» in the state control (whose hint says why). A login
  //     without payments.record cannot charge, so it reads «Marcar completada».
  //   Completada, no payment yet           → «Registrar cobro» (payments.record)
  //   Completada and paid (or no cobro to take), cancelled, no-show → «Reservar de nuevo»
  const canCharge = has(viewer, "payments.record");
  const completeLabel = canCharge ? "Completar y cobrar" : "Marcar completada";
  let primary: AppointmentFichaView["primary"] = null;
  if (plan.allowed && a.status === "scheduled" && !started) primary = { key: "confirm", label: "Confirmar cita" };
  else if (plan.complete) primary = { key: "complete", label: completeLabel };
  else if (plan.completeWaitsForStart && a.status === "confirmed") primary = { key: "complete", label: completeLabel, disabled: true };
  else if (a.status === "completed" && raw.payment?.state === "pending" && canCharge) primary = { key: "charge", label: "Registrar cobro" };
  else if (!live && a.contactId && has(viewer, "agenda.book")) primary = { key: "book_again", label: "Reservar de nuevo" };

  const who = person?.identity.nameIsPlaceholder === false ? person.identity.name : "La persona";
  const overflow: AppointmentFichaView["overflow"] = [];
  if (plan.transitions.includes("cancelled"))
    overflow.push({
      key: "cancel",
      label: "Cancelar cita",
      confirm: {
        title: "¿Cancelar esta cita?",
        body: `Se libera el horario de ${range} y queda en el historial como cancelada. No se le avisa a nadie, salvo que una automatización del negocio lo haga.`,
        confirmLabel: "Cancelar cita",
        reasons: CANCEL_REASONS,
      },
    });
  if (plan.transitions.includes("no_show"))
    overflow.push({
      key: "no_show",
      label: "Marcar inasistencia",
      confirm: {
        title: "¿Marcar inasistencia?",
        body: `${who} queda como que no asistió a la cita de ${range}. Si la cita tiene una venta abierta, la venta se marca perdida con el motivo «No asistió».`,
        confirmLabel: "Marcar inasistencia",
      },
    });

  return {
    id: a.id,
    clientId: raw.clientId,
    service: a.serviceName,
    serviceColor: serviceColorOf({ color: a.serviceColor ?? null, name: a.serviceName }),
    whenLabel: `${fichaDay(a.startAt, tz, now)} · ${range} · ${fichaDuration(a.durationMin)}`,
    subtitle: person ? person.identity.name : (a.guestName?.trim() || (a.origin === "walk_in" ? "Atención sin cita" : "Sin contacto")),
    status: a.status,
    // D3: past its end and still scheduled/confirmed → «Sin cerrar» (never closed by itself).
    unclosed: live && ended,
    statusLabel: live && ended ? UNCLOSED_LABEL : (STATUS_NAME[a.status] ?? a.status),
    stateOptions,
    notice:
      live && ended
        ? {
            text: "Sin cerrar: ya terminó y nadie marcó qué pasó. No cuenta como atendida ni como próxima hasta que la cierres.",
            actions: (["completed", "no_show"] as const).filter((t) => plan.transitions.includes(t)),
            completeLabel,
          }
        : null,
    rows: {
      when: { value: `${fichaDay(a.startAt, tz, now)} · ${range} · ${fichaDuration(a.durationMin)}`, editable: plan.reschedule || plan.correctTime },
      service: {
        name: a.serviceName,
        price: has(viewer, "agenda.view") ? (priceLabelCOP(a.price) ?? "Sin precio") : null,
        editable: plan.changeService && !a.paymentLocked,
      },
      staff: {
        staff: staffView(a.staffName, a.staffPhotoUrl, a.staffId ?? null),
        editable: plan.correctTime && !a.paymentLocked && !viewer.isProfessional,
      },
      origin: person?.identity.origin ?? null,
      bookedVia: BOOKED_VIA[botKey(a.origin)] ?? "—",
      lockedHint,
    },
    payment,
    person,
    guestLabel: person ? null : (a.guestName?.trim() || (a.origin === "walk_in" ? "Atención sin cita" : "Sin contacto")),
    primary,
    overflow,
    technical: viewer.isAgency
      ? [
          { label: "Referencia", value: a.publicReference },
          { label: "ID de la cita", value: a.id },
        ]
      : null,
  };
}
