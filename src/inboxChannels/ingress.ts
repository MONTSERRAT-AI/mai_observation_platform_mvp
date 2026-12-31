import { randomUUID } from 'node:crypto';
import { query, withTransaction } from '../db/client.js';
import type { ChannelAccountRow } from '../db/repositories/inboxChannels.js';
import { resolveNamespaceOwner } from '../conversations/owner.js';
import { registerInboundMessage, registerMessageUpdate } from '../messaging/register.js';
import { holdUpdate, noticeHeldUpdates } from './pendingUpdates.js';
import { markNativeConversationPending } from '../db/repositories/nativeAssistant.js';
import { attachChangedWhatsappIdentity } from '../db/repositories/contactIdentities.js';
import { recordNativeAssistantDeliveryUsage } from '../db/repositories/nativeAssistantUsage.js';
import { identityForJob, type NativeAssistantJobRow } from '../nativeAssistant/types.js';
import { recordNativeEntry, recordUnknownAccount } from './entryLog.js';
import { parseNativeReminderTap } from '../assistant/reminderTaps.js';
import { recordTestSendDelivery } from '../connections/testDelivery.js';
import { logger } from '../logger.js';
import { promoteToConnected } from '../connections/connectedRule.js';
import { insertConnectionLog } from '../db/repositories/whatsappConnections.js';
import { isMetaOfficialSender } from './metaOfficialSender.js';
import {
  parseMetaWebhookEvents,
  type MetaDeliveryStatus,
  type MetaIdentityChange,
  type MetaInboundMessage,
  type MetaMessageUpdate,
  type MetaWebhookEvent,
} from './webhook.js';

/**
 * saas-2.5 — the single native entry (design saas-1 §2). Every live WhatsApp message that reaches
 * MAI directly from Meta goes through here and is registered by THE registration function
 * (src/messaging/register.ts), exactly like the n8n route: same conversation key, same identities,
 * same CRM effects, same idempotency.
 *
 *   - The connection (inbox_channel_accounts) is found by Meta's phone number id + WABA id from the
 *     SIGNED payload — never from anything the sender controls.
 *   - Its thread namespace is `thread_namespace` when set (Gallery's will be its n8n workflow id, so
 *     its threads continue and a wamid that also arrived through n8n dedups in the SAME thread), else
 *     `inbox-channel:<id>`. A configured namespace must be owned by the connection's own client per
 *     the owner resolver; otherwise nothing is registered and the payload is answered 503 (a config
 *     error MAI must fix — Meta keeps retrying, so nothing is lost meanwhile).
 *   - Nothing here starts a bot reply. The native-assistant prototype's job enqueue was retired from
 *     this path (design §2: its n8n leg is retired; the engine queues turns from 3.4 on).
 *   - Files are never downloaded (piece 4B); only Meta's media id and safe facts are kept.
 *   - Delivery and read receipts update the messages MAI sent in this connection's threads.
 *
 * Outcomes: `processed`, `duplicate` (already registered — nothing changed), `ignored` (unknown or
 * unready account, disabled Inbox, an item that can never be valid: answered 200, recorded through
 * entryLog), `retry` (answered 503 so Meta delivers again).
 */
export type IngestOutcome = 'processed' | 'duplicate' | 'ignored' | 'retry';

interface AccountRow extends ChannelAccountRow {
  thread_namespace: string | null;
  connection_type?: string | null; origin?: string | null; webhook_route?: string | null;
}

async function findAccount(phoneNumberId: string, wabaId: string): Promise<AccountRow | null> {
  const r = await query<AccountRow>(
    `SELECT * FROM inbox_channel_accounts
      WHERE kind = 'whatsapp' AND transport = 'meta' AND external_account_id = $1 AND waba_id = $2`,
    [phoneNumberId, wabaId],
  );
  return r.rows[0] ?? null;
}

