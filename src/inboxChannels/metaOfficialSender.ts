import type { MetaSender } from './webhook.js';

/**
 * saas-ES — messages from Meta's OWN official WhatsApp account are not customers.
 *
 * Found in staging (2026-12-16, «MAI Piloto»): right after a number is registered, Meta's official
 * account «WhatsApp Business» writes to it («Continue setting up your account»). MAI registered it as
 * a customer — contact, conversation, a «Lead» in the pipeline — and, because it was the first live
 * message, it moved the connection to «Conectada» before the test send.
 *
 * A message from one of these numbers is never registered: no contact, no conversation, no message,
 * no pipeline, no metric, and it never counts as proof that the entry works. The connection keeps it
 * as a notice in its history (source 'meta_notice'), so MAI staff can read what Meta asked for.
 *
 * Matched by the sender's phone number (wa_id), never by the profile name — anyone can call
 * themselves «WhatsApp Business». The BSUID is business-scoped (different per business), so it cannot
 * identify Meta across businesses. Add a number here only from evidence (a real payload).
 */
export const META_OFFICIAL_SENDERS: readonly string[] = [
  '16465894168', // «WhatsApp Business» (+1 646 589 4168), observed 2026-12-16
];

export function isMetaOfficialSender(sender: Pick<MetaSender, 'conversationRef' | 'identities'>): boolean {
  const phones = [sender.conversationRef, ...sender.identities.filter((i) => i.kind === 'phone').map((i) => i.value)]
    .map((v) => v.replace(/^\+/, ''));
  return phones.some((p) => META_OFFICIAL_SENDERS.includes(p));
}
