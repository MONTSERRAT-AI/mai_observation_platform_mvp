import { pool, query, firstRowOrThrow, withTransaction } from '../client.js';
import { deletedOnWhatsappSql, latestTextSql } from '../../messaging/whatsappUpdateSql.js';
import type { PoolClient, QueryResult, QueryResultRow } from 'pg';
import { isInboxEnabledForUpdate } from './clientModules.js';
import { isSentinelIdentifier, isQuarantinedRef } from '../../identity/sentinel.js';
import { emitConversationEscalated } from '../../outbound/emit.js';
import {lockNativeAssistantForReturn,NativeAssistantUnavailableError} from '../../nativeAssistant/handoff.js';
import {linkedConversationHasBotLocked} from '../../assistant/returnToBot.js';
import { ownerJoin, ownedBy, stampConversationOwner } from '../../conversations/owner.js';

/**
 * H-1a repository for the stateful handoff entities: conversations, their message
 * events, and the mode-transition audit trail. (Handoff tokens live in
 * handoffTokens.ts.) Plain SQL, shared by worker + web, EVERY function tenant-
 * scoped. transitionMode() is the single chokepoint for mode changes.
 */

export type ConversationMode = 'bot' | 'pending' | 'human';
export type MessageSender = 'user' | 'bot' | 'human_agent';
export type MessageStatus = 'received' | 'sending' | 'sent' | 'failed';
export type TransitionSource = 'workflow' | 'platform_rule' | 'agent';

export interface ConversationRow {
  id: string;
  tenant_id: string;
  n8n_workflow_id: string;
  conversation_ref: string;
  /** The CRM contact this conversation belongs to, or NULL when unlinked (D-1/D-2). The
   *  column exists; getOrCreateConversation returns it via RETURNING */
  contact_id: string | null;
  mode: ConversationMode;
  assigned_agent_user_id: string | null;
  last_message_at: Date | null;
  /** Most recent CUSTOMER ('user') message time — drives the ACTIVE/INACTIVE dimension. */
  last_user_message_at: Date | null;
  /** saas-2.2 owner columns — written only by src/conversations/owner.ts (stampConversationOwner).
   *  Readers still take the owner from the resolver, never from these. */
  client_id: string | null;
  channel_account_id: string | null;
  site_id: string | null;
  created_at: Date;
  updated_at: Date;
}

/**
 * The activity window (H-7): a conversation is ACTIVE iff its last CUSTOMER message is
 * within this many hours of now, else INACTIVE (null ⇒ INACTIVE). THE single source of
 * truth for the threshold — referenced by every activity computation. (Scaling-todo:
 * per-workflow configurable, since channel service windows differ.)
 */
export const ACTIVITY_WINDOW_HOURS = 24;

export interface HandoffMessageRow {
  id: string;
  tenant_id: string;
  conversation_id: string;
  sender: MessageSender;
  agent_user_id: string | null;
  text: string | null;
  content_type: string;
  content_detail: string | null;
  external_message_id: string | null;
  status: MessageStatus;
  failure_code: string | null;
  failure_detail: string | null;
  occurred_at: Date;
  created_at: Date;
  metadata: unknown | null;
}

export interface ModeTransitionRow {
  id: string;
  tenant_id: string;
  conversation_id: string;
  from_mode: ConversationMode;
  to_mode: ConversationMode;
  source: TransitionSource;
  agent_user_id: string | null;
  reason_code: string | null;
  detail: string | null;
  created_at: Date;
}

/** A mode change was requested on a conversation that isn't this tenant's. */
export class ConversationNotFoundError extends Error {
  constructor(public readonly conversationId: string) {
    super(`Conversation ${conversationId} not found for tenant`);
    this.name = 'ConversationNotFoundError';
  }
}

/** A requested mode change is not a legal edge (or not allowed for that source). */
export class IllegalModeTransitionError extends Error {
  constructor(
    public readonly from: ConversationMode,
    public readonly to: ConversationMode,
    public readonly source: TransitionSource,
    detail?: string,
  ) {
    super(`Illegal mode transition ${from} → ${to} (source=${source})${detail ? `: ${detail}` : ''}`);
    this.name = 'IllegalModeTransitionError';
  }
}

/**
 * The mode state machine — the ONLY legal edges, with the sources allowed on each.
 *   bot → pending  (workflow | platform_rule)   -- an escalation is raised
 *   bot → human    (agent | platform_rule)       -- an agent takes over directly, OR (saas-ES
 *       coexistence) someone answered from the WhatsApp Business app on the business's phone
 *       (reason_code 'phone_reply', no MAI user: the conversation stays unassigned)
 *   pending → human(agent | platform_rule)       -- an agent claims an escalation, OR the same
 *       phone reply
 *   pending → bot  (agent | platform_rule)       -- an agent dismisses it, OR the auto-return
 *       sweep hands an unattended escalation back to the bot (JP-2)
 *   human → bot    (agent | platform_rule)       -- an agent hands back, OR the auto-return sweep
 *       returns a human conversation with no recent agent message (JP-2)
 *   human → pending(platform_rule)               -- ORPHAN RELEASE: the assigned
 *       agent was removed, so the platform re-queues the conversation. This edge is
 *       platform_rule ONLY — an agent can never move a live conversation straight
 *       from human back to pending (that would silently un-take it); an agent hands
 *       back via human → bot instead.
 */
const LEGAL_TRANSITIONS: ReadonlyArray<{
  from: ConversationMode;
  to: ConversationMode;
  sources: ReadonlyArray<TransitionSource>;
}> = [
  { from: 'bot', to: 'pending', sources: ['workflow', 'platform_rule'] },
  // 'platform_rule' (saas-ES coexistence): an echo — a reply sent from the WhatsApp Business app on
  // the business's phone — means a person took over (reason_code 'phone_reply', unassigned).
  { from: 'bot', to: 'human', sources: ['agent', 'platform_rule'] },
  { from: 'pending', to: 'human', sources: ['agent', 'platform_rule'] },
  // 'platform_rule' (JP-2): the AUTO-RETURN sweep hands an unattended pending conversation back to
  // the bot after the per-client threshold (reason_code 'auto_return'); an agent still dismisses too.
  { from: 'pending', to: 'bot', sources: ['agent', 'platform_rule'] },
  // 'platform_rule' (JP-2): same sweep returns a human conversation with no recent agent message.
  { from: 'human', to: 'bot', sources: ['agent', 'platform_rule'] },
  { from: 'human', to: 'pending', sources: ['platform_rule'] },
];

/**
 * Race-safe get-or-create of a conversation by its unique triple. Concurrent
 * callers with the same triple all end up with the ONE row: the winner inserts,
 * the losers hit ON CONFLICT DO NOTHING (no row returned) and re-select it.
 */
