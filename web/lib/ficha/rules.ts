import { isMeaningfulName, isRawChannelId } from "@/lib/contactName";
import { STAGE_LABEL } from "@/lib/pipelineBoard";
import type { OpportunityStage, OpportunityStatus } from "@worker/db/repositories/pipeline.js";
import { fichaAgo, fichaSpan } from "./format";
import { QUICK_ACTION_ORDER, type FichaContext, type PersonSectionKey, type QuickAction, type QuickActionKey, type SaleStep } from "./model";

/**
 * The ficha system's pure RULES — identity, quick actions, section order, the sale progress
 * and the cross-screen links. Unit-tested (test/unit/fichaRules.test.ts); the doc that
 * explains them is docs/ux/ficha-system.md.
 */

// ── Identity ───────────────────────────────────────────────────────────────────────

/** Re-exported: the raw-channel-id rule lives with the shared name formatter (lib/contactName). */
export { isRawChannelId };

export const NO_NAME = "Sin nombre";

/** The title of a person: a real name, else «@usuario», else «Sin nombre». A phone is never
 *  the title (it is the identity line right below), and a raw id never is either. */
export function personTitle(src: { name: string | null; whatsappUsername: string | null }): { name: string; placeholder: boolean } {
  const name = src.name?.trim() ?? "";
  if (isMeaningfulName(name) && !isRawChannelId(name) && !/^\+?\d[\d\s().-]{5,}$/.test(name)) return { name, placeholder: false };
  const handle = src.whatsappUsername?.trim();
  if (handle) return { name: `@${handle}`, placeholder: false };
  return { name: NO_NAME, placeholder: true };
}

/**
 * The ONE identity line: the phone formatted for reading; else «@usuario» (when the title is not
 * already the handle); else the email; else nothing. `phoneDisplay` is formatted on the server
 * (libphonenumber), so the browser never downloads the metadata.
 */
export function identityLine(src: {
  phoneDisplay: string | null;
  whatsappUsername: string | null;
  email: string | null;
  title: string;
}): string | null {
  const phone = src.phoneDisplay?.trim();
  if (phone && !isRawChannelId(phone)) return phone;
  const handle = src.whatsappUsername?.trim();
  if (handle && src.title !== `@${handle}`) return `@${handle}`;
  const email = src.email?.trim();
  if (email && !isRawChannelId(email)) return email;
  return null;
}

/** Two letters for the avatar: from a real name; «@» handles give their first letter; a person
 *  known only by a number shows «#»; nobody at all shows «?». */
export function personInitials(title: string, placeholder: boolean, hasPhone: boolean): string {
  if (placeholder) return hasPhone ? "#" : "?";
  const t = title.replace(/^@/, "").trim();
  const words = t.split(/\s+/).filter(Boolean);
  const first = (w: string) => Array.from(w)[0] ?? "";
  const letters = words.length >= 2 ? first(words[0]) + first(words[words.length - 1]) : first(words[0] ?? "?");
  return letters.toLocaleUpperCase("es");
}

/** The professional's initials — first letter of the first two words (lib/avatarColor staffInitials). */
export function staffInitialsOf(name: string): string {
  const w = name.trim().split(/\s+/).filter(Boolean);
  return w.length === 0 ? "?" : w.slice(0, 2).map((x) => Array.from(x)[0] ?? "").join("").toLocaleUpperCase("es");
}

// ── Links between screens ──────────────────────────────────────────────────────────

export const fichaHref = {
  conversation: (clientId: string, conversationId: string) => `/clients/${clientId}/inbox?c=${conversationId}`,
  appointment: (clientId: string, appointmentId: string, siteDay: string) =>
    `/clients/${clientId}/scheduling/agenda?date=${siteDay}&appt=${appointmentId}`,
  sale: (clientId: string, opportunityId: string) => `/clients/${clientId}/pipeline?opp=${opportunityId}`,
  book: (clientId: string, contactId: string) => `/clients/${clientId}/scheduling/agenda?book=${contactId}`,
  record: (clientId: string, contactId: string) => `/clients/${clientId}/contacts/${contactId}`,
  campaign: (clientId: string, campaignId: string) => `/clients/${clientId}/campaigns/${campaignId}`,
  /** The contacts who came the same way (the list's origin facet). */
  contactsByOrigin: (clientId: string, group: string) => `/clients/${clientId}/contacts?origin=${group}`,
};

// ── Quick actions ──────────────────────────────────────────────────────────────────

const QUICK_ACTION_COPY: Record<QuickActionKey, { label: string; name: string }> = {
  conversation: { label: "Conversación", name: "Abrir conversación" },
  book: { label: "Agendar", name: "Agendar cita" },
  record: { label: "Abrir ficha completa", name: "Abrir ficha completa" },
};