/** Messages need a connection that was set up (token + a verified check run) and is not cut off. */
const canReceiveMessages = (a: AccountRow): boolean =>
  (a.state === 'connected' || a.state === 'verification_pending') && !!a.access_token_encrypted && !!a.last_verified_at;
/** A coexistence number is live (on the phone) BEFORE its signup saves the connection; once Meta
 *  routes it to MAI, what arrives in those seconds is answered «retry» so nothing is dropped. */
const signupStillSaving = (a: AccountRow): boolean =>
  a.connection_type === 'coexistence' && a.origin === 'embedded_signup' && a.state === 'configuring' && a.webhook_route === 'waba_override';
/** Receipts still reconcile what was sent before a connection needed attention or was disconnected. */
const canReceiveStatuses = (a: AccountRow): boolean =>
  ['connected', 'verification_pending', 'attention', 'disconnected'].includes(a.state);

async function inboxEnabled(tenantId: string, clientId: string): Promise<boolean> {
  const r = await query(
    `SELECT 1 FROM client_modules cm
       JOIN clients c ON c.id = cm.client_id AND c.tenant_id = cm.tenant_id AND c.is_default = false
      WHERE cm.tenant_id = $1 AND cm.client_id = $2 AND cm.module_key = 'inbox' AND cm.enabled = true`,
    [tenantId, clientId],
  );
  return (r.rowCount ?? 0) > 0;
}

interface Thread {
  namespace: string;
  /** True for the connection's own `inbox-channel:<id>` namespace (linked per conversation). */
  native: boolean;
}

/** The connection's thread namespace, or null when its client does not own it (see header). */
async function threadFor(account: AccountRow): Promise<Thread | null> {
  const native = `inbox-channel:${account.id}`;
  const namespace = account.thread_namespace ?? native;
  if (namespace === native) return { namespace, native: true };
  if (namespace.startsWith('inbox-channel:')) return null; // another connection's native namespace
  const owner = await resolveNamespaceOwner(account.tenant_id, namespace);
  return owner.via === 'workflow' && !owner.ambiguous && owner.clientId === account.client_id ? { namespace, native: false } : null;
}

const ctx = (e: { phoneNumberId: string; wabaId: string }, account?: AccountRow | null, item?: string) => ({
  phoneNumberId: e.phoneNumberId, wabaId: e.wabaId, ...(account ? { accountId: account.id } : {}), ...(item ? { item } : {}),
});

/** The durable record of what this connection received (dedup-safe, no content). True when new. */
async function recordEvent(account: AccountRow, key: string, kind: 'message' | 'status', occurredAt: Date): Promise<boolean> {
  const r = await query(
    `INSERT INTO inbox_channel_events (tenant_id, client_id, account_id, provider_event_id, kind, occurred_at, processed_at)
     VALUES ($1, $2, $3, $4, $5, $6, now())
     ON CONFLICT (account_id, provider_event_id) DO NOTHING`,
    [account.tenant_id, account.client_id, account.id, key.slice(0, 300), kind, occurredAt],
  );
  return (r.rowCount ?? 0) > 0;
}

/**
 * saas-ES: a message from Meta's own official account (src/inboxChannels/metaOfficialSender.ts) is
 * not a customer: nothing is registered (no contact, conversation, message, pipeline or metric) and
 * it never proves the entry. It is kept once, as a notice in the connection's history.
 */
async function recordMetaNotice(account: AccountRow, e: MetaInboundMessage): Promise<IngestOutcome> {
  if (!(await recordEvent(account, `message:${e.externalId}`, 'message', e.occurredAt))) return 'duplicate';
  await insertConnectionLog({
    tenantId: account.tenant_id, clientId: account.client_id, accountId: account.id, runId: randomUUID(),
    source: 'meta_notice', step: null, ok: null, code: 'meta_notice',
    reason: `Mensaje de la cuenta oficial de Meta «WhatsApp Business»: «${e.text.replace(/\s+/g, ' ').trim().slice(0, 400)}». No es un cliente: no se creó contacto ni conversación.`,
    detail: { messageId: e.externalId, type: e.type, occurredAt: e.occurredAt.toISOString() }, actorUserId: null,
  });
  recordNativeEntry('meta_notice', ctx(e, account, 'message'));
  return 'processed';
}

