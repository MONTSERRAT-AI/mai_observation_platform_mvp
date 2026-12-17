import { createHmac, timingSafeEqual } from 'node:crypto';
import { REFERRAL_KEYS } from '../attribution/ingest.js';

export function verifyMetaWebhookSignature(rawBody:string|Uint8Array,header:string|null,appSecret:string):boolean{
  if(!/^sha256=[a-f0-9]{64}$/i.test(header??'')||!appSecret)return false;
  const supplied=Buffer.from(header!.slice(7),'hex');
  const expected=createHmac('sha256',appSecret).update(rawBody).digest();
  return supplied.length===expected.length&&timingSafeEqual(supplied,expected);
}

/**
 * saas-2.5 — the parser of the single native entry (/api/inbox-channels/meta), design saas-1 §2, §3.1
 * and §9.1. It turns a signed `whatsapp_business_account` payload into typed events. It is PURE: no
 * database, no network, nothing is downloaded.
 *
 * Who wrote is derived EXACTLY like the n8n bot's helper (docs/handoff-contract-v1.md B.1a), so a
 * message reaching MAI by either path lands in the same thread:
 *   conversation ref = contact.wa_id || contact.user_id || message.from_user_id || message.from
 *   identities       = the ref as a phone when it is E.164 digits + the BSUID as an `external`
 *                      identity labelled `whatsapp_bsuid` whenever Meta sends one.
 * A sender with only a BSUID (no phone: 38 % of Gallery's messages in the last 30 days) is a normal
 * sender, not an exception.
 *
 * Every message type is kept: text, media (only Meta's media id and safe facts — never the URL,
 * never the file), button and interactive replies, reactions, location, shared contacts and
 * `unsupported`. Edits and deletions become `update` events on the original message. Items that can
 * never be valid (no id, no sender, a timestamp in the future) become `rejected` so the entry can
 * count them; a retry would not fix them.
 */

export interface MetaSender {
  /** The conversation key (n8n's rule). Phone digits or a BSUID. */
  conversationRef: string;
  /** Every identity Meta sent for this person, in the n8n helper's shape. */
  identities: Array<{ kind: 'phone' | 'external'; value: string; label?: string }>;
  /** contacts[].profile.name, display only. */
  name: string | null;
  /** contacts[].profile.username (JP-3), display only, never a match key. */
  username: string | null;
}
interface Base { phoneNumberId: string; wabaId: string }

export interface MetaInboundMessage extends Base {
  kind: 'message';
  externalId: string;
  sender: MetaSender;
  /** Meta's message type (text, image, audio, button, reaction, …), ≤ 30 chars. */
  type: string;
  /** The text the Inbox shows: the body, the caption, the button label, or a short Spanish label. */
  text: string;
  occurredAt: Date;
  /** The ad referral flattened into the n8n route's metadata keys (referral_source_id, …), or null. */
  referral: Record<string, string> | null;
  /** Safe, bounded facts of the type (media id + mime, location, reaction target, button payload, …). */
  details: Record<string, unknown>;
  /** The message this one replies to (context.id), if any. */
  contextMessageId: string | null;
}

export interface MetaMessageUpdate extends Base {
  kind: 'update';
  /** The id of the edit/revoke event itself. */
  externalId: string;
  sender: MetaSender;
  action: 'edit' | 'revoke';
  originalMessageId: string;
  /** The new text of an edit (null for a deletion or a non-text edit). */
  text: string | null;
  /** The new type of an edit (null for a deletion). */
  type: string | null;
  occurredAt: Date;
}

export interface MetaDeliveryStatus extends Base {
  kind: 'status';
  externalId: string;
  status: 'sent' | 'delivered' | 'read' | 'failed';
  occurredAt: Date;
  callbackMessageId: string | null;
  /** errors[0].code of a failed delivery (a number from Meta), never its free text. */
  errorCode: number | null;
  pricing?: { category: 'service' | 'utility' | 'marketing' | 'authentication' | null; billable: boolean | null; pricingModel: string | null; recipientMarket: null };
}

/**
 * saas-B — Meta's `system` message saying a customer's business-scoped id changed
 * (`user_changed_user_id`, or `user_changed_number`, which regenerates the BSUID too). Every id is
 * inside `messages[].system`; usually there is no `from` and no `contacts[]` (business-scoped user
 * ids, «System messages webhooks»). It carries no conversation of its own: the native entry attaches
 * the new BSUID (and the new phone, when Meta shares it) to the contact that holds the previous one,
 * so the person stays ONE contact. The thread rule is n8n's and does not change: the customer's next
 * message keys its own thread by its own address.
 */