/** The tooltip of a disabled «Conversación»: the person has no WhatsApp thread yet. */
export const NO_CONVERSATION_REASON = "Esta persona aún no ha escrito por WhatsApp";

/**
 * The quick actions, always in the same order: Conversación, Agendar, Abrir ficha completa.
 * MAI does not call, so there is no «Llamar» (docs/ux/ficha-system.md).
 *
 * «Conversación» is always first for a viewer who may open the Inbox: it opens the person's
 * conversation, or — when they have none (e.g. a booking-page contact) — it is shown DISABLED
 * with NO_CONVERSATION_REASON. A viewer who may not open the Inbox doesn't get it at all (a
 * disabled tile would give them a false reason). Agendar and the full record appear only when
 * possible for this viewer.
 */
export function quickActions(input: {
  clientId: string;
  contactId: string | null;
  /** The viewer may open the Inbox (module on + inbox.view, not a professional login). */
  canOpenInbox: boolean;
  /** The person's conversation, if they have one. */
  conversationId: string | null;
  canBook: boolean;
  canOpenRecord: boolean;
}): QuickAction[] {
  const out: QuickAction[] = [];
  for (const key of QUICK_ACTION_ORDER) {
    const copy = { key, ...QUICK_ACTION_COPY[key] };
    if (key === "conversation" && input.canOpenInbox) {
      out.push(input.conversationId
        ? { ...copy, href: fichaHref.conversation(input.clientId, input.conversationId), disabledReason: null }
        : { ...copy, href: null, disabledReason: NO_CONVERSATION_REASON });
    }
    if (key === "book" && input.contactId && input.canBook) out.push({ ...copy, href: fichaHref.book(input.clientId, input.contactId), disabledReason: null });
    if (key === "record" && input.contactId && input.canOpenRecord) out.push({ ...copy, href: fichaHref.record(input.clientId, input.contactId), disabledReason: null });
  }
  return out;
}

// ── Section order ──────────────────────────────────────────────────────────────────

/** Context decides the ORDER, never the design. Sections with no data are skipped. */
export const PERSON_SECTION_ORDER: Record<FichaContext, readonly PersonSectionKey[]> = {
  contactos: ["next", "visits", "sale", "messages", "appointments", "notes", "tags", "businessData", "consent", "technical"],
  // «Detalles técnicos» (the raw channel id) only ever reaches agency users (build.ts).
  inbox: ["next", "sale", "notes", "tags", "technical"],
  pipeline: ["sale", "messages", "next"],
  agenda: ["visits", "sale", "notes"],
  // The full page: the Contactos order + the timeline, on ONE column (phones).
  record: ["next", "visits", "sale", "messages", "appointments", "notes", "tags", "businessData", "consent", "origin", "activity", "technical"],
};

/** The full page on a desktop: the same sections in two columns — what is happening (main) and
 *  who the person is (side). On a phone they fall back to PERSON_SECTION_ORDER.record. */
export const PERSON_RECORD_COLUMNS: { main: readonly PersonSectionKey[]; side: readonly PersonSectionKey[] } = {
  main: ["next", "sale", "messages", "activity"],
  side: ["visits", "appointments", "notes", "tags", "businessData", "consent", "origin", "technical"],
};

// ── The sale progress ──────────────────────────────────────────────────────────────

export const SALE_STAGES: readonly OpportunityStage[] = ["lead", "qualified", "booked", "attended", "paid"];

/**
 * The five stages as a compact horizontal progress. A stage before the current one is «done»
 * when it was reached (its stamp exists) and «skipped» when the sale jumped over it (a direct
 * booking never qualified). A lost sale marks its stage «lost»; a won sale has no «current».
 */
export function saleSteps(
  stage: OpportunityStage,
  status: OpportunityStatus,
  stamps: Record<OpportunityStage, string | null>,
  now: Date,
): SaleStep[] {
  const at = SALE_STAGES.indexOf(stage);
  return SALE_STAGES.map((key, i) => {
    const stamp = stamps[key];
    const atLabel = stamp ? fichaAgo(stamp, now) : null;
    let state: SaleStep["state"];
    if (i < at) state = stamp ? "done" : "skipped";
    else if (i === at) state = status === "lost" ? "lost" : status === "won" ? "done" : "current";
    else state = "todo";
    return { key, label: STAGE_LABEL[key], state, atLabel: state === "todo" || state === "skipped" ? null : atLabel };
  });
}

/** «3 d en Calificado» — how long an OPEN sale has sat in its stage. */
export function timeInStage(stage: OpportunityStage, status: OpportunityStatus, since: string | null, now: Date): string | null {
  if (status !== "open" || !since) return null;
  return `${fichaSpan(since, now)} en ${STAGE_LABEL[stage]}`;
}
