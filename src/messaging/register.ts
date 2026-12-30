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
import { withTransaction } from '../db/client.js';
import type { PoolClient } from 'pg';
import { associateChannelConversation } from '../db/repositories/inboxChannels.js';
import { stampConversationOwner } from '../conversations/owner.js';
import { afterInboundRegistered, assistantRoutingFor, registrationMetadata, type AssistantRouting, type EngineHookResult } from '../assistant/bridge.js';
import type { NativeReminderTap } from '../assistant/reminderTaps.js';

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
 * saas-2.6 — WHO ANSWERS. After the message is registered (new or repeated), the result carries the
 * routing of the conversation's owner (src/assistant/bridge.ts: the client's switch, read once and
 * never throwing) and the engine hook runs. The n8n route uses the routing to tell n8n «not bot»
 * while the client is on 'mai'; the hook queues the engine's turn (saas-3.4a, src/engine/queue.ts).
 * Nothing registered depends on the switch.
 *
 * Not here yet (later pieces): queuing a shadow run (6.1).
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
  /** saas-2.5: the WhatsApp profile name; seeds the name of a contact created by this message. */
  profileName?: string | null;
  /**
   * saas-2.5: a NATIVE thread (namespace `inbox-channel:<account>`) is linked to its channel account
   * so the owner resolver can answer for it.
   * saas-B: the native entry also passes it for a connection whose thread_namespace is its client's
   * n8n workflow id (Gallery after C2): the link is how the senders find the thread's connection and
   * recipient. It never grants ownership there (the resolver's native branch requires the
   * `inbox-channel:` namespace; the workflow decides), and a link that cannot be made is logged, not
   * fatal — the message is registered all the same.
   */
  channelLink?: { accountId: string; recipientAddress: string };
  /** Trusted signed ingress only. Runs in the message transaction, including for a retry. */
  onStored?: (tx: PoolClient) => Promise<void>;
  /** saas-B: a native reminder button tap (src/assistant/reminderTaps.ts parseNativeReminderTap). */
  reminderTap?: NativeReminderTap | null;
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
      /** saas-2.6: who answers this conversation, and what the engine hook decided. */
      assistant: { routing: AssistantRouting; engine: EngineHookResult };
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
  let conv = await getOrCreateConversation(tenantId, input.threadNamespace, input.conversationRef);
  if (input.channelLink) conv = await linkChannelConversation(input, conv, input.channelLink);
  const metadata = await registrationMetadata(input);
  const waiting = metadata?.mai_waiting_for_entry === true;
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
    metadata,
    ...(input.onStored ? { onStored: input.onStored } : {}),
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
    return { ok: true, conversation: conv, message, deduped, effects, assistant: await whoAnswers(input, conv, message.id, deduped, waiting) };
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

  return { ok: true, conversation: conv, message, deduped, effects, assistant: await whoAnswers(input, conv, message.id, deduped, waiting) };
}

