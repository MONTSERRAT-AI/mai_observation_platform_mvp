import {
  getOrCreateConversation,
  insertMessage,
  type ConversationRow,
  type HandoffMessageRow,
} from '../db/repositories/handoff.js';
import { isClientModuleEnabled } from '../db/repositories/clientModules.js';
import { ensureContactForInboundMessage, type ResolveIdentityInput } from '../db/repositories/contactIdentities.js';
import { setContactWhatsappUsername } from '../db/repositories/contacts.js';
import { parseReferral, ingestLiveReferral, ensureInboundOrigin, recordAttributionFailure } from '../attribution/ingest.js';
import { pipelineOnInboundMessage } from '../pipeline/hooks.js';
import { isSentinelIdentifier, isQuarantinedRef } from '../identity/sentinel.js';
import { logger } from '../logger.js';

/**
 * saas-2.3 — THE single registration of a conversation message and its side effects.
 *
 * Today only n8n registers messages (POST /api/handoff/v1/messages, which is now a thin adapter
 * over this function). The native Meta entry starts using it in piece 2.5, so both paths produce
 * the same effects and cannot drift. It knows nothing about HTTP: the caller authenticates,
 * resolves the trusted owner (tenant + client + thread namespace) and maps the typed result.
 *
 * What one call does, in this order (unchanged from the route it was moved out of):
 *   1. get-or-create the conversation by (tenant, namespace, ref) — the creator stamps the owner
 *      columns (saas-2.2, src/conversations/owner.ts);
 *   2. insert the message, deduplicated by (conversation, external_message_id): a duplicate returns
 *      the EXISTING row with `deduped: true`; a new row advances last_message_at and, for a customer
 *      message only, last_user_message_at (the 24-hour window mark);
 *   3. for a CUSTOMER message, when the conversation is still unlinked OR the push declares
 *      identities OR carries an ad referral, and only when CRM is on for the client:
 *        a. resolve/create the contact + identities and link the conversation (also: E-5 auto-link,
 *           duplicate candidates on an identity collision, last_contact_at);
 *        b. ad referral → ad + touch + timeline event + latest touch (invalid referral → counted);
 *        c. WhatsApp username (display attribute, never a match key);
 *        d. contact origin from its FIRST inbound message (self-healing, idempotent);
 *        e. open/reopen the sale (pipeline hook; swallows and counts its own errors).
 *
 * Failure behavior: 1 and 2 are not caught — a failure there throws to the caller (the message did
 * not register). Step 3 never fails the call: the message is already stored.
 *
 * saas-2.5 — INDEPENDENT EFFECTS. Each effect of step 3 succeeds or fails on its own: a failure is
 * recorded with the effect's name (result `failures`, a structured `registration_effect_failed` log
 * line and a per-effect counter) and the effects after it still run. What still has to stay
 * together, and why:
 *   - the message row and the conversation's time marks: one transaction (insertMessage), so the
 *     24-hour window mark can never lag a stored message;
 *   - each effect is atomic in itself, with its own transaction as before: the ad, its touch, the
 *     timeline event and the latest-touch pointer (ingestLiveReferral); the username and its
 *     change event; the origin and its touch pointers; the sale and its stage event. None of them
 *     can be left half-written;
 *   - b–e all need the contact. If resolving it fails on a conversation that is already linked,
 *     they run on the linked contact; on a first message there is no contact, so they are skipped
 *     (recorded as the contact failure, never guessed);
 *   - the sale (e) runs after attribution (b) because it reads the touch b wrote. If b failed, e
 *     still runs and may open the sale without the ad as its origin (the contact's origin still
 *     says meta_ad from the message's own referral); that is the price of not losing the sale.
 *
 * saas-2.5 — TRUE IDEMPOTENCY. A message id already registered in the conversation changes nothing:
 * step 3 does NOT run again (no second contact enrichment, username refresh, origin or sale
 * evaluation, so no repeated timeline or sale event), and the result carries the FIRST registration's
 * message row. Meta retries webhooks and both entries (n8n and the native one) may deliver the same
 * wamid; the unique index (conversation_id, external_message_id) decides the single winner, also
 * under concurrent duplicates — the loser sees `deduped: true` and stops. A message WITHOUT an
 * external id can never be recognised as a repeat and is always new (unchanged).
 *
 * Not here yet (later pieces): queuing an engine turn or a shadow run (3.4 / 6.1), and the native
 * entry's own fields (2.5).
 */

export type RegistrationSender = 'user' | 'bot';
export type IdentityInput = NonNullable<ResolveIdentityInput['identities']>[number];