export interface MetaIdentityChange extends Base {
  kind: 'identity_change';
  externalId: string;
  change: 'user_changed_user_id' | 'user_changed_number';
  previousUserId: string;
  userId: string;
  /** system.wa_id as phone digits, when Meta could share it. */
  phone: string | null;
  occurredAt: Date;
}

export type MetaRejectReason = 'invalid_id' | 'no_sender' | 'bad_timestamp' | 'invalid_update' | 'invalid_status' | 'invalid_identity_change';
export interface MetaRejectedItem extends Base {
  kind: 'rejected';
  item: 'message' | 'status';
  reason: MetaRejectReason;
}

export type MetaWebhookEvent = MetaInboundMessage | MetaMessageUpdate | MetaDeliveryStatus | MetaIdentityChange | MetaRejectedItem;

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown, max: number): string | null => (typeof v === 'string' && v.trim() !== '' ? v.slice(0, max) : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : null);

const PHONE = /^\+?[1-9][0-9]{6,14}$/; // the n8n helper's «is a phone» test
const BSUID = /^[A-Za-z]{2}(\.[A-Za-z0-9]+)+$/; // the n8n helper's BSUID test (≡ src/scheduling/phone.ts isBsuid)
const isIdentifier = (v: string): boolean => (PHONE.test(v) || BSUID.test(v)) && v.length <= 128;
const MAX_TEXT = 16_000;
/** Bounds the work one signed payload can cause (Meta batches far fewer). */
export const MAX_ITEMS_PER_PAYLOAD = 1000;

/** Meta 131060 (coexistence): the message can only be read in the WhatsApp Business app. */
export const COEXISTENCE_ON_PHONE_ONLY = 131060;
export const ON_PHONE_ONLY_TEXT = '[Este mensaje solo se ve en WhatsApp Business del celular]';

/** The Inbox label of a message without text of its own. */
export const TYPE_LABELS: Record<string, string> = {
  image: '[Imagen]', audio: '[Audio]', video: '[Video]', document: '[Documento]', sticker: '[Sticker]',
  location: '[Ubicación]', contacts: '[Contacto]', interactive: '[Respuesta interactiva]', button: '[Respuesta]',
  reaction: '[Reacción]', unsupported: '[Mensaje no compatible]', order: '[Pedido]',
};

/** n8n's identity helper, for one message and its matching contact. */
export function deriveMetaSender(message: Record<string, unknown>, contacts: unknown[]): MetaSender | null {
  const m = message;
  const all = contacts.map(obj);
  const c =
    all.find((ct) => (typeof m.from === 'string' && ct.wa_id === m.from) || (typeof m.from_user_id === 'string' && ct.user_id === m.from_user_id)) ??
    (all.length === 1 ? all[0] : {});
  const pick = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
  const ref = pick(c.wa_id) ?? pick(c.user_id) ?? pick(m.from_user_id) ?? pick(m.from);
  if (!ref || !isIdentifier(ref)) return null;
  const bsuid = [c.user_id, m.from_user_id].find((v): v is string => typeof v === 'string' && BSUID.test(v) && v.length <= 128) ?? null;
  const identities: MetaSender['identities'] = [
    ...(PHONE.test(ref) ? [{ kind: 'phone' as const, value: ref }] : []),
    ...(bsuid ? [{ kind: 'external' as const, value: bsuid, label: 'whatsapp_bsuid' }] : []),
  ];
  const profile = obj(c.profile);
  return { conversationRef: ref, identities, name: str(profile.name, 160), username: str(profile.username, 100) };
}

/** Meta's referral object → the flat keys the n8n route stores (parseReferral reads them). */
export function flattenReferral(referral: unknown): Record<string, string> | null {
  const r = obj(referral);
  const out: Record<string, string> = {};
  for (const key of REFERRAL_KEYS) {
    const v = str(r[key.slice('referral_'.length)], 2048);
    if (v !== null) out[key] = v;
  }
  return Object.keys(out).length ? out : null;
}