export async function getOrCreateConversation(
  tenantId: string,
  n8nWorkflowId: string,
  conversationRef: string,
  client?: PoolClient,
): Promise<ConversationRow> {
  // Run on the caller's transaction client when given: a booking resolves the contact
  // (which locks this conversation's row via the E-5 auto-link) BEFORE getting the
  // conversation, so running the get-or-create on a SEPARATE pool connection makes its
  // INSERT ... ON CONFLICT wait on the txn's own uncommitted row lock — a self-deadlock
  // that hangs forever (the txn is awaiting this call). Same connection → no wait.
  // ID-H §1 defense in depth: NEVER key a conversation on a sentinel ("undefined", an
  // unrendered expression, …) or a quarantined ref — that is the stranger-collapse vector.
  // Routes refuse these with a 422 before reaching here; this is the belt to that braces.
  if (isSentinelIdentifier(conversationRef) || isQuarantinedRef(conversationRef)) {
    throw new Error('getOrCreateConversation: refusing a sentinel or quarantined conversation_ref');
  }
  const run = <T extends QueryResultRow>(text: string, params: unknown[]): Promise<QueryResult<T>> =>
    client ? client.query<T>(text, params) : query<T>(text, params);
  const inserted = await run<ConversationRow>(
    `INSERT INTO conversations (tenant_id, n8n_workflow_id, conversation_ref)
     VALUES ($1, $2, $3)
     ON CONFLICT (tenant_id, n8n_workflow_id, conversation_ref) DO NOTHING
     RETURNING *`,
    [tenantId, n8nWorkflowId, conversationRef],
  );
  if (inserted.rows[0]) {
    // saas-2.2: the creator stamps the owner columns (fail-safe: never fails this call).
    const stamped = await stampConversationOwner(tenantId, inserted.rows[0].id, client);
    return stamped
      ? { ...inserted.rows[0], client_id: stamped.client_id, channel_account_id: stamped.channel_account_id }
      : inserted.rows[0];
  }

  const existing = await run<ConversationRow>(
    `SELECT * FROM conversations
      WHERE tenant_id = $1 AND n8n_workflow_id = $2 AND conversation_ref = $3`,
    [tenantId, n8nWorkflowId, conversationRef],
  );
  return firstRowOrThrow(existing, 'getOrCreateConversation re-select');
}

/**
 * The conversation's current mode, or 'bot' when it doesn't exist — per the
 * contract, an unknown conversation was never escalated, so it's bot-driven.
 */
export async function getMode(
  tenantId: string,
  n8nWorkflowId: string,
  conversationRef: string,
): Promise<ConversationMode> {
  const r = await query<{ mode: ConversationMode }>(
    `SELECT mode FROM conversations
      WHERE tenant_id = $1 AND n8n_workflow_id = $2 AND conversation_ref = $3`,
    [tenantId, n8nWorkflowId, conversationRef],
  );
  return r.rows[0]?.mode ?? 'bot';
}

/**
 * Minimal display summary of an assigned agent (Better Auth user) — for the
 * handoff API's conversation projection. Looked up by id; null if the user no
 * longer exists (an assigned agent whose account was deleted → SET NULL upstream).
 */
export async function getAgentSummary(
  userId: string,
): Promise<{ id: string; name: string | null } | null> {
  const r = await query<{ id: string; name: string | null }>(
    `SELECT id, name FROM "user" WHERE id = $1`,
    [userId],
  );
  return r.rows[0] ?? null;
}

export interface InsertMessageInput {
  tenantId: string;
  conversationId: string;
  sender: MessageSender;
  /** Required iff sender = 'human_agent'; must be absent otherwise. */
  agentUserId?: string | null;
  text?: string | null;
  contentType?: string;
  contentDetail?: string | null;
  externalMessageId?: string | null;
  status: MessageStatus;
  failureCode?: string | null;
  failureDetail?: string | null;
  occurredAt: Date;
  metadata?: unknown;
  /** A signed delivery can prove the channel even when its message was already stored by n8n. */
  onStored?: (tx: PoolClient) => Promise<void>;
}

/**
 * Insert a message event. DEDUP: when external_message_id is present and already
 * exists for this conversation, no duplicate is written — the EXISTING row is
 * returned with { deduped: true } (no error). NULL external ids never dedup (the
 * partial unique index exempts them), so un-keyed messages always insert. A newly
 * inserted message advances conversations.last_message_at.
 */
export async function insertMessage(
  input: InsertMessageInput,
): Promise<{ message: HandoffMessageRow; deduped: boolean }> {
  // Repo-enforced invariant (mirrors the conversations mode↔agent rule): the agent
  // id is set iff the sender is a human agent. Not a DB CHECK — see the migration.
  const isAgent = input.sender === 'human_agent';
  if (isAgent && !input.agentUserId) {
    throw new Error("insertMessage: a 'human_agent' message requires agentUserId");
  }
  if (!isAgent && input.agentUserId) {
    throw new Error("insertMessage: agentUserId is only allowed for a 'human_agent' sender");
  }

  // saas-2.5: the row and the conversation's time marks commit TOGETHER. With true idempotency a
  // retry of the same external id no longer re-runs anything, so a crash between the two writes
  // must not be able to leave last_message_at / last_user_message_at (the 24-hour window) behind.
  const fresh = await withTransaction(async (tx) => {
    const inserted = await tx.query<HandoffMessageRow>(
      `INSERT INTO handoff_messages
         (tenant_id, conversation_id, sender, agent_user_id, text, content_type, content_detail,
          external_message_id, status, failure_code, failure_detail, occurred_at, metadata)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
       ON CONFLICT (conversation_id, external_message_id) WHERE external_message_id IS NOT NULL
         DO NOTHING
       RETURNING *`,
      [
        input.tenantId,
        input.conversationId,
        input.sender,
        input.agentUserId ?? null,
        input.text ?? null,
        input.contentType ?? 'text',
        input.contentDetail ?? null,
        input.externalMessageId ?? null,
        input.status,
        input.failureCode ?? null,
        input.failureDetail ?? null,
        input.occurredAt,
        input.metadata ?? null,
      ],
    );

    if (input.onStored) await input.onStored(tx);
    if (inserted.rows[0]) {
      // GREATEST ignores NULLs, so the first message sets last_message_at and later
      // (possibly out-of-order) ones only advance it. last_user_message_at advances the
      // same way but ONLY for a customer ('user') message — bot/human_agent must not
      // touch it (it's the activity signal: "the customer wrote").
      const bumpUser = input.sender === 'user';
      await tx.query(
        `UPDATE conversations
            SET last_message_at = GREATEST(last_message_at, $3),
                last_user_message_at = CASE WHEN $4 THEN GREATEST(last_user_message_at, $3)
                                            ELSE last_user_message_at END,
                updated_at = now()
          WHERE id = $1 AND tenant_id = $2`,
        [input.conversationId, input.tenantId, input.occurredAt, bumpUser],
      );
      return inserted.rows[0];
    }
    return null;
  });
  if (fresh) {
    return { message: fresh, deduped: false };
  }

  // Conflict → the external id already exists in this conversation; return it.
  const existing = await query<HandoffMessageRow>(
    `SELECT * FROM handoff_messages
      WHERE tenant_id = $1 AND conversation_id = $2 AND external_message_id = $3`,
    [input.tenantId, input.conversationId, input.externalMessageId],
  );
  return { message: firstRowOrThrow(existing, 'insertMessage dedup re-select'), deduped: true };
}