/** Account gate shared by messages and updates. Returns the thread, or the outcome to stop with. */
async function messageGate(e: MetaInboundMessage | MetaMessageUpdate, item: string): Promise<{ account: AccountRow; thread: Thread } | IngestOutcome> {
  const account = await findAccount(e.phoneNumberId, e.wabaId);
  if (!account) { await recordUnknownAccount(ctx(e, null, item)); return 'ignored'; }
  if (!canReceiveMessages(account)) {
    recordNativeEntry('account_not_ready', { ...ctx(e, account, item), reason: account.state });
    // saas-ES 3b: a coexistence number already routed to MAI, its signup still saving: Meta delivers again.
    return signupStillSaving(account) ? 'retry' : 'ignored';
  }
  if (!(await inboxEnabled(account.tenant_id, account.client_id))) { recordNativeEntry('inbox_disabled', ctx(e, account, item)); return 'ignored'; }
  const thread = await threadFor(account);
  if (!thread) { recordNativeEntry('namespace_not_owned', ctx(e, account, item)); return 'retry'; }
  return { account, thread };
}

async function ingestMessage(e: MetaInboundMessage): Promise<IngestOutcome> {
  const gate = await messageGate(e, 'message');
  if (typeof gate === 'string') return gate;
  const { account, thread } = gate;
  if (isMetaOfficialSender(e.sender)) return recordMetaNotice(account, e);
  const whatsapp: Record<string, unknown> = { type: e.type, ...e.details };
  if (e.contextMessageId) whatsapp.context_message_id = e.contextMessageId;
  // saas-B: a tap on a reminder button (payload confirm:/change:<appointment>) is registered the way
  // n8n registers taps — its label as the customer's text — so the turn, the burst and the history
  // treat it as the customer's words; `metadata.whatsapp.type` stays 'button' with the payload, and the
  // engine hook gets the action + appointment. Any other `button` keeps its type (no turn, as today).
  const reminderTap = e.type === 'button' ? parseNativeReminderTap(e.details) : null;
  const result = await registerInboundMessage({
    tenantId: account.tenant_id,
    clientId: account.client_id,
    threadNamespace: thread.namespace,
    conversationRef: e.sender.conversationRef,
    sender: 'user',
    text: e.text,
    contentType: reminderTap ? 'text' : e.type,
    contentDetail: null,
    externalMessageId: e.externalId,
    occurredAt: e.occurredAt,
    // The referral in the n8n route's flat keys (parseReferral / origin read them), plus safe facts.
    metadata: { ...(e.referral ?? {}), provider: 'meta', channel_account_id: account.id, whatsapp },
    identityLabel: 'whatsapp',
    identities: e.sender.identities,
    ...(e.sender.username ? { whatsappUsername: e.sender.username } : {}),
    profileName: e.sender.name,
    // saas-B: every thread this connection receives is linked to it (native or its workflow
    // namespace): the senders find the connection and the recipient through the link.
    channelLink: { accountId: account.id, recipientAddress: e.sender.conversationRef },
    // Commit proof and message together, before the registration hook decides who answers.
    onStored: account.state === 'verification_pending' ? (tx) => markWebhookVerified(tx, account, e.occurredAt) : undefined,
    ...(reminderTap ? { reminderTap } : {}),
  });
  if (!result.ok) { recordNativeEntry('rejected_item', { ...ctx(e, account, 'message'), reason: result.refusal }); return 'ignored'; }
  await recordEvent(account, `message:${e.externalId}`, 'message', e.occurredAt);
  return result.deduped ? 'duplicate' : 'processed';
}

