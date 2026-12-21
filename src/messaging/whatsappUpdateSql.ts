/**
 * saas-ES: ONE rule, in SQL, for a message changed on WhatsApp (src/messaging/register.ts keeps the
 * original text and records the change in metadata.whatsapp_update; the legacy coexistence
 * `message_update` rows set `meta_revoked` / content 'revoked'). Used by the Inbox list
 * (src/db/repositories/handoff.ts visibleMessageText) and by the assistant's context
 * (src/db/repositories/handoffContext.ts). The thread view applies the same rule in TypeScript
 * (web/lib/inboxView.ts whatsappChange). `a` is the handoff_messages alias.
 */

/** True once the message was deleted on WhatsApp (by the customer or from the Business app). Always
 *  true/false, never NULL (a missing mark is false), so `NOT …` is safe in a WHERE. */
export const deletedOnWhatsappSql = (a: string): string =>
  `(${a}.metadata->'whatsapp_update'->>'revoked_at' IS NOT NULL OR COALESCE(${a}.metadata->>'meta_revoked', '') = 'true' OR COALESCE(${a}.content_type, '') = 'revoked')`;

/** The latest text: the last edit's text when it has one, else the stored text. */
export const latestTextSql = (a: string): string =>
  `COALESCE(${a}.metadata->'whatsapp_update'->'edits'->-1->>'text', ${a}.text)`;
