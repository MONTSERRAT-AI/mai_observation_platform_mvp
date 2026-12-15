import { isBsuid } from '../scheduling/phone.js';

/**
 * saas-B — WHO a Cloud API message is addressed to. The one rule every WhatsApp send of MAI uses
 * (the engine's reply, the Inbox's text and template sends, the reminder builder):
 *
 *   - phone digits (E.164 without «+») → `to`;
 *   - a business-scoped user id (BSUID, «CO.123…»: a customer who writes with a username and no
 *     visible phone) → `recipient`, with `to` OMITTED.
 *
 * Meta (business-scoped user ids, «Sending messages»): «set the `recipient` property to the user's
 * BSUID or parent BSUID, and omit `to`»; if both are present `to` wins and `recipient` is ignored.
 * The BSUID is sent exactly as received (Meta refuses an altered one). It works for every message
 * type except authentication templates (error 131062). Read receipts and «typing» address the
 * message id, never a recipient.
 *
 * Gallery's n8n bot applies the same rule today («Send message GALLERY»: a numeric wa_id → `to`,
 * else `recipient: user_id`). A WhatsApp USERNAME is never an address.
 */
export type MetaRecipient = { field: 'to' | 'recipient'; value: string };

const PHONE = /^\+?[1-9]\d{6,14}$/;

/** The address of a thread's recipient (phone digits or a BSUID), or null when it is neither. */
export function metaRecipient(address: string | null | undefined): MetaRecipient | null {
  const v = (address ?? '').trim();
  if (PHONE.test(v)) return { field: 'to', value: v.replace(/^\+/, '') };
  if (isBsuid(v)) return { field: 'recipient', value: v };
  return null;
}

/** The body fields that address the message: `{ to }` or `{ recipient }` — never both. */
export function recipientFields(r: MetaRecipient): { to: string } | { recipient: string } {
  return r.field === 'to' ? { to: r.value } : { recipient: r.value };
}

/** Meta's error code for «BSUID recipients are not supported for this message». */
export const META_BSUID_UNSUPPORTED = 131062;