/**
 * A real person's signed live message newer than the last successful check proves the entry works
 * (design D-1 step C3): recorded on a `verification_pending` connection as `webhook_verified_at`.
 * saas-ES: it no longer makes the connection «Conectada» on its own — the test send must be confirmed
 * too (src/connections/connectedRule.ts, either order). Atomic.
 */
async function markWebhookVerified(db: import('pg').PoolClient, account: AccountRow, occurredAt: Date): Promise<void> {
  if (account.state !== 'verification_pending') return;
  const r = await db.query(
    `UPDATE inbox_channel_accounts SET webhook_verified_at = now(), updated_at = now()
      WHERE id = $1 AND state = 'verification_pending' AND last_verified_at IS NOT NULL
        AND $2::timestamptz >= date_trunc('second', last_verified_at)`,
    [account.id, occurredAt],
  );
  if (r.rowCount) await promoteToConnected(db, account.id);
}

async function ingestUpdate(e: MetaMessageUpdate): Promise<IngestOutcome> {
  const gate = await messageGate(e, 'update');
  if (typeof gate === 'string') return gate;
  const { account, thread } = gate;
  if (isMetaOfficialSender(e.sender)) return 'ignored'; // never registered, so nothing to edit
  const r = await registerMessageUpdate({
    tenantId: account.tenant_id, threadNamespace: thread.namespace, conversationRef: e.sender.conversationRef,
    originalMessageId: e.originalMessageId, updateId: e.externalId, action: e.action, text: e.text, contentType: e.type, occurredAt: e.occurredAt,
  });
  if (r.status === 'original_not_found') {
    recordNativeEntry('update_original_not_found', { ...ctx(e, account, 'update'), reason: e.action });
    // saas-ES coexistence: the original may be a chat from before the connection, still to come with the
    // history. The update waits for it and the connection gets a notice — never a silent drop
    // (src/inboxChannels/pendingUpdates.ts). n8n threads keep the old behavior (n8n never stored many types).
    if (account.connection_type === 'coexistence' && thread.native) {
      await withTransaction(async (db) => {
        await holdUpdate(db, account, e.sender.conversationRef, {
          updateId: e.externalId, originalMessageId: e.originalMessageId, action: e.action, text: e.text, contentType: e.type, occurredAt: e.occurredAt,
        }, 'user', 'live');
        await noticeHeldUpdates(db, account, 'live');
      });
      await recordEvent(account, `update:${e.externalId}`, 'message', e.occurredAt);
      return 'processed';
    }
    return 'ignored';
  }
  await recordEvent(account, `update:${e.externalId}`, 'message', e.occurredAt);
  return r.status === 'applied' ? 'processed' : 'duplicate';
}

/**
 * Delivery / read receipts reconcile the messages MAI SENT (bot or human agent) in this connection's
 * threads, matched by Meta's id (or by our own id echoed in biz_opaque_callback_data while the send
 * outcome was unknown). A receipt never creates a message or moves the 24-hour window. Out-of-order
 * receipts never move a message backwards (read > delivered > sent/failed).
 */
