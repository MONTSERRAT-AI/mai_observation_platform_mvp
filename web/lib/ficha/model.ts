import type { OriginKind } from "@worker/db/repositories/attribution.js";
import type { CustomerType, MessagingConsent } from "@worker/db/repositories/contacts.js";
import type { OpportunityStage, OpportunityStatus } from "@worker/db/repositories/pipeline.js";
import type { AppointmentStatus } from "@/components/scheduling/agenda/status";

/**
 * THE FICHA SYSTEM (ux-2) — the serializable VIEW MODELS every ficha renders from.
 *
 * One rule shapes this file: a component never decides WHAT a viewer may see. The server
 * fetches (lib/ficha/load.ts), the pure builders (lib/ficha/build.ts) apply the permission
 * rules and compute every label, and the components in components/ficha only draw what
 * they are handed. So a field that is absent here is absent on screen — money a Setter may
 * not see, a phone a professional login may not see, a link to a module that is off.
 *
 * Client-safe: type-only imports, no server code. See docs/ux/ficha-system.md.
 */

/** Where the ficha was opened. Context decides the ORDER of sections, never their design. */
/** «record» = the full contact page (ux-3 D): the same sections, laid out for a page. */
export type FichaContext = "contactos" | "inbox" | "pipeline" | "agenda" | "record";

/** The sections of a person's ficha. Each is one shared component. */
export type PersonSectionKey =
  | "sale"
  | "next"
  | "appointments"
  | "visits"
  | "messages"
  | "notes"
  | "tags"
  | "businessData"
  | "consent"
  | "technical"
  /** Full page only: the host's timeline, in the shared section frame. */
  | "activity"
  /** Full page only: assigning an unclassified origin (campaigns.manage), the host's editor. */
  | "origin";

// ── Shared chips ───────────────────────────────────────────────────────────────────

export interface OriginChipView {
  kind: OriginKind | null;
  /** The chip's word («Anuncio», «WhatsApp», «Página de reservas»…). */
  label: string;
  /** The ad's name, quietly after the label and the part that truncates; null otherwise. */
  detail: string | null;
  /** The full text for the tooltip («Origen: Anuncio de Meta · Promo corte · Campaña noviembre»). */
  title: string;
  /** The categorical tone utilities from lib/originDisplay (tokens only). */
  toneClass: string;
  /** Where the origin leads: the campaign it came from, else the contacts who came the same way.
   *  Null when the viewer may not open that screen. */
  href: string | null;
}

export interface ClientTypeView {
  type: CustomerType;
  label: string;
  title: string;
}

/** A professional, drawn by the ONE staff avatar (photo, else initials). */
export interface StaffView {
  /** The professional's id (the same staff row the Agenda draws), null for a historic name only. */
  id: string | null;
  name: string;
  photoUrl: string | null;
  initials: string;
}

// ── The identity header ────────────────────────────────────────────────────────────

export interface PersonIdentity {
  contactId: string | null;
  /** The display title: a real name, else «@usuario», else «Sin nombre». Never a phone or an id. */
  name: string;
  /** True when `name` is the «Sin nombre» placeholder (drawn quieter). */
  nameIsPlaceholder: boolean;
  /** ONE line: the phone formatted for reading, or «@usuario» when there is no phone, or the
   *  email. Never a raw channel id. Null when there is nothing a person can read. */
  identityLine: string | null;
  initials: string;
  /** Seeds the avatar tone so the same person is the same colour on every screen. */
  avatarSeed: string;
  clientType: ClientTypeView | null;
  origin: OriginChipView | null;
}

/** MAI does not call: there is no «Llamar» action anywhere in the ficha system (ux-1b). */
export type QuickActionKey = "conversation" | "book" | "record";

/** The quick actions, ALWAYS in this order. «Conversación» is always first. */
export const QUICK_ACTION_ORDER: readonly QuickActionKey[] = ["conversation", "book", "record"];

export interface QuickAction {
  key: QuickActionKey;
  /** The visible label: «Conversación», «Agendar», «Abrir ficha completa». */
  label: string;
  /** The action's full name (accessible name); contains `label`. */
  name: string;
  /** Where it goes; null when it is shown DISABLED (then `disabledReason` says why). */
  href: string | null;
  /** Why it can't be used, shown as its tooltip (e.g. no conversation yet). */
  disabledReason: string | null;
}