/** Safe facts of a non-text message, bounded. No media URL, no raw provider body. */
function typeDetails(type: string, raw: unknown): { details: Record<string, unknown>; text: string | null } {
  const body = obj(raw);
  switch (type) {
    case 'text':
      return { details: {}, text: str(body.body, MAX_TEXT) };
    case 'image': case 'audio': case 'video': case 'document': case 'sticker': {
      const media: Record<string, unknown> = {
        media_id: str(body.id, 200), mime_type: str(body.mime_type, 100), sha256: str(body.sha256, 100),
      };
      if (type === 'audio' && typeof body.voice === 'boolean') media.voice = body.voice;
      if (type === 'sticker' && typeof body.animated === 'boolean') media.animated = body.animated;
      if (type === 'document') media.filename = str(body.filename, 255);
      const size = num(body.file_size);
      if (size !== null) media.file_size = size;
      return { details: { media }, text: str(body.caption, MAX_TEXT) };
    }
    case 'location': {
      const location = {
        latitude: num(body.latitude), longitude: num(body.longitude),
        name: str(body.name, 300), address: str(body.address, 500), url: str(body.url, 500),
      };
      return { details: { location }, text: location.name ?? location.address };
    }
    case 'reaction': {
      const emoji = str(body.emoji, 16);
      return { details: { reaction: { message_id: str(body.message_id, 240), emoji } }, text: emoji ?? '[Reacción eliminada]' };
    }
    case 'button': {
      const label = str(body.text, 1000);
      return { details: { button: { payload: str(body.payload, 1000), text: label } }, text: label };
    }
    case 'interactive': {
      const kind = str(body.type, 40);
      const reply = obj(kind ? body[kind] : null);
      const interactive = kind === 'nfm_reply'
        ? { type: kind, name: str(reply.name, 200) }
        : { type: kind, id: str(reply.id, 256), title: str(reply.title, 200), description: str(reply.description, 500) };
      return { details: { interactive }, text: ('title' in interactive ? interactive.title : null) ?? null };
    }
    case 'contacts': { // an ARRAY in Meta's payload
      const shared = list(raw).slice(0, 5).map((one) => {
        const ct = obj(one);
        return {
          name: str(obj(ct.name).formatted_name, 200),
          phones: list(ct.phones).slice(0, 3).map((p) => str(obj(p).phone, 40)).filter((p): p is string => p !== null),
        };
      });
      return { details: { contacts: { count: list(raw).length, shared } }, text: shared[0]?.name ?? null };
    }
    default:
      return { details: {}, text: null };
  }
}

/** The safe `errors` of an unsupported message: code + title only. */
function safeErrors(v: unknown): Array<{ code: number | null; title: string | null }> {
  return list(v).slice(0, 3).map((e) => ({ code: num(obj(e).code), title: str(obj(e).title, 200) }));
}