async function ingestStatus(e: MetaDeliveryStatus): Promise<IngestOutcome> {
  const account = await findAccount(e.phoneNumberId, e.wabaId);
  if (!account) { await recordUnknownAccount(ctx(e, null, 'status')); return 'ignored'; }
  if (!canReceiveStatuses(account)) { recordNativeEntry('account_not_ready', { ...ctx(e, account, 'status'), reason: account.state }); return 'ignored'; }
  const thread = await threadFor(account);
  const native = `inbox-channel:${account.id}`;
  const workflowNamespace = thread && !thread.native ? thread.namespace : null;
  await withTransaction(async (db) => {
    const updated = await db.query<{ id: string; metadata: Record<string, unknown> | null }>(
      `UPDATE handoff_messages m SET
          status = CASE WHEN $5 = 'failed' THEN 'failed' ELSE 'sent' END,
          external_message_id = COALESCE(m.external_message_id, $4),
          failure_code = CASE WHEN $5 = 'failed' THEN 'meta_delivery_failed' ELSE NULL END,
          failure_detail = CASE WHEN $5 = 'failed' THEN 'Meta informó que este mensaje no se entregó.' ELSE NULL END,
          metadata = COALESCE(m.metadata, '{}'::jsonb)
                     || jsonb_build_object('meta_delivery_status', $5::text, 'meta_delivery_at', $6::text)
                     || CASE WHEN $9::int IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('meta_delivery_error_code', $9::int) END
        FROM conversations c
       WHERE m.conversation_id = c.id AND c.tenant_id = $2 AND m.tenant_id = $2
         AND ((c.n8n_workflow_id = $8 AND EXISTS (SELECT 1 FROM inbox_channel_conversations cc
                WHERE cc.conversation_id = c.id AND cc.account_id = $1 AND cc.tenant_id = $2 AND cc.client_id = $3))
              OR (c.n8n_workflow_id = $10::text))
         AND (m.external_message_id = $4 OR (m.id = $7::uuid AND m.external_message_id IS NULL))
         AND m.sender IN ('human_agent', 'bot')
         AND (m.metadata->>'meta_delivery_at' IS NULL OR m.metadata->>'meta_delivery_at' <= $6::text)
         AND NOT ($5 IN ('sent', 'failed') AND COALESCE(m.metadata->>'meta_delivery_status', '') IN ('read', 'delivered'))
         AND NOT ($5 = 'delivered' AND COALESCE(m.metadata->>'meta_delivery_status', '') = 'read')
       RETURNING m.id, m.metadata`,
      [account.id, account.tenant_id, account.client_id, e.externalId, e.status, e.occurredAt.toISOString(),
        e.callbackMessageId, native, e.errorCode, workflowNamespace],
    );
    // The native-assistant prototype's own bookkeeping for the replies it sent (unchanged).
    for (const message of updated.rows) {
      if (typeof message.metadata?.native_assistant_job_id !== 'string') continue;
      const job = (await db.query<NativeAssistantJobRow>(
        `UPDATE native_assistant_jobs SET state = $2, failure_code = $3, lease_token = NULL, lease_until = NULL, updated_at = now()
          WHERE outbound_message_id = $1 AND tenant_id = $4 AND channel_account_id = $5 RETURNING *`,
        [message.id, e.status === 'failed' ? 'failed' : 'sent', e.status === 'failed' ? 'meta_delivery_failed' : null, account.tenant_id, account.id],
      )).rows[0];
      if (!job) continue;
      await recordNativeAssistantDeliveryUsage(identityForJob(job), {
        messageId: message.id, providerMessageId: e.externalId, status: e.status, occurredAt: e.occurredAt.toISOString(),
        category: e.pricing?.category ?? null, billable: e.pricing?.billable ?? null, recipientMarket: e.pricing?.recipientMarket ?? null,
        pricingSource: e.pricing ? 'provider' : 'unknown',
      }, db);
      if (e.status === 'failed' && !(await db.query(`SELECT 1 FROM native_assistant_jobs WHERE conversation_id = $1 AND (created_at, id) > ($2, $3) LIMIT 1`, [job.conversation_id, job.created_at, job.id])).rowCount) {
        await markNativeConversationPending(db, job.tenant_id, job.conversation_id, 'meta_delivery_failed');
      }
    }
  });
  // saas-ES follow-up: a receipt of a connection TEST SEND is written on its log row (and a payment
  // failure marks the connection's sending capacity). Best effort: never blocks the receipt.
  try {
    await recordTestSendDelivery({ tenantId: account.tenant_id, accountId: account.id, messageId: e.externalId, status: e.status, occurredAt: e.occurredAt, errorCode: e.errorCode ?? null });
  } catch (err) {
    logger.warn({ err: err instanceof Error ? err.name : 'unknown', accountId: account.id }, 'test-send receipt not recorded');
  }
  await recordEvent(account, `status:${e.externalId}:${e.status}`, 'status', e.occurredAt);
  return 'processed';
}