// ── Sections ───────────────────────────────────────────────────────────────────────

export interface ApptBrief {
  id: string;
  /** «Jue 26 nov» */
  dayLabel: string;
  /** «10:00 – 10:45» */
  timeLabel: string;
  service: string;
  staff: StaffView | null;
  status: AppointmentStatus;
  /** D3 «Sin cerrar» (statusLabel already says it). */
  unclosed: boolean;
  statusLabel: string;
  /** Opens this appointment in the agenda (null when the agenda is off for this viewer). */
  href: string | null;
}

export interface VisitsView {
  attended: number;
  noShows: number;
  /** «12 nov · hace 2 sem», or null when they never attended. */
  lastVisitLabel: string | null;
  /** Full page: what they have spent — only with payments.view (it is a sum of cobros). */
  value: { spent: string; average: string | null } | null;
  /** Full page: their habits (agenda.view): usual professional, usual service, how often. */
  habits: { staff: string | null; service: string | null; cadence: string | null } | null;
}

export type SaleStepState = "done" | "current" | "skipped" | "todo" | "lost";

export interface SaleStep {
  key: OpportunityStage;
  label: string;
  state: SaleStepState;
  /** «hace 3 d» when the step was reached. */
  atLabel: string | null;
}

export interface SaleView {
  id: string;
  href: string | null;
  stage: OpportunityStage;
  stageLabel: string;
  status: OpportunityStatus;
  statusLabel: string;
  steps: SaleStep[];
  /** «3 d en Calificado» — open sales only. */
  inStageLabel: string | null;
  lost: { reason: string; note: string | null; atLabel: string | null } | null;
  qualification: { service: string | null; timeframe: string | null } | null;
  /** Only when the viewer may see payments (payments.view). */
  payment: { amount: string; method: string | null } | null;
  /** What the sale's own actions may do (pipeline.edit). */
  actions: { qualify: boolean; unqualify: boolean; lose: boolean; reopen: boolean };
  /** For a viewer who may edit: why a lost sale can no longer be reopened (outside the window). */
  reopenNote: string | null;
}

export interface MessageView {
  id: string;
  senderLabel: string;
  fromCustomer: boolean;
  text: string;
  atLabel: string;
}

export interface NoteItem {
  id: string;
  body: string;
  /** «Laura · 12 nov» */
  meta: string;
}

export interface TagItem {
  id: string;
  name: string;
  color: string;
}

/** A possible duplicate of this person (an open candidate), for «Más acciones». */
export interface DuplicateOption {
  candidateId: string;
  keepId: string;
  duplicateId: string;
  /** The OTHER contact's display title (never a raw id). */
  otherName: string;
}

export interface FieldItem {
  label: string;
  value: string;
}

export interface ConsentView {
  state: MessagingConsent;
  label: string;
  /** «Registrar» when nobody asked yet and the viewer may edit; null otherwise. */
  actionLabel: string | null;
}

export interface TechItem {
  label: string;
  value: string;
  /** saas-5a: a link (agency only) — shown outside the collapsed block, e.g. «Turnos del asistente». */
  href?: string;
}

export interface PersonFichaView {
  context: FichaContext;
  clientId: string;
  identity: PersonIdentity;
  actions: QuickAction[];
  next: ApptBrief | null;
  /** The agenda is on for this viewer (otherwise Próxima cita / Visitas / Citas are not drawn). */
  schedulingVisible: boolean;
  appointments: { upcoming: ApptBrief[]; past: ApptBrief[]; total: number } | null;
  visits: VisitsView | null;
  sale: SaleView | null;
  messages: { items: MessageView[]; href: string | null } | null;
  notes: { items: NoteItem[]; total: number; canAdd: boolean } | null;
  /** `catalogue` = the business's tags not on this person yet (only when the viewer may edit). */
  tags: { items: TagItem[]; canEdit: boolean; catalogue: TagItem[] } | null;
  businessData: FieldItem[] | null;
  consent: ConsentView | null;
  technical: TechItem[] | null;
  canEditContact: boolean;
  /** Contactos' «Más acciones»: merge or dismiss a duplicate, delete the contact (contacts.delete). */
  manage: { duplicates: DuplicateOption[]; canDelete: boolean } | null;
}