export function parseMetaWebhookEvents(payload: unknown, now = new Date()): MetaWebhookEvent[] {
  const root = obj(payload);
  if (root.object !== 'whatsapp_business_account') return [];
  const events: MetaWebhookEvent[] = [];
  const atOf = (ts: unknown): Date | null => {
    const at = new Date(Number(ts) * 1000);
    return Number.isFinite(at.getTime()) && at.getTime() > 0 && at.getTime() <= now.getTime() + 60_000 ? at : null;
  };
  for (const e of list(root.entry)) {
    const entry = obj(e);
    if (typeof entry.id !== 'string' || !/^\d{1,80}$/.test(entry.id)) continue;
    for (const ch of list(entry.changes)) {
      const change = obj(ch);
      if (change.field !== 'messages') continue;
      const value = obj(change.value), metadata = obj(value.metadata);
      if (value.messaging_product !== 'whatsapp' || typeof metadata.phone_number_id !== 'string' || !/^\d{1,80}$/.test(metadata.phone_number_id)) continue;
      const base: Base = { phoneNumberId: metadata.phone_number_id, wabaId: entry.id };
      const contacts = list(value.contacts);

      for (const item of list(value.messages)) {
        if (events.length >= MAX_ITEMS_PER_PAYLOAD) return events;
        const m = obj(item);
        const reject = (reason: MetaRejectReason) => events.push({ ...base, kind: 'rejected', item: 'message', reason });
        if (typeof m.id !== 'string' || !m.id || m.id.length > 240 || typeof m.type !== 'string' || !m.type || m.type.length > 30) { reject('invalid_id'); continue; }
        const at = atOf(m.timestamp);
        if (!at) { reject('bad_timestamp'); continue; }
        if (m.type === 'system') {
          const sys = obj(m.system);
          if (sys.type === 'user_changed_user_id' || sys.type === 'user_changed_number') {
            const bsuid = (v: unknown) => (typeof v === 'string' && BSUID.test(v) && v.length <= 128 ? v : null);
            const previousUserId = bsuid(sys.previous_user_id), userId = bsuid(sys.user_id);
            if (!previousUserId || !userId || previousUserId === userId) { reject('invalid_identity_change'); continue; }
            const phone = typeof sys.wa_id === 'string' && PHONE.test(sys.wa_id) ? sys.wa_id.replace(/^\+/, '') : null;
            events.push({ ...base, kind: 'identity_change', externalId: m.id, change: sys.type, previousUserId, userId, phone, occurredAt: at });
            continue;
          }
        }
        const sender = deriveMetaSender(m, contacts);
        if (!sender) { reject('no_sender'); continue; }

        if (m.type === 'edit' || m.type === 'revoke') {
          const update = obj(m[m.type]);
          const original = str(update.original_message_id, 240);
          if (!original) { reject('invalid_update'); continue; }
          const replacement = obj(update.message);
          const newType = m.type === 'edit' ? str(replacement.type, 30) : null;
          const newBody = obj(newType ? replacement[newType] : null);
          const newText = m.type === 'edit' ? str(newBody.body, MAX_TEXT) ?? str(newBody.caption, MAX_TEXT) : null;
          events.push({ ...base, kind: 'update', externalId: m.id, sender, action: m.type, originalMessageId: original, text: newText, type: newType, occurredAt: at });
          continue;
        }

        const type = m.type;
        // saas-ES coexistence: Meta's 131060 is an EXPECTED unsupported message on a WhatsApp Business
        // app number (a first message from a new contact, or one from a companion device Meta cannot
        // relay). The message itself is only on the business's phone, so the Inbox says where to read it.
        const unsupportedErrors = type === 'unsupported' ? safeErrors(m.errors) : [];
        const onPhoneOnly = unsupportedErrors.some((e) => e.code === COEXISTENCE_ON_PHONE_ONLY);
        const typed = type === 'unsupported'
          ? { details: { unsupported: { type: str(obj(m.unsupported).type, 40), errors: unsupportedErrors } } as Record<string, unknown>, text: onPhoneOnly ? ON_PHONE_ONLY_TEXT : null }
          : typeDetails(type, m[type]);
        const context = obj(m.context);
        if (context.forwarded === true || context.frequently_forwarded === true) {
          typed.details.forwarded = context.frequently_forwarded === true ? 'frequently' : true;
        }
        events.push({
          ...base, kind: 'message', externalId: m.id, sender, type, occurredAt: at,
          text: typed.text ?? TYPE_LABELS[type] ?? '[Mensaje no textual]',
          referral: flattenReferral(m.referral), details: typed.details, contextMessageId: str(context.id, 240),
        });
      }

      for (const item of list(value.statuses)) {
        if (events.length >= MAX_ITEMS_PER_PAYLOAD) return events;
        const s = obj(item), at = atOf(s.timestamp);
        if (typeof s.id !== 'string' || !s.id || s.id.length > 240 || !['sent', 'delivered', 'read', 'failed'].includes(s.status as string) || !at) {
          events.push({ ...base, kind: 'rejected', item: 'status', reason: 'invalid_status' });
          continue;
        }
        const callback = typeof s.biz_opaque_callback_data === 'string' && /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i.test(s.biz_opaque_callback_data) ? s.biz_opaque_callback_data : null;
        const p = obj(s.pricing), category = ['service', 'utility', 'marketing', 'authentication'].includes(String(p.category)) ? (p.category as 'service' | 'utility' | 'marketing' | 'authentication') : null;
        const pricing = s.pricing ? { category, billable: typeof p.billable === 'boolean' ? p.billable : null, pricingModel: typeof p.pricing_model === 'string' ? p.pricing_model.slice(0, 40) : null, recipientMarket: null } : undefined;
        events.push({
          ...base, kind: 'status', externalId: s.id, status: s.status as MetaDeliveryStatus['status'], occurredAt: at,
          callbackMessageId: callback, errorCode: num(obj(list(s.errors)[0]).code), ...(pricing ? { pricing } : {}),
        });
      }
    }
  }
  return events;
}