export interface RegisterInboundMessageInput {
  tenantId: string;
  /** The TRUSTED owning client (resolved by the caller from its credentials, never from the body). */
  clientId: string;
  /** The thread namespace of the conversation (today: conversations.n8n_workflow_id). */
  threadNamespace: string;
  /** Identifies the CONVERSATION (wa_id, or the BSUID when there is no phone). */
  conversationRef: string;
  sender: RegistrationSender;
  text: string | null;
  contentType: string;
  contentDetail: string | null;
  externalMessageId: string | null;
  occurredAt: Date;
  metadata: Record<string, unknown> | null;
  /** Free-text source hint stored as the contact channel + identity label. Default "conversation". */
  identityLabel?: string;
  /** Every identity known for this person (I-1). Absent → only the conversation ref. */
  identities?: IdentityInput[];
  /** The visible WhatsApp username (JP-3). Display only. */
  whatsappUsername?: string;
}

export type RegistrationRefusalCode = 'invalid_conversation_ref' | 'invalid_identity';

/**
 * ID-H §1: refuse a garbage conversation ref (empty / "undefined" / an unrendered expression) or a
 * quarantined one, and any placeholder identity value. Keying a conversation on one collapses every
 * stranger into a single thread. PURE — callers run it before any write (the n8n route runs it at
 * the same point as before, ahead of its other checks); registerInboundMessage re-checks it.
 */
export function checkRegistrationIdentifiers(input: {
  conversationRef: string;
  identities?: ReadonlyArray<{ value: string }>;
}): RegistrationRefusalCode | null {
  if (isSentinelIdentifier(input.conversationRef) || isQuarantinedRef(input.conversationRef)) {
    return 'invalid_conversation_ref';
  }
  for (const it of input.identities ?? []) {
    if (isSentinelIdentifier(it.value)) return 'invalid_identity';
  }
  return null;
}

/** What happened to one CRM-block effect. `skipped` = not attempted (not needed, or there is no
 *  contact to apply it to). */
export type EffectStatus = 'done' | 'skipped' | 'failed';

/** The effects that can fail on their own (`crm_check` = reading whether CRM is on). */
export type RegistrationEffectName = 'crm_check' | 'contact' | 'attribution' | 'username' | 'origin' | 'pipeline';
export interface RegistrationEffectFailure {
  effect: RegistrationEffectName;
  error: string;
}

export type CrmBlockSkipReason =
  | 'not_customer_message' // sender is the bot
  | 'nothing_to_do' // linked conversation, no identities, no referral
  | 'crm_disabled'
  | 'duplicate'; // saas-2.5: the message id was already registered — nothing runs again

export interface RegistrationEffects {
  /** Why the CRM block did not run at all, or null when it ran. */
  crmSkipped: CrmBlockSkipReason | null;
  /** Contact resolution + link. `existing` = the conversation was already linked and no identities
   *  were declared (the linked contact is used as-is). */
  contact: EffectStatus | 'existing';
  contactId: string | null;
  /** Ad attribution: `none` = no referral on the message; `invalid` = referral failed validation
   *  (counted, no touch); `done` = ad + touch written (or already there for a replay). */
  attribution: EffectStatus | 'none' | 'invalid';
  username: EffectStatus;
  origin: EffectStatus;
  /** The pipeline hook never throws (it counts its own failures), so it is `done` once called. */
  pipeline: EffectStatus;
  /** saas-2.5: every effect that failed, in order (each one already logged + counted). */
  failures: RegistrationEffectFailure[];
}

export type RegisterInboundMessageResult =
  | {
      ok: true;
      /** The conversation as read when it was fetched/created — BEFORE the message insert. */
      conversation: ConversationRow;
      message: HandoffMessageRow;
      /** True when external_message_id already existed in this conversation (nothing inserted). */
      deduped: boolean;
      effects: RegistrationEffects;
    }
  | { ok: false; refusal: RegistrationRefusalCode };

let duplicateCount = 0;
/** Repeated message ids seen by this process (per-process, resets on restart; a health signal). */
export function getRegistrationDuplicateCount(): number {
  return duplicateCount;
}

export async function registerInboundMessage(input: RegisterInboundMessageInput): Promise<RegisterInboundMessageResult> {
  const refusal = checkRegistrationIdentifiers(input);
  if (refusal) return { ok: false, refusal };

  const { tenantId, clientId } = input;
  const conv = await getOrCreateConversation(tenantId, input.threadNamespace, input.conversationRef);
  const { message, deduped } = await insertMessage({
    tenantId,
    conversationId: conv.id,
    sender: input.sender,
    text: input.text,
    contentType: input.contentType,
    contentDetail: input.contentDetail,
    externalMessageId: input.externalMessageId,
    status: 'received',
    occurredAt: input.occurredAt,
    metadata: input.metadata,
  });

  const effects: RegistrationEffects = {
    crmSkipped: null, contact: 'skipped', contactId: conv.contact_id, attribution: 'skipped',
    username: 'skipped', origin: 'skipped', pipeline: 'skipped', failures: [],
  };

  // saas-2.5 true idempotency: a repeat changes nothing — the first registration already ran (or is
  // running) every effect for this message id.
  if (deduped) {
    duplicateCount += 1;
    effects.crmSkipped = 'duplicate';
    return { ok: true, conversation: conv, message, deduped, effects };
  }

  // D-2: a real person who writes must exist in the CRM. Only for an inbound USER message, and only
  // when CRM is ON for the client. Runs when the conversation is still unlinked (first message) OR —
  // I-1 — whenever the push DECLARES identities, so a workflow can enrich an already-linked contact
  // with a newly-learned identifier on any later message. A plain later message (linked, no
  // identities, no referral) skips it, so there's no cost on the hot path.
  const hasIdentities = !!input.identities && input.identities.length > 0;
  // AT-1 §3: a referral on this message adds attribution work to the contact resolve below.
  const referral = input.sender === 'user' ? parseReferral(input.metadata) : ({ present: false } as const);
  if (input.sender !== 'user') {
    effects.crmSkipped = 'not_customer_message';
  } else if (!(conv.contact_id === null || hasIdentities || referral.present)) {
    effects.crmSkipped = 'nothing_to_do';
  } else {
    await runCrmEffects(input, conv, message.id, referral, hasIdentities, effects);
  }

  return { ok: true, conversation: conv, message, deduped, effects };
}