/** The Inbox «Ficha del cliente» endpoint: the person's ficha, or — when the conversation has no
 *  linked contact — the identity the conversation itself can give and whether it may be linked. */
export type InboxFichaResponse =
  | { kind: "person"; view: PersonFichaView }
  | { kind: "unlinked"; clientId: string; identity: PersonIdentity; canLink: boolean; technical: TechItem[] | null };

// ── The appointment ficha ──────────────────────────────────────────────────────────

export type StateOptionKey = "scheduled" | "confirmed" | "completed";

export interface StateOption {
  key: StateOptionKey;
  label: string;
  disabled: boolean;
  hint: string | null;
}

export type ApptFooterAction = "confirm" | "complete" | "charge" | "book_again";
export type ApptOverflowAction = "cancel" | "no_show";

export interface ConfirmCopy {
  title: string;
  body: string;
  confirmLabel: string;
  /** Optional reasons to pick from («Cancelar cita»); «Otro» opens a short text. */
  reasons?: readonly string[];
}

/** What the «time has passed» notice offers inline: the two outcomes the viewer may record. */
export type ApptNoticeAction = "completed" | "no_show";

export interface AppointmentFichaView {
  id: string;
  clientId: string;
  service: string;
  /** fase-2 A: the service's palette colour — the dot beside the service, the same colour as
   *  the appointment's block on the Agenda. */
  serviceColor: string;
  /** «Jue 26 nov · 10:00 – 10:45 · 45 min» (the accessible name; the first row shows it). */
  whenLabel: string;
  /** Under the service in the header: who it is for («Laura Gómez», «Atención sin cita»). */
  subtitle: string;
  status: AppointmentStatus;
  /** D3 «Sin cerrar»: live (scheduled/confirmed) and its time already ended. statusLabel says it. */
  unclosed: boolean;
  statusLabel: string;
  /** The state control (first thing in the body); null when this viewer may not act. */
  stateOptions: StateOption[] | null;
  /** The short "time has passed" notice, one line, with the outcomes the viewer may record inline
   *  (Completada · Inasistencia). */
  notice: { text: string; actions: ApptNoticeAction[]; completeLabel: string } | null;
  rows: {
    when: { value: string; editable: boolean };
    service: { name: string; price: string | null; editable: boolean };
    staff: { staff: StaffView | null; editable: boolean };
    /** Why service and professional cannot change (a recorded payment) — said once. */
    lockedHint: string | null;
    /** The PERSON's origin (the shared chip) — null when the viewer may not see origins. */
    origin: OriginChipView | null;
    /** How the booking came in («Reserva en línea», «Agente de reservas», «Mostrador»…). */
    bookedVia: string;
  };
  /** Cobro — only with payments.view. */
  payment: {
    stateLabel: string;
    tone: "ok" | "pending" | "none";
    total: string | null;
    detail: string | null;
  } | null;
  /** The person, with the shared identity header (null for a walk-in with nobody linked). */
  person: PersonFichaView | null;
  /** A walk-in / guest without a contact: just a name line. */
  guestLabel: string | null;
  /** `disabled`: «Completar y cobrar» on a confirmed appointment that has not started yet. */
  primary: { key: ApptFooterAction; label: string; disabled?: boolean } | null;
  overflow: Array<{ key: ApptOverflowAction; label: string; confirm: ConfirmCopy }>;
  technical: TechItem[] | null;
}

// ── «Nueva cita» ───────────────────────────────────────────────────────────────────

export interface NewApptService {
  id: string;
  name: string;
  durationLabel: string;
  /** Null when the service has no price (shown as «A consultar»). */
  price: string | null;
}

export interface NewApptClient {
  id: string;
  name: string;
  identityLine: string | null;
  initials: string;
  avatarSeed: string;
  hint: string | null;
}

export interface NewApptStaff {
  id: string;
  staff: StaffView;
}

export interface NewAppointmentView {
  clientId: string;
  siteName: string;
  dayLabel: string;
  services: NewApptService[];
  recentClients: NewApptClient[];
  staff: NewApptStaff[];
  /** Free start times for the day being shown («09:00»…). */
  slots: string[];
  /** «Hora de Bogotá (GMT-5)» */
  timezoneLabel: string;
}