/**
 * The internal id of a message of THIS conversation by its external (channel) id, or null.
 * PL-3 uses it to anchor the inbound message that carried the qualification evidence — but only
 * when the external id really belongs to the conversation (else the ref is simply ignored).
 */
export async function findConversationMessageIdByExternalId(
  tenantId: string,
  conversationId: string,
  externalMessageId: string,
): Promise<string | null> {
  const r = await query<{ id: string }>(
    `SELECT id FROM handoff_messages
      WHERE tenant_id = $1 AND conversation_id = $2 AND external_message_id = $3
      LIMIT 1`,
    [tenantId, conversationId, externalMessageId],
  );
  return r.rows[0]?.id ?? null;
}

/**
 * H-3 outbound delivery status update. Flips a message between 'sending' → 'sent' /
 * 'failed' after a webhook attempt. On 'sent' the external id is stored (COALESCE
 * keeps a prior value if the new one is null); failure_code/detail are set on
 * failure and cleared on success. Tenant-scoped. Returns the updated row or null.
 */
export async function updateMessageDelivery(params: {
  tenantId: string;
  messageId: string;
  status: MessageStatus;
  externalMessageId?: string | null;
  failureCode?: string | null;
  failureDetail?: string | null;
  onlyIfSending?: boolean;
}): Promise<HandoffMessageRow | null> {
  const r = await query<HandoffMessageRow>(
    `UPDATE handoff_messages
        SET status = $3,
            external_message_id = COALESCE($4, external_message_id),
            failure_code = $5,
            failure_detail = $6
      WHERE tenant_id = $1 AND id = $2 AND (NOT $7::boolean OR status = 'sending')
      RETURNING *`,
    [
      params.tenantId,
      params.messageId,
      params.status,
      params.externalMessageId ?? null,
      params.failureCode ?? null,
      params.failureDetail ?? null,
      params.onlyIfSending ?? false,
    ],
  );
  return r.rows[0] ?? null;
}

/** A single message within a conversation (tenant-scoped) — for retrying a send. */
export async function getHandoffMessage(
  tenantId: string,
  conversationId: string,
  messageId: string,
): Promise<HandoffMessageRow | null> {
  const r = await query<HandoffMessageRow>(
    `SELECT * FROM handoff_messages
      WHERE tenant_id = $1 AND conversation_id = $2 AND id = $3`,
    [tenantId, conversationId, messageId],
  );
  return r.rows[0] ?? null;
}

/**
 * CLAIM a failed human-agent message for a retry, atomically: it moves `failed` →
 * `sending` (clearing the prior failure) only if it is still `failed`. Returns null when
 * the message is not retryable — already `sent`, already being sent by another click, not
 * a human-agent message, or not in this conversation. This is what stops "Reintentar"
 * from POSTing a message that was already delivered, and two concurrent clicks from
 * POSTing it twice (the row lock serialises them; the loser matches no row).
 */
export async function claimFailedMessageForRetry(
  tenantId: string,
  conversationId: string,
  messageId: string,
): Promise<HandoffMessageRow | null> {
  const r = await query<HandoffMessageRow>(
    `UPDATE handoff_messages
        SET status = 'sending', failure_code = NULL, failure_detail = NULL
      WHERE tenant_id = $1 AND conversation_id = $2 AND id = $3
        AND sender = 'human_agent' AND status = 'failed'
        AND NOT (COALESCE(metadata,'{}'::jsonb) ? 'official_template')
        AND COALESCE(failure_code,'') NOT IN ('META_DELIVERY_UNKNOWN','TEMPLATE_DELIVERY_UNKNOWN')
      RETURNING *`,
    [tenantId, conversationId, messageId],
  );
  return r.rows[0] ?? null;
}

/**
 * A page of a conversation's messages, newest first. `before` (an occurred_at
 * cursor) fetches the messages older than it; id is the stable tiebreaker.
 */
export async function listMessages(
  tenantId: string,
  conversationId: string,
  opts: { limit?: number; before?: Date } = {},
): Promise<HandoffMessageRow[]> {
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
  const params: unknown[] = [tenantId, conversationId];
  let where = 'tenant_id = $1 AND conversation_id = $2';
  if (opts.before) {
    params.push(opts.before);
    where += ` AND occurred_at < $${params.length}`;
  }
  params.push(limit);
  const r = await query<HandoffMessageRow>(
    `SELECT * FROM handoff_messages
      WHERE ${where}
      ORDER BY occurred_at DESC, id DESC
      LIMIT $${params.length}`,
    params,
  );
  return r.rows;
}

export interface TransitionOptions {
  source: TransitionSource;
  /** Required iff source = 'agent'; must be absent otherwise. */
  agentUserId?: string | null;
  reasonCode?: string | null;
  detail?: string | null;
  /**
   * Optional optimistic-concurrency precondition: only transition if the row is
   * STILL in this mode under the lock. If it isn't, this is a no-op ({changed:false})
   * — NOT an error. Lets an action assert "dismiss ONLY if still pending" so a
   * concurrent take can't be silently clobbered by an otherwise-legal edge.
   */
  expectedFrom?: ConversationMode;
  /**
   * Optional per-client `inbox` module gate. When set, the transition is only
   * allowed if the inbox module is ENABLED for this client — checked with FOR SHARE
   * on the client_modules row INSIDE this transaction, so it serializes with a
   * concurrent disable (disableInboxIfIdle). Disabled → ModuleDisabledError (rolled
   * back, no mode change, no audit). Used by escalation + human-intervention edges.
   */
  inboxGate?: { clientId: string };
  /** The return path of a Meta-linked conversation: the native pilot (account/configuration locked
   * before the conversation, assignment checked again under that lock), or — saas-B — a bot that
   * answers the thread without the pilot (src/assistant/returnToBot.ts). */
  nativeAssistantGate?: {clientId:string;canSupervise:boolean};
}

/** Thrown by a gated transition when the required client module is disabled. */
export class ModuleDisabledError extends Error {
  constructor(public readonly module: string) {
    super(`module_disabled: ${module}`);
    this.name = 'ModuleDisabledError';
  }
}

export interface TransitionResult {
  changed: boolean;
  conversation: ConversationRow;
}