const effectFailureCounts: Record<RegistrationEffectName, number> = {
  crm_check: 0, contact: 0, attribution: 0, username: 0, origin: 0, pipeline: 0,
};
/** Failed registration effects seen by this process, per effect (per-process, resets on restart). */
export function getRegistrationEffectFailureCounts(): Readonly<Record<RegistrationEffectName, number>> {
  return { ...effectFailureCounts };
}

/**
 * Step 3, the CRM effects of a NEW customer message. Each effect runs on its own: a failure is
 * recorded and the next effect still runs (see the saas-2.5 note at the top for what stays together).
 */
async function runCrmEffects(
  input: RegisterInboundMessageInput,
  conv: ConversationRow,
  messageId: string,
  referral: ReturnType<typeof parseReferral>,
  hasIdentities: boolean,
  effects: RegistrationEffects,
): Promise<void> {
  const { tenantId, clientId } = input;
  const fail = (effect: RegistrationEffectName, err: unknown): void => {
    effects.failures.push({ effect, error: String(err) });
    if (effect !== 'crm_check') effects[effect] = 'failed';
    effectFailureCounts[effect] += 1;
    // The pre-2.5 health counter (attribution health route) keeps counting every CRM-effect failure.
    recordAttributionFailure({ conversationId: conv.id, clientId, messageId, effect }, err);
    logger.warn({ event: 'registration_effect_failed', effect, err: String(err), conversationId: conv.id, clientId, messageId },
      'registration: one effect failed; the message and the other effects are unaffected');
  };

  let crmOn: boolean;
  try {
    crmOn = await isClientModuleEnabled(tenantId, clientId, 'crm');
  } catch (err) {
    fail('crm_check', err); // unknown whether CRM is on: nothing may be written to it
    return;
  }
  if (!crmOn) {
    effects.crmSkipped = 'crm_disabled';
    return;
  }

  // a. contact + identities + link. A failure keeps the conversation's existing contact, if any.
  let contactId = conv.contact_id;
  effects.contact = 'existing';
  if (conv.contact_id === null || hasIdentities) {
    try {
      const resolved = await ensureContactForInboundMessage(tenantId, clientId, conv.id, input.conversationRef, input.identityLabel ?? 'conversation', input.identities);
      contactId = resolved.contactId;
      effects.contact = 'done';
      effects.contactId = contactId;
    } catch (err) {
      fail('contact', err);
    }
  }
  if (!contactId) return; // b–e need a contact; on a first message whose contact failed there is none

  // b. AT-1 §3: the ad + touch for a referral message (idempotent, its own transaction).
  if (referral.present && referral.ok) {
    try {
      await ingestLiveReferral({ tenantId, clientId, contactId, conversationId: conv.id, messageId, occurredAt: input.occurredAt, referral: referral.value });
      effects.attribution = 'done';
    } catch (err) {
      fail('attribution', err);
    }
  } else if (referral.present && !referral.ok) {
    recordAttributionFailure({ messageId, clientId, reason: referral.reason });
    effects.attribution = 'invalid';
  } else {
    effects.attribution = 'none';
  }

  // c. JP-3: the visible WhatsApp username (never a match key).
  if (input.whatsappUsername !== undefined) {
    try {
      await setContactWhatsappUsername(tenantId, clientId, contactId, input.whatsappUsername);
      effects.username = 'done';
    } catch (err) {
      fail('username', err);
    }
  }

  // d. AT-1: the contact's origin from its FIRST inbound message (self-healing, idempotent).
  try {
    await ensureInboundOrigin({ tenantId, clientId, contactId });
    effects.origin = 'done';
  } catch (err) {
    fail('origin', err);
  }

  // e. PL-1 §2: open/reopen the sale, after b so this message's touch already exists to read. The
  //    hook swallows and counts its own errors; the guard is for anything thrown around it.
  try {
    await pipelineOnInboundMessage({ tenantId, clientId, contactId, conversationId: conv.id, messageId });
    effects.pipeline = 'done';
  } catch (err) {
    fail('pipeline', err);
  }
}
