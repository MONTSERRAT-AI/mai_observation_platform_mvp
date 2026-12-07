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
 * Failure behavior (kept exactly): 1 and 2 are not caught — a failure there throws to the caller
 * (the message did not register). Step 3 is ONE fail-safe block: the message is already stored, so
 * any failure in a–d is logged + counted and the rest of a–e is skipped; the call still succeeds.
 * Each write keeps its own transaction (no new transaction boundaries).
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

/** What happened to one CRM-block effect. `skipped` = not attempted (not needed, or an earlier
 *  step of the fail-safe block failed). */
export type EffectStatus = 'done' | 'skipped' | 'failed';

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
  /** The error that tripped the fail-safe block, if any (already logged + counted). */
  error: string | null;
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
    username: 'skipped', origin: 'skipped', pipeline: 'skipped', error: null,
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
    // The fail-safe block: the message is already stored — neither contact resolution NOR
    // attribution may fail the registration. `step` names the effect running when a throw lands.
    let step: 'crm_check' | 'contact' | 'attribution' | 'username' | 'origin' | 'pipeline' = 'crm_check';
    try {
      if (await isClientModuleEnabled(tenantId, clientId, 'crm')) {
        let contactId = conv.contact_id;
        effects.contact = 'existing';
        if (conv.contact_id === null || hasIdentities) {
          step = 'contact';
          const resolved = await ensureContactForInboundMessage(tenantId, clientId, conv.id, input.conversationRef, input.identityLabel ?? 'conversation', input.identities);
          contactId = resolved.contactId;
          effects.contact = 'done';
          effects.contactId = contactId;
        }
        if (contactId) {
          // AT-1 §3: register the ad + write the touch for a referral message (idempotent). Each
          // attribution step runs on its OWN transaction, so a failure never touches the message.
          step = 'attribution';
          if (referral.present && referral.ok) {
            await ingestLiveReferral({ tenantId, clientId, contactId, conversationId: conv.id, messageId: message.id, occurredAt: input.occurredAt, referral: referral.value });
            effects.attribution = 'done';
          } else if (referral.present && !referral.ok) {
            recordAttributionFailure({ messageId: message.id, clientId, reason: referral.reason });
            effects.attribution = 'invalid';
          } else {
            effects.attribution = 'none';
          }
          // JP-3: record/refresh the visible WhatsApp username on the resolved contact (never a match
          // key — the contact is already resolved by phone/BSUID above).
          if (input.whatsappUsername !== undefined) {
            step = 'username';
            await setContactWhatsappUsername(tenantId, clientId, contactId, input.whatsappUsername);
            effects.username = 'done';
          }
          // AT-1: set the contact's origin from its FIRST inbound message — regardless of which path
          // created the row. Self-healing + idempotent: a settled origin is left untouched.
          step = 'origin';
          await ensureInboundOrigin({ tenantId, clientId, contactId });
          effects.origin = 'done';
          // PL-1 §2: open/reopen the contact's sale. Runs AFTER attribution so an ad touch on this
          // message already exists to read. Self-contained fail-safe (never throws).
          step = 'pipeline';
          await pipelineOnInboundMessage({ tenantId, clientId, contactId, conversationId: conv.id, messageId: message.id });
          effects.pipeline = 'done';
        }
      } else {
        effects.crmSkipped = 'crm_disabled';
      }
    } catch (err) {
      if (step !== 'crm_check') effects[step] = 'failed';
      effects.error = String(err);
      recordAttributionFailure({ conversationId: conv.id, clientId, messageId: message.id }, err);
      logger.warn({ err: String(err), conversationId: conv.id, clientId }, 'D-2/I-1/AT-1: contact resolve/enrich/attribution failed; message push unaffected');
    }
  }

  return { ok: true, conversation: conv, message, deduped, effects };
}