/**
 * THE single chokepoint for conversation mode changes. All mode changes anywhere
 * in the codebase MUST go through here.
 *
 * - Locks the conversation row (SELECT … FOR UPDATE) inside a transaction, so two
 *   agents clicking "take" at once are serialized — the second re-reads the
 *   winner's committed state.
 * - IDEMPOTENT: requesting the current mode returns { changed: false } with no
 *   audit row and no error.
 * - Validates against the state machine (legal edge + a source allowed on it, and
 *   agentUserId set iff source='agent'); anything illegal throws
 *   IllegalModeTransitionError. A foreign/unknown conversation throws
 *   ConversationNotFoundError.
 * - On a real change: updates mode + assigned_agent_user_id (set on →human,
 *   cleared on →bot) and writes exactly one audit row, atomically.
 */
export async function transitionMode(
  tenantId: string,
  conversationId: string,
  toMode: ConversationMode,
  opts: TransitionOptions,
): Promise<TransitionResult> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await transitionModeIn(client, tenantId, conversationId, toMode, opts);
    await client.query(result.changed ? 'COMMIT' : 'ROLLBACK');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * The same chokepoint, on the CALLER's open transaction (saas-ES: the coexistence echo switches the
 * conversation in the transaction that stores the echo). Never begins, commits or rolls back; a
 * `changed: false` result wrote nothing. Throws exactly like transitionMode.
 */