/**
 * saas-B: a customer's BSUID changed (Meta's `system` message). The connection must be one that may
 * receive messages, exactly as for a message; then the new BSUID (and phone, when shared) joins the
 * contact holding the previous one. No conversation, no message, no turn. Idempotent.
 */
async function ingestIdentityChange(e: MetaIdentityChange): Promise<IngestOutcome> {
  const account = await findAccount(e.phoneNumberId, e.wabaId);
  if (!account) { await recordUnknownAccount(ctx(e, null, 'identity_change')); return 'ignored'; }
  if (!canReceiveMessages(account)) { recordNativeEntry('account_not_ready', { ...ctx(e, account, 'identity_change'), reason: account.state }); return 'ignored'; }
  if (!(await inboxEnabled(account.tenant_id, account.client_id))) { recordNativeEntry('inbox_disabled', ctx(e, account, 'identity_change')); return 'ignored'; }
  const r = await attachChangedWhatsappIdentity({ tenantId: account.tenant_id, clientId: account.client_id, previousUserId: e.previousUserId, userId: e.userId, phone: e.phone });
  recordNativeEntry(r.contactId ? 'identity_changed' : 'identity_change_unmatched', { ...ctx(e, account, 'identity_change'), reason: e.change });
  await recordEvent(account, `identity:${e.externalId}`, 'message', e.occurredAt);
  return 'processed';
}

export async function ingestMetaEvent(event: MetaWebhookEvent): Promise<IngestOutcome> {
  switch (event.kind) {
    case 'message': return ingestMessage(event);
    case 'update': return ingestUpdate(event);
    case 'status': return ingestStatus(event);
    case 'identity_change': return ingestIdentityChange(event);
    case 'rejected':
      recordNativeEntry('rejected_item', { phoneNumberId: event.phoneNumberId, wabaId: event.wabaId, item: event.item, reason: event.reason });
      return 'ignored';
  }
}

/** Change fields this entry or the coexistence receiver handles; any other is counted. */
const HANDLED_FIELDS = new Set(['messages', 'account_update', 'history', 'smb_app_state_sync', 'smb_message_echoes']);

export interface PayloadResult {
  /** True when at least one event failed internally: the route answers 503 so Meta retries. */
  retry: boolean;
  outcomes: Record<IngestOutcome, number>;
}

/**
 * Ingest every event of one verified payload. One event failing does not stop the others (each is
 * idempotent, so the retry Meta makes after the 503 changes nothing for those already registered).
 */
export async function ingestMetaPayload(payload: unknown): Promise<PayloadResult> {
  const outcomes: Record<IngestOutcome, number> = { processed: 0, duplicate: 0, ignored: 0, retry: 0 };
  let retry = false;
  for (const event of parseMetaWebhookEvents(payload)) {
    let outcome: IngestOutcome;
    try {
      outcome = await ingestMetaEvent(event);
    } catch {
      recordNativeEntry('processing_failed', { phoneNumberId: event.phoneNumberId, wabaId: event.wabaId, item: event.kind });
      outcome = 'retry';
    }
    outcomes[outcome] += 1;
    if (outcome === 'retry') retry = true;
  }
  for (const field of unhandledFields(payload)) recordNativeEntry('unhandled_field', { item: field });
  return { retry, outcomes };
}

function unhandledFields(payload: unknown): string[] {
  const root = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : {};
  if (root.object !== 'whatsapp_business_account' || !Array.isArray(root.entry)) return [];
  const out: string[] = [];
  for (const entry of root.entry) {
    const changes = entry && typeof entry === 'object' ? (entry as Record<string, unknown>).changes : null;
    for (const change of Array.isArray(changes) ? changes : []) {
      const field = change && typeof change === 'object' ? (change as Record<string, unknown>).field : null;
      if (typeof field === 'string' && !HANDLED_FIELDS.has(field)) out.push(field.slice(0, 60));
    }
  }
  return out;
}