/** saas-2.6 — the owner's switch (never throws) and the engine hook (saas-3.4a: queues the engine's turn when the client is on mai). */
async function whoAnswers(input: RegisterInboundMessageInput, conv: ConversationRow, messageId: string, deduped: boolean, waiting: boolean) {
  const routing = await assistantRoutingFor(input.tenantId, input.threadNamespace, input.conversationRef, {
    waiting,
    duplicateUser: deduped && input.sender === 'user',
  });
  const engine = await afterInboundRegistered({
    tenantId: input.tenantId, conversationId: conv.id, messageId, sender: input.sender, contentType: input.contentType, deduped, routing, waiting,
    ...(input.reminderTap ? { reminderTap: input.reminderTap } : {}),
  });
  return { routing, engine };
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
      // The profile name is passed only when the native entry has one, so the n8n call is unchanged.
      const resolved = await ensureContactForInboundMessage(tenantId, clientId, conv.id, input.conversationRef, input.identityLabel ?? 'conversation', input.identities,
        ...(input.profileName ? [input.profileName] : []));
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

/**
 * saas-2.5: link a native thread to its channel account (idempotent) and, once linked, stamp the
 * owner columns — the resolver answers «native» only after the link exists. A conversation already
 * linked to ANOTHER account or recipient is refused: registering there would mix two numbers.
 */
async function linkChannelConversation(
  input: RegisterInboundMessageInput,
  conv: ConversationRow,
  link: { accountId: string; recipientAddress: string },
): Promise<ConversationRow> {
  return withTransaction(async (db) => {
    const linked = await associateChannelConversation(db, {
      tenantId: input.tenantId, clientId: input.clientId, accountId: link.accountId, conversationId: conv.id, recipientAddress: link.recipientAddress,
    });
    if (!linked && input.threadNamespace !== `inbox-channel:${link.accountId}`) {
      // saas-B: a workflow-namespace thread already linked elsewhere (or a recipient clash). Ownership
      // does not depend on the link, so the message goes in; the sender will refuse this thread
      // (channel_unavailable), which escalates and alerts.
      logger.warn({ event: 'channel_link_conflict', tenantId: input.tenantId, conversationId: conv.id, accountId: link.accountId },
        'workflow-namespace thread could not be linked to the connection');
      return conv;
    }
    if (!linked) throw new Error('registration: the conversation is linked to another channel account or recipient');
    if (conv.client_id !== null) return conv;
    const stamped = await stampConversationOwner(input.tenantId, conv.id, db);
    return stamped ? { ...conv, client_id: stamped.client_id, channel_account_id: stamped.channel_account_id } : conv;
  });
}

// ── Edits and deletions (saas-2.5, design §9.1: «se registra como evento del mensaje original») ──

export interface RegisterMessageUpdateInput {
  tenantId: string;
  threadNamespace: string;
  conversationRef: string;
  /** The wamid of the message the customer edited or deleted. */
  originalMessageId: string;
  /** The wamid of the edit/revoke event (dedup key). */
  updateId: string;
  action: 'edit' | 'revoke';
  /** New text / type of an edit; null for a deletion. */
  text: string | null;
  contentType: string | null;
  occurredAt: Date;
  /** Whose message is edited. 'user' (default): the customer's. 'human_agent' (saas-ES coexistence):
   *  a team message sent from the WhatsApp Business app on the business's phone (an echo edit/revoke). */
  originalSender?: 'user' | 'human_agent';
}

export type RegisterMessageUpdateResult =
  | { status: 'applied' | 'duplicate'; messageId: string }
  | { status: 'original_not_found' };

const MAX_EDITS_KEPT = 10;
const MAX_UPDATE_IDS_KEPT = 20;

/**
 * Record an edit or a deletion ON the original customer message, never as a new message: it is not
 * a new turn, opens no window and runs no CRM effect. The original text is kept; the edit history
 * (last 10) and the deletion mark go to metadata.whatsapp_update so the Inbox can show them later.
 * Idempotent by the update's own id. When the original is not registered (n8n never stored that
 * type, or it has not arrived yet) nothing is written and the caller counts it — a placeholder row
 * would block the real message when it arrives.
 */
export async function registerMessageUpdate(input: RegisterMessageUpdateInput): Promise<RegisterMessageUpdateResult> {
  return withTransaction((db) => registerMessageUpdateIn(db, input));
}

/** registerMessageUpdate on the caller's open transaction (saas-ES coexistence echoes). */
export async function registerMessageUpdateIn(db: PoolClient, input: RegisterMessageUpdateInput): Promise<RegisterMessageUpdateResult> {
  {
    const found = await db.query<{ id: string; metadata: Record<string, unknown> | null }>(
      `SELECT m.id, m.metadata
         FROM handoff_messages m
         JOIN conversations c ON c.id = m.conversation_id AND c.tenant_id = m.tenant_id
        WHERE c.tenant_id = $1 AND c.n8n_workflow_id = $2 AND c.conversation_ref = $3
          AND m.external_message_id = $4 AND m.sender = $5
        FOR UPDATE OF m`,
      [input.tenantId, input.threadNamespace, input.conversationRef, input.originalMessageId, input.originalSender ?? 'user'],
    );
    const row = found.rows[0];
    if (!row) return { status: 'original_not_found' };
    const prev = (row.metadata?.whatsapp_update ?? {}) as { revoked_at?: string | null; edits?: Array<Record<string, unknown>>; update_ids?: string[] };
    const ids = Array.isArray(prev.update_ids) ? prev.update_ids : [];
    if (ids.includes(input.updateId)) return { status: 'duplicate', messageId: row.id };
    const at = input.occurredAt.toISOString();
    const edits = Array.isArray(prev.edits) ? prev.edits : [];
    const next = {
      revoked_at: input.action === 'revoke' ? (prev.revoked_at ?? at) : (prev.revoked_at ?? null),
      edits: input.action === 'edit'
        ? [...edits, { at, text: input.text, type: input.contentType }]
            .sort((a, b) => String(a.at).localeCompare(String(b.at))).slice(-MAX_EDITS_KEPT)
        : edits,
      update_ids: [...ids, input.updateId].slice(-MAX_UPDATE_IDS_KEPT),
    };
    await db.query(
      `UPDATE handoff_messages SET metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('whatsapp_update', $3::jsonb)
        WHERE id = $1 AND tenant_id = $2`,
      [row.id, input.tenantId, JSON.stringify(next)],
    );
    return { status: 'applied', messageId: row.id };
  }
}