export async function transitionModeIn(
  client: PoolClient,
  tenantId: string,
  conversationId: string,
  toMode: ConversationMode,
  opts: TransitionOptions,
): Promise<TransitionResult> {
  if(opts.nativeAssistantGate){
    // The prototype pilot, OR (saas-B) a bot that answers this linked thread without it: its client's
    // n8n workflow namespace, or the engine (src/assistant/returnToBot.ts).
    const gate=opts.nativeAssistantGate.clientId;
    if(toMode!=='bot'||opts.source!=='agent'||!(await lockNativeAssistantForReturn(client,tenantId,gate,conversationId)||await linkedConversationHasBotLocked(client,tenantId,gate,conversationId)))throw new NativeAssistantUnavailableError();
  }
  // Inbox module gate (race-safe): FOR SHARE on the client_modules row serializes
  // with a concurrent disable. Disabled → abort with ModuleDisabledError (nothing
  // written). Runs BEFORE the conversation lock so a disabled module never mutates.
  if (opts.inboxGate) {
    if (!(await isInboxEnabledForUpdate(client, tenantId, opts.inboxGate.clientId))) {
      throw new ModuleDisabledError('inbox');
    }
  }
  const cur = await client.query<ConversationRow>(
    `SELECT * FROM conversations WHERE id = $1 AND tenant_id = $2 FOR UPDATE`,
    [conversationId, tenantId],
  );
  const conversation = cur.rows[0];
  if (!conversation) {
    throw new ConversationNotFoundError(conversationId);
  }

  const from = conversation.mode;
  if(opts.nativeAssistantGate&&from==='human'&&!opts.nativeAssistantGate.canSupervise&&conversation.assigned_agent_user_id!==opts.agentUserId){
    return {changed:false,conversation};
  }
  // Precondition (optimistic concurrency): a caller can require the row still be in
  // a specific mode. If it moved on, this is a no-op (not an error) — no audit row.
  if (opts.expectedFrom && from !== opts.expectedFrom) {
    return { changed: false, conversation };
  }
  // Idempotent no-op — release the lock, report no change, write no audit row.
  if (from === toMode) {
    return { changed: false, conversation };
  }

  const rule = LEGAL_TRANSITIONS.find((r) => r.from === from && r.to === toMode);
  if (!rule) {
    throw new IllegalModeTransitionError(from, toMode, opts.source);
  }
  if (!rule.sources.includes(opts.source)) {
    throw new IllegalModeTransitionError(
      from,
      toMode,
      opts.source,
      `source '${opts.source}' is not allowed for this transition`,
    );
  }

  const agentUserId = opts.agentUserId ?? null;
  if (opts.source === 'agent' && !agentUserId) {
    throw new IllegalModeTransitionError(from, toMode, opts.source, 'agent source requires agentUserId');
  }
  if (opts.source !== 'agent' && agentUserId) {
    throw new IllegalModeTransitionError(from, toMode, opts.source, 'agentUserId is only allowed for the agent source');
  }

  // Assignment: an agent owns a 'human' conversation; cleared on any →bot.
  const assigned = toMode === 'human' ? agentUserId : null;
  const updated = await client.query<ConversationRow>(
    `UPDATE conversations
        SET mode = $3, assigned_agent_user_id = $4, updated_at = now()
      WHERE id = $1 AND tenant_id = $2
      RETURNING *`,
    [conversationId, tenantId, toMode, assigned],
  );
  await client.query(
    `INSERT INTO conversation_mode_transitions
       (tenant_id, conversation_id, from_mode, to_mode, source, agent_user_id, reason_code, detail)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [tenantId, conversationId, from, toMode, opts.source, agentUserId, opts.reasonCode ?? null, opts.detail ?? null],
  );
  // HOOKS-1: an ESCALATION (bot → pending, the only edge that asks a person to step in) emits
  // conversation.escalated in THIS transaction. A re-queue (human → pending, e.g. agent removed)
  // is not an escalation. No client (unassigned workflow) → no event.
  if (from === 'bot' && toMode === 'pending') {
    await emitConversationEscalated(client, {
      tenantId,
      conversationId,
      source: opts.source === 'workflow' ? 'bot' : 'system',
      reasonCode: opts.reasonCode ?? null,
      detail: opts.detail ?? null,
    });
  }
  return { changed: true, conversation: firstRowOrThrow(updated, 'transitionMode update') };
}

/**
 * ORPHAN RELEASE. When an agent loses access to conversations they were assigned to
 * — they were removed from a client, or from the tenant — a customer must never be
 * left stranded in a silent 'human' conversation nobody is watching. This finds the
 * agent's live 'human' conversations and re-queues each (human → pending, source
 * 'platform_rule', reason_code 'agent_removed') so it re-enters the inbox. Clearing
 * the assignment is handled by transitionMode (agent set iff mode='human').
 *
 * Scope (at most one of clientId / exceptClientId):
 *   - neither        → tenant-wide (the agent left the tenant entirely).
 *   - clientId       → only conversations of THAT client's workflows (the agent was
 *                      removed from one client; their conversations elsewhere untouched).
 *   - exceptClientId → conversations of every client EXCEPT that one (an admin demoted
 *                      to a member of one client loses access to all the others).
 *
 * A conversation belongs to a client as decided by THE owner resolver
 * (src/conversations/owner.ts). Best-effort per
 * conversation: a concurrent change on one row is swallowed so the sweep still
 * releases the rest. Returns how many were actually re-queued.
 */
export async function releaseAgentConversations(
  tenantId: string,
  agentUserId: string,
  opts: { clientId?: string; exceptClientId?: string } = {},
): Promise<number> {
  const params: unknown[] = [tenantId, agentUserId];
  let clientFilter = '';
  // Ownership comes from THE resolver (src/conversations/owner.ts).
  if (opts.clientId) {
    params.push(opts.clientId);
    clientFilter = `AND ${ownedBy('own', '$3')}`;
  } else if (opts.exceptClientId) {
    params.push(opts.exceptClientId);
    // Release everywhere the owner is NOT the kept client (incl. unresolved).
    clientFilter = `AND own.client_id IS DISTINCT FROM $3`;
  }

  const targets = await query<{ id: string }>(
    `SELECT c.id FROM conversations c ${ownerJoin('c')}
      WHERE c.tenant_id = $1 AND c.mode = 'human' AND c.assigned_agent_user_id = $2
      ${clientFilter}`,
    params,
  );

  let released = 0;
  for (const row of targets.rows) {
    try {
      const res = await transitionMode(tenantId, row.id, 'pending', {
        source: 'platform_rule',
        reasonCode: 'agent_removed',
        // The acting agent_user_id column is for the platform actor (null here); the
        // released agent's id is recorded in detail for traceability.
        detail: `released from agent ${agentUserId}`,
      });
      if (res.changed) released += 1;
    } catch {
      // Best-effort: a concurrent transition on this one row shouldn't abort the sweep.
    }
  }
  return released;
}

/*
 * ── H-2 inbox reads ─────────────────────────────────────────────────────────
 * The per-client Inbox. A conversation belongs to a client as THE owner resolver
 * (src/conversations/owner.ts) decides: its canonical workflow row, else its native
 * channel account — so an UNRESOLVED conversation (client-unassigned or never-synced
 * workflow, no native link) appears in NO inbox. Every read is tenant-scoped and
 * takes the clientId as a data-layer scope (the web layer authorizes access first).
 */

/**
 * saas-ES: the text a message shows TODAY in the Inbox list — «Mensaje eliminado» once it was deleted on
 * WhatsApp, else its latest edit (src/messaging/register.ts keeps the original text and records the change
 * in metadata.whatsapp_update; the legacy `message_update` rows mark `meta_revoked` / content 'revoked').
 * The thread applies the same rule in web/lib/inboxView.ts (whatsappChange) — keep the two in step.
 */
export const visibleMessageText = (a: string): string =>
  `CASE WHEN ${deletedOnWhatsappSql(a)} THEN 'Mensaje eliminado' ELSE ${latestTextSql(a)} END`;

/** A conversation as a row in the per-client inbox list. */
export interface InboxConversationRow {
  id: string;
  conversation_ref: string;
  n8n_workflow_id: string;
  mode: ConversationMode;
  assigned_agent_user_id: string | null;
  assigned_agent_name: string | null;
  workflow_name: string | null;
  last_message_text: string | null;
  last_message_sender: MessageSender | null;
  last_message_content_type: string | null;
  last_message_at: Date | null;
  /** The customer's last INBOUND message — drives the WhatsApp 24 h window chip. */
  last_user_message_at: Date | null;
  created_at: Date;
  /** When it last entered 'pending' (for the pending-age label); null if never. */
  pending_since: Date | null;
  /** ACTIVE iff the last customer message is within ACTIVITY_WINDOW_HOURS (SQL-computed). */
  active: boolean;
  /** The linked contact's display name + channel, when the conversation is attributed
   *  to one. Resolved by the CONTACT LATERAL below, which re-scopes the contact to the
   *  conversation's own client — `conversations.contact_id` is a plain FK with no
   *  client constraint, so a mislinked row must resolve to NULL rather than leak a
   *  name across clients. NULL for an unattributed conversation. */
  contact_name: string | null;
  contact_channel: string | null;
  /** JP-3: the contact's visible WhatsApp username (without "@"), or null. */
  contact_whatsapp_username: string | null;
  /**
   * How many times this person has actually been in — completed appointments.
   *
   * The queue draws it INSIDE the avatar disc (docs/ui-redesign-crm-inbox.md §3.1), so an
   * operator can tell a 14-visit regular from a brand-new lead before opening the thread.
   * 0 for an unattributed conversation, which is honest: we do not know who they are, so
   * we do not know that they have never been in.
   */
  contact_visit_count: number;
}

/**
 * The CONTACT lateral, shared by the inbox reads. `conversations.contact_id` is a
 * bare FK: nothing in the schema stops it pointing at a contact of ANOTHER client,
 * so every read re-scopes it by (tenant, client) exactly the way the appointments
 * repository does. A mislinked contact resolves to NULL — the row still renders, it
 * just falls back to the conversation identifier. `$client` is substituted with
 * whichever expression carries the client in the calling query.
 */
const contactLateral = (client: string): string => `
  SELECT ct.name AS contact_name,
         ct.channel AS contact_channel,
         ct.whatsapp_username AS contact_whatsapp_username,
         -- COMPLETED appointments — the number the queue prints in the avatar disc.
         --
         -- A correlated count rather than a grouped rollup, deliberately: this lateral
         -- already resolves ONE contact per conversation row, so the aggregate rides an
         -- index lookup that is happening anyway, and a queue page is tens of rows. The
         -- contacts LIST does the opposite (one grouped pass) because it pages 25 people
         -- at a time and cares about the whole matching set.
         --
         -- Scoped on client_id as well as contact_id: an appointment mislinked across
         -- clients must not inflate a count in another client's queue.
         COALESCE((
           SELECT count(*)
             FROM appointments ap
            WHERE ap.tenant_id = ct.tenant_id
              AND ap.contact_id = ct.id
              AND ap.client_id = ct.client_id
              AND ap.status = 'completed'
         ), 0)::int AS contact_visit_count
    FROM contacts ct
   WHERE ct.id = c.contact_id
     AND ct.tenant_id = c.tenant_id
     AND ct.client_id = ${client}`;

// Conversation ownership is decided ONLY by src/conversations/owner.ts (saas-2.1): the inbox
// reads join `ownerJoin('c')` and filter `own.client_id = <client>`; `own.workflow_name` is the
// canonical workflow's name (null for native threads).

/** A single conversation with its workflow + assigned-agent names, for the thread. */
export interface InboxConversationDetail extends ConversationRow {
  workflow_name: string | null;
  assigned_agent_name: string | null;
  /** Same client-scoped contact resolution as the list — see contactLateral. */
  contact_name: string | null;
  contact_channel: string | null;
  /** JP-3: the contact's visible WhatsApp username (without "@"), or null. */
  contact_whatsapp_username: string | null;
  contact_visit_count: number;
  /** The linked contact (conversations.contact_id) — nullable; returned by the SELECT c.*
   *  detail reads. Scoped by the canonical-workflow client, but the pointed-at contact is
   *  NOT guaranteed same-client, so a consumer must re-scope via getContactById(...,client). */
  contact_id: string | null;
}

/**
 * Resolve a conversation for the thread view — ONLY if it belongs to this client
 * (its canonical workflow is assigned there) and this tenant. Returns null
 * otherwise, so a direct-URL probe of another client's conversation → not-found.
 */
export async function getConversationForClient(
  tenantId: string,
  clientId: string,
  conversationId: string,
): Promise<InboxConversationDetail | null> {
  const r = await query<InboxConversationDetail>(
    `SELECT c.*, own.workflow_name, u.name AS assigned_agent_name,
            ct.contact_name, ct.contact_channel, ct.contact_whatsapp_username, ct.contact_visit_count
       FROM conversations c
       ${ownerJoin('c')}
       LEFT JOIN LATERAL (${contactLateral('$2')}) ct ON true
       LEFT JOIN "user" u ON u.id = c.assigned_agent_user_id
      WHERE c.tenant_id = $1 AND c.id = $3 AND ${ownedBy('own', '$2')}`,
    [tenantId, clientId, conversationId],
  );
  return r.rows[0] ?? null;
}

/*
 * ── H-6 per-workflow inbox reads ────────────────────────────────────────────
 * The Inbox is now a per-WORKFLOW section (H-6 consolidation). These mirror the
 * per-client reads but scope by n8n_workflow_id. Client-level reads remain for the
 * attention queue (pending+human across the client).
 */

/**
 * Is this workflow HANDOFF-ACTIVE? True iff it has a registered webhook (enabled or
 * not) OR any handoff_messages exist for its conversations. One cheap query — call
 * once per page load, never per row.
 */
export async function isWorkflowHandoffActive(
  tenantId: string,
  n8nWorkflowId: string,
): Promise<boolean> {
  const r = await query<{ active: boolean }>(
    `SELECT (
       EXISTS (SELECT 1 FROM handoff_webhooks w
                WHERE w.tenant_id = $1 AND w.n8n_workflow_id = $2)
       OR EXISTS (SELECT 1 FROM handoff_messages hm
                    JOIN conversations c ON c.id = hm.conversation_id
                   WHERE c.tenant_id = $1 AND c.n8n_workflow_id = $2)
     ) AS active`,
    [tenantId, n8nWorkflowId],
  );
  return r.rows[0]?.active ?? false;
}

/**
 * A workflow's conversations for the per-workflow inbox list, optionally filtered to
 * one mode. Same row shape + pending-first sort as the client list; scoped by
 * n8n_workflow_id AND gated by the owner resolver on `clientId` (the web layer also
 * authorizes the workflow under its client; the data layer no longer trusts that alone).
 */
export async function listConversationsForWorkflow(
  tenantId: string,
  clientId: string,
  n8nWorkflowId: string,
  opts: { mode?: ConversationMode } = {},
): Promise<InboxConversationRow[]> {
  // $3 = the activity window (hours); computed as a boolean in SQL so polling naturally
  // flips a card at the 24h boundary. null last_user_message_at ⇒ INACTIVE (COALESCE).
  // $4 = the client: the resolver gates every row (a workflow id is never trusted alone).
  const params: unknown[] = [tenantId, n8nWorkflowId, ACTIVITY_WINDOW_HOURS, clientId];
  let modeFilter = '';
  if (opts.mode) {
    params.push(opts.mode);
    modeFilter = `AND c.mode = $5`;
  }
  const r = await query<InboxConversationRow>(
    `SELECT
       c.id, c.conversation_ref, c.n8n_workflow_id, c.mode,
       c.assigned_agent_user_id, c.last_message_at, c.last_user_message_at, c.created_at,
       own.workflow_name,
       u.name AS assigned_agent_name,
       lm.text AS last_message_text,
       lm.sender AS last_message_sender,
       lm.content_type AS last_message_content_type,
       ps.pending_since,
       ct.contact_name, ct.contact_channel, ct.contact_visit_count,
       COALESCE(c.last_user_message_at >= now() - make_interval(hours => $3::int), false) AS active
     FROM conversations c
     ${ownerJoin('c')}
     LEFT JOIN LATERAL (${contactLateral('own.client_id')}) ct ON true
     LEFT JOIN "user" u ON u.id = c.assigned_agent_user_id
     LEFT JOIN LATERAL (
       SELECT ${visibleMessageText('hm')} AS text, sender, content_type
         FROM handoff_messages hm
        WHERE hm.conversation_id = c.id
        ORDER BY hm.occurred_at DESC, hm.id DESC
        LIMIT 1
     ) lm ON true
     LEFT JOIN LATERAL (
       SELECT created_at AS pending_since
         FROM conversation_mode_transitions t
        WHERE t.conversation_id = c.id AND t.to_mode = 'pending'
        ORDER BY t.created_at DESC
        LIMIT 1
     ) ps ON true
     WHERE c.tenant_id = $1 AND c.n8n_workflow_id = $2 AND ${ownedBy('own', '$4')} ${modeFilter}
     ORDER BY (c.mode = 'pending') DESC, c.last_message_at DESC NULLS LAST, c.created_at DESC`,
    params,
  );
  return r.rows;
}

/**
 * A CLIENT's unified inbox list (Phase 4A): every conversation the owner resolver
 * (src/conversations/owner.ts) assigns to `clientId` — via its canonical workflow or its
 * native channel account. Same row shape + pending-first sort as the per-workflow list,
 * and each row carries its `workflow_name`. Same gate (`own.client_id = $2`) as
 * getConversationForClient/countPendingForClient — so another client's conversation, or an
 * unresolved one, is excluded at the SQL layer. This is the LIVE/handoff
 * surface only (the conversations table); execution-derived turns are separate.
 */
export async function listConversationsForClient(
  tenantId: string,
  clientId: string,
): Promise<InboxConversationRow[]> {
  const r = await query<InboxConversationRow>(
    `SELECT
       c.id, c.conversation_ref, c.n8n_workflow_id, c.mode,
       c.assigned_agent_user_id, c.last_message_at, c.last_user_message_at, c.created_at,
       own.workflow_name,
       u.name AS assigned_agent_name,
       lm.text AS last_message_text,
       lm.sender AS last_message_sender,
       lm.content_type AS last_message_content_type,
       ps.pending_since,
       ct.contact_name, ct.contact_channel, ct.contact_visit_count,
       COALESCE(c.last_user_message_at >= now() - make_interval(hours => $3::int), false) AS active
     FROM conversations c
     ${ownerJoin('c')}
     LEFT JOIN LATERAL (${contactLateral('$2')}) ct ON true
     LEFT JOIN "user" u ON u.id = c.assigned_agent_user_id
     LEFT JOIN LATERAL (
       SELECT ${visibleMessageText('hm')} AS text, sender, content_type
         FROM handoff_messages hm
        WHERE hm.conversation_id = c.id
        ORDER BY hm.occurred_at DESC, hm.id DESC
        LIMIT 1
     ) lm ON true
     LEFT JOIN LATERAL (
       SELECT created_at AS pending_since
         FROM conversation_mode_transitions t
        WHERE t.conversation_id = c.id AND t.to_mode = 'pending'
        ORDER BY t.created_at DESC
        LIMIT 1
     ) ps ON true
     WHERE c.tenant_id = $1 AND ${ownedBy('own', '$2')}
     ORDER BY (c.mode = 'pending') DESC, c.last_message_at DESC NULLS LAST, c.created_at DESC`,
    [tenantId, clientId, ACTIVITY_WINDOW_HOURS],
  );
  return r.rows;
}

/** Latest escalation reason (reason_code + detail of the most recent bot→pending
 * transition) for the given conversations — ONE batched query for the visible pending
 * page only, never a per-card lateral. Returns a map keyed by conversation id. */
export interface EscalationReasonRow {
  conversation_id: string;
  reason_code: string | null;
  detail: string | null;
}
export async function getLatestEscalationReasons(
  tenantId: string,
  conversationIds: string[],
): Promise<Map<string, EscalationReasonRow>> {
  if (conversationIds.length === 0) return new Map();
  const r = await query<EscalationReasonRow>(
    `SELECT DISTINCT ON (conversation_id) conversation_id, reason_code, detail
       FROM conversation_mode_transitions
      WHERE tenant_id = $1 AND conversation_id = ANY($2::uuid[]) AND to_mode = 'pending'
      ORDER BY conversation_id, created_at DESC`,
    [tenantId, conversationIds],
  );
  return new Map(r.rows.map((row) => [row.conversation_id, row]));
}

/**
 * The live handoff conversation id for a (workflow, conversation_ref), or null if none
 * exists OR it is not owned by `clientId` (owner resolver). Lets the execution-detail
 * conversation link target the inbox drawer (?c=<id>) when the conversation is a live handoff
 * one, and fall back to the derived view otherwise.
 */
export async function getHandoffConversationIdByRef(
  tenantId: string,
  clientId: string,
  n8nWorkflowId: string,
  conversationRef: string,
): Promise<string | null> {
  const r = await query<{ id: string }>(
    `SELECT c.id FROM conversations c ${ownerJoin('c')}
      WHERE c.tenant_id = $1 AND c.n8n_workflow_id = $2 AND c.conversation_ref = $3
        AND ${ownedBy('own', '$4')}
      LIMIT 1`,
    [tenantId, n8nWorkflowId, conversationRef, clientId],
  );
  return r.rows[0]?.id ?? null;
}

/** A thread message with its sender agent's display name (for human_agent bubbles). */
export interface ThreadMessageRow extends HandoffMessageRow {
  agent_name: string | null;
}

/**
 * A conversation's messages oldest→newest for the thread view, each with the
 * sender agent's name joined (null unless sender='human_agent'). Tenant-scoped.
 */
export async function listThreadMessages(
  tenantId: string,
  conversationId: string,
): Promise<ThreadMessageRow[]> {
  const r = await query<ThreadMessageRow>(
    `SELECT hm.*, u.name AS agent_name
       FROM handoff_messages hm
       LEFT JOIN "user" u ON u.id = hm.agent_user_id
      WHERE hm.tenant_id = $1 AND hm.conversation_id = $2
      ORDER BY hm.occurred_at ASC, hm.id ASC`,
    [tenantId, conversationId],
  );
  return r.rows;
}

/**
 * A conversation's MODE TRANSITIONS, oldest→newest, with the acting agent's name.
 *
 * These are the thread's turning points — the bot escalating, a person taking over,
 * the conversation going back to the bot — and they have always been persisted; the
 * thread simply never read them. Rendered interleaved with the messages, they answer
 * "who was answering at this point?", which the bubbles alone cannot.
 *
 * Tenant-scoped. Bounded by conversation, so it is one small query per thread open —
 * the ~4s poll asks for it too, since a takeover by a colleague must appear live.
 */
export interface ModeTransitionRow {
  id: string;
  from_mode: ConversationMode;
  to_mode: ConversationMode;
  source: TransitionSource;
  agent_name: string | null;
  reason_code: string | null;
  /** JP-2: the auto-return sweep stores the threshold (minutes) here, so the thread can say
   *  "tras 1 h sin atención". Null for most transitions. */
  detail: string | null;
  created_at: Date;
}
export async function listModeTransitions(
  tenantId: string,
  conversationId: string,
): Promise<ModeTransitionRow[]> {
  const r = await query<ModeTransitionRow>(
    `SELECT t.id, t.from_mode, t.to_mode, t.source, t.reason_code, t.detail, t.created_at,
            u.name AS agent_name
       FROM conversation_mode_transitions t
       LEFT JOIN "user" u ON u.id = t.agent_user_id
      WHERE t.tenant_id = $1 AND t.conversation_id = $2
      ORDER BY t.created_at ASC, t.id ASC`,
    [tenantId, conversationId],
  );
  return r.rows;
}

/**
 * PHASE 2 §1 — the "Escalados" audit list. Every escalation (each bot→pending transition) for a
 * client, open and past, reconstructed from conversation_mode_transitions with NO data loss:
 *  - escalated_at + reason/detail (why),
 *  - the NEXT transition decides the outcome and who handled it:
 *      • to 'human'                         → 'taken' (handled_by = the agent who took it),
 *      • to 'bot' by platform_rule/auto_return → 'auto_return' (nobody attended it in time),
 *      • to 'bot' by an agent                 → 'dismissed' (a person returned it without taking),
 *      • no later transition (still pending)  → 'pending' (still open),
 *  - wait_seconds = how long the customer waited (until it left 'pending', or until now if open).
 * Client scope is the canonical workflow's client, exactly like the other inbox reads. Filterable by
 * date range, outcome and the person who handled it.
 */
export interface ClientEscalationRow {
  id: string;
  conversation_id: string;
  escalated_at: Date;
  reason_code: string | null;
  detail: string | null;
  outcome: 'taken' | 'dismissed' | 'auto_return' | 'pending';
  resolved_at: Date | null;
  wait_seconds: number;
  handled_by_user_id: string | null;
  handled_by_name: string | null;
  contact_name: string | null;
  contact_whatsapp_username: string | null;
  contact_channel: string | null;
  workflow_name: string | null;
  current_mode: ConversationMode;
}

export interface ClientEscalationFilters {
  fromIso?: string;
  toIso?: string;
  outcome?: ClientEscalationRow['outcome'] | null;
  handledByUserId?: string | null;
}

export async function listClientEscalations(
  tenantId: string,
  clientId: string,
  filters: ClientEscalationFilters = {},
): Promise<ClientEscalationRow[]> {
  const from = filters.fromIso ?? '1970-01-01T00:00:00Z';
  const to = filters.toIso ?? '2999-01-01T00:00:00Z';
  const r = await query<ClientEscalationRow>(
    `SELECT * FROM (
       SELECT e.id, e.conversation_id, e.created_at AS escalated_at, e.reason_code, e.detail,
              CASE
                WHEN n.to_mode IS NULL THEN 'pending'
                WHEN n.to_mode = 'human' THEN 'taken'
                WHEN n.to_mode = 'bot' AND n.source = 'platform_rule' AND n.reason_code = 'auto_return' THEN 'auto_return'
                WHEN n.to_mode = 'bot' THEN 'dismissed'
                ELSE 'pending'
              END AS outcome,
              n.created_at AS resolved_at,
              EXTRACT(EPOCH FROM (COALESCE(n.created_at, now()) - e.created_at))::bigint AS wait_seconds,
              n.agent_user_id AS handled_by_user_id, nu.name AS handled_by_name,
              ct.contact_name, ct.contact_whatsapp_username, ct.contact_channel,
              own.workflow_name, c.mode AS current_mode
         FROM conversation_mode_transitions e
         JOIN conversations c ON c.id = e.conversation_id AND c.tenant_id = e.tenant_id
         ${ownerJoin('c')}
         LEFT JOIN LATERAL (${contactLateral('own.client_id')}) ct ON true
         LEFT JOIN LATERAL (
           SELECT t.to_mode, t.source, t.reason_code, t.created_at, t.agent_user_id
             FROM conversation_mode_transitions t
            WHERE t.tenant_id = e.tenant_id AND t.conversation_id = e.conversation_id AND t.created_at > e.created_at
            ORDER BY t.created_at ASC, t.id ASC
            LIMIT 1
         ) n ON true
         LEFT JOIN "user" nu ON nu.id = n.agent_user_id
        WHERE e.tenant_id = $1 AND e.to_mode = 'pending' AND ${ownedBy('own', '$2')}
          AND e.created_at >= $3::timestamptz AND e.created_at < $4::timestamptz
     ) x
      WHERE ($5::text IS NULL OR x.outcome = $5)
        AND ($6::text IS NULL OR x.handled_by_user_id = $6)
      ORDER BY x.escalated_at DESC
      LIMIT 1000`,
    [tenantId, clientId, from, to, filters.outcome ?? null, filters.handledByUserId ?? null],
  );
  return r.rows;
}

/** The distinct people who have handled (taken or dismissed) this client's escalations — the options
 *  for the "por persona" filter on the Escalados view. */
export async function listEscalationHandlers(
  tenantId: string,
  clientId: string,
): Promise<Array<{ user_id: string; name: string | null }>> {
  const r = await query<{ user_id: string; name: string | null }>(
    `SELECT DISTINCT t.agent_user_id AS user_id, u.name
       FROM conversation_mode_transitions t
       JOIN conversations c ON c.id = t.conversation_id AND c.tenant_id = t.tenant_id
       ${ownerJoin('c')}
       LEFT JOIN "user" u ON u.id = t.agent_user_id
      WHERE t.tenant_id = $1 AND t.agent_user_id IS NOT NULL AND ${ownedBy('own', '$2')}
      ORDER BY u.name NULLS LAST`,
    [tenantId, clientId],
  );
  return r.rows;
}

/** How many of this client's conversations are 'pending' — the small static
 * "N pending across workflows" stat on the client overview (H-7; no attention surface). */
export async function countPendingForClient(tenantId: string, clientId: string): Promise<number> {
  const r = await query<{ count: number }>(
    `SELECT count(*)::int AS count
       FROM conversations c
       ${ownerJoin('c')}
      WHERE c.tenant_id = $1 AND c.mode = 'pending' AND ${ownedBy('own', '$2')}`,
    [tenantId, clientId],
  );
  return r.rows[0]?.count ?? 0;
}

/**
 * SCHEDULING EVENTS that happened INSIDE a conversation.
 *
 * The thread already interleaves mode transitions ("Santiago entró al chat"). The
 * redesign (docs/ui-redesign-crm-inbox.md §3.3) adds the other kind of turning point a
 * reader needs in a booking thread: the appointment the conversation actually produced —
 * "REAGENDADA POR EL BOT · Keratina movida a vie 7 ago, 4:00 PM con Paola · Ver en
 * agenda ↗".
 *
 * NO NEW TABLE. `appointments.source_conversation_id` has always recorded which
 * conversation booked an appointment, and `appointment_events` has always recorded what
 * then happened to it. The thread simply never read across that link. This is the read.
 *
 * The event carries a SNAPSHOT of the appointment as it is now (service, time, staff)
 * rather than as it was at the event: the strip's job is "click here to see the booking
 * this thread produced", and a historical time would send the reader to an appointment
 * that no longer matches the words beside the link. `detail` keeps whatever the writer
 * recorded, for the events that need it.
 *
 * Client-scoped on the APPOINTMENT, not just the conversation: a mislinked
 * cross-client appointment can never surface in another client's thread.
 */
export type ConversationSchedulingEventType = string;

export interface ConversationSchedulingEventRow {
  id: string;
  appointment_id: string;
  event_type: ConversationSchedulingEventType;
  /** The raw appointment_events.actor_type (either bot value, agent, public, system); web/lib/inboxData.ts
   *  turns both bot values into 'bot' (saas-3.2). */
  actor_type: string;
  actor_name: string | null;
  detail: unknown;
  created_at: Date;
  /** The appointment as it stands now. */
  service_name: string | null;
  start_at: Date;
  staff_name: string | null;
  status: string;
  public_reference: string | null;
}

export async function listConversationSchedulingEvents(
  tenantId: string,
  clientId: string,
  conversationId: string,
): Promise<ConversationSchedulingEventRow[]> {
  const r = await query<ConversationSchedulingEventRow>(
    `SELECT e.id,
            e.appointment_id,
            e.event_type,
            e.actor_type,
            u.name AS actor_name,
            e.detail,
            e.created_at,
            a.service_name_snapshot AS service_name,
            a.start_at,
            s.name AS staff_name,
            a.status,
            a.public_reference
       FROM appointment_events e
       JOIN appointments a
         ON a.id = e.appointment_id
        AND a.tenant_id = e.tenant_id
        -- BOTH scopes on the appointment: the conversation link alone would let a
        -- cross-client mislink surface in the wrong thread.
        AND a.client_id = $2
        AND a.source_conversation_id = $3
       LEFT JOIN staff s ON s.id = a.staff_id AND s.tenant_id = e.tenant_id
       LEFT JOIN "user" u ON u.id = e.actor_user_id
      WHERE e.tenant_id = $1
      ORDER BY e.created_at ASC, e.id ASC`,
    [tenantId, clientId, conversationId],
  );
  return r.rows;
}
