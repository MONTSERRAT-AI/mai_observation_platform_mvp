import { query } from '../db/client.js';
import { logger } from '../logger.js';
import { ownerJoin, resolveNamespaceOwner } from '../conversations/owner.js';
import { DEFAULT_ASSISTANT_MODE, engineAvailability, isAssistantMode, shadowAvailability, type AssistantMode } from './mode.js';
import { claimN8nAnsweredTap, linkReminderTap, recordNativeReminderTap, type LinkedReminderTap, type NativeReminderTap } from './reminderTaps.js';
import { enqueueInbound } from '../engine/queue.js';
import { inboundOpensTurn } from '../engine/rules.js';
import { raiseAlertSafely } from '../alerts/store.js';

/**
 * saas-2.6 — THE N8N BRIDGE («retransmisor mudo», design saas-1 §5.3).
 *
 * While a client is on 'mai' but its messages still arrive through n8n, n8n keeps registering every
 * message in MAI exactly as today, and every answer MAI gives to n8n's «who is answering?» questions
 * says the conversation is not the bot's. Gallery's workflow asks four times, and each one treats
 * any value other than 'bot' as «do not reply»:
 *   ① POST /api/handoff/v1/messages → `conversation.mode || "bot"` must equal 'bot' («IF gate»);
 *   ② GET  /api/handoff/v1/mode     → `mode || "bot"` must equal 'bot' («IF re-check», after 7 s);
 *   ③ GET  /api/handoff/v1/mode     → `mode === 'bot'` («Conserva control bot?», right before sending);
 *   +  GET  /api/handoff/v1/context  → `mode === 'bot'` («Contexto listo para bot?», before the agent).
 * The bridge answers BRIDGE_MODE ('human') to all of them, so runs already in progress also stop at
 * their next check. 'human' is a value every consumer of the handoff contract already knows; an
 * empty or missing mode would read as 'bot' in checks ① and ②.
 *
 * saas-3.4-0 — one path sends with NO check: the reminder's «Confirmo» (/confirm → 200 → fixed text).
 * While the bridge is active, /confirm defers the tap to the engine and answers 202 instead
 * (src/assistant/reminderTaps.ts), so n8n takes its other branch, which stops at check ①.
 *
 * What the bridge never does: write the conversation's real mode (the Inbox keeps showing it), write
 * to n8n or Meta, or change what gets registered.
 *
 * It is active only when ALL hold — otherwise MAI answers n8n exactly as before:
 *   - the conversation's owner (src/conversations/owner.ts) is one client, unambiguously;
 *   - that client's stored switch is 'mai';
 *   - the engine is available for that client (src/assistant/mode.ts). A stored 'mai' without an
 *     engine — only possible by writing the table by hand — is logged and ignored, so n8n answers.
 * Fail-safe: if the routing cannot be read, n8n answers (the engine of piece 3.4 must cancel its turn
 * when it cannot read the switch — rule R5 — so exactly one of them answers).
 */

export const BRIDGE_MODE = 'human' as const;

export interface AssistantRouting {
  /** The owner client, or null when the conversation has none / an ambiguous one. */
  clientId: string | null;
  /** The owner's stored switch ('n8n' when unknown). */
  mode: AssistantMode;
  /** True → answer n8n «not bot». */
  relay: boolean;
  /**
   * saas-S: true → the owner is on 'shadow' (unambiguous, and allowed by shadowAvailability). n8n
   * keeps answering exactly as before (relay stays false); the hook queues a draft turn. Absent when
   * the client is not on shadow.
   */
  shadow?: true;
}

const N8N_ANSWERS = (clientId: string | null, mode: AssistantMode = DEFAULT_ASSISTANT_MODE): AssistantRouting => ({ clientId, mode, relay: false });

// Per-process counters (reset on restart; a health signal). On globalThis because the web routes
// load this module through the @worker alias, a separate module instance from src/ imports.
const COUNTERS_KEY = Symbol.for('mai.assistantBridge.counters');
const counters: { relayed: number; readFailures: number } =
  ((globalThis as Record<symbol, unknown>)[COUNTERS_KEY] as { relayed: number; readFailures: number } | undefined)
  ?? ((globalThis as Record<symbol, unknown>)[COUNTERS_KEY] = { relayed: 0, readFailures: 0 }) as { relayed: number; readFailures: number };
export function getBridgeCounters(): { relayed: number; readFailures: number } {
  return { ...counters };
}

/** Who answers the conversation (tenant, thread namespace, ref). Never throws. */
export async function assistantRoutingFor(tenantId: string, threadNamespace: string, conversationRef: string): Promise<AssistantRouting> {
  try {
    const r = await query<{ client_id: string | null; ambiguous: boolean; mode: string | null }>(
      `SELECT own.client_id, own.ambiguous, s.mode
         FROM conversations c ${ownerJoin('c')}
         LEFT JOIN client_assistant_settings s ON s.tenant_id = c.tenant_id AND s.client_id = own.client_id
        WHERE c.tenant_id = $1 AND c.n8n_workflow_id = $2 AND c.conversation_ref = $3`,
      [tenantId, threadNamespace, conversationRef]);
    // No conversation yet (e.g. a mode check before the first push): the client that WOULD own it.
    return decide(tenantId, r.rows[0] ?? await namespaceRow(tenantId, threadNamespace));
  } catch (err) {
    return readFailed(tenantId, err);
  }
}

/**
 * saas-3.4-0 — who answers the conversations of a thread namespace, for a call that names no
 * conversation: n8n's «Confirmar cita (recordatorio)» (POST /appointments/:id/confirm carries only
 * the X-Workflow-Ref). The owner a NEW conversation of the namespace would get — the same resolver,
 * so for an n8n workflow it is the same client every conversation of it resolves to. Never throws;
 * unreadable → n8n answers.
 */
export async function assistantRoutingForNamespace(tenantId: string, threadNamespace: string): Promise<AssistantRouting> {
  try {
    return decide(tenantId, await namespaceRow(tenantId, threadNamespace));
  } catch (err) {
    return readFailed(tenantId, err);
  }
}

async function namespaceRow(tenantId: string, threadNamespace: string): Promise<{ client_id: string | null; ambiguous: boolean; mode: string | null }> {
  const owner = await resolveNamespaceOwner(tenantId, threadNamespace);
  const s = owner.clientId
    ? (await query<{ mode: string }>(`SELECT mode FROM client_assistant_settings WHERE tenant_id=$1 AND client_id=$2`, [tenantId, owner.clientId])).rows[0]
    : undefined;
  return { client_id: owner.clientId, ambiguous: owner.ambiguous, mode: s?.mode ?? null };
}

function readFailed(tenantId: string, err: unknown): AssistantRouting {
  counters.readFailures += 1;
  logger.warn({ event: 'assistant_routing_read_failed', tenantId, err: String(err) }, 'assistant switch unreadable — n8n answers');
  return N8N_ANSWERS(null);
}

function decide(tenantId: string, row: { client_id: string | null; ambiguous: boolean; mode: string | null }): AssistantRouting {
  const mode: AssistantMode = isAssistantMode(row.mode) ? row.mode : DEFAULT_ASSISTANT_MODE;
  if (!row.client_id || row.ambiguous) return N8N_ANSWERS(row.client_id, mode);
  if (mode === 'shadow') {
    // saas-S: n8n answers as always; the engine only drafts. A stored 'shadow' for a client that is
    // not on the shadow list (only by writing the table by hand) drafts nothing.
    if (shadowAvailability(row.client_id).available) return { ...N8N_ANSWERS(row.client_id, mode), shadow: true };
    logger.warn({ event: 'assistant_mode_shadow_not_allowed', tenantId, clientId: row.client_id }, 'client stored on shadow but not on the shadow list — no drafts');
    return N8N_ANSWERS(row.client_id, mode);
  }
  if (mode !== 'mai') return N8N_ANSWERS(row.client_id, mode);
  const engine = engineAvailability(row.client_id);
  if (!engine.available) {
    logger.error({ event: 'assistant_mode_mai_without_engine', tenantId, clientId: row.client_id, code: engine.code },
      'client stored on mai but no engine can answer it — n8n keeps answering');
    return N8N_ANSWERS(row.client_id, mode);
  }
  counters.relayed += 1;
  return { clientId: row.client_id, mode, relay: true };
}

/** The mode n8n is told: the real one, or BRIDGE_MODE while the bridge is active. */
export function bridgedMode<M extends string>(realMode: M, routing: Pick<AssistantRouting, 'relay'>): M | typeof BRIDGE_MODE {
  return routing.relay ? BRIDGE_MODE : realMode;
}

/**
 * GET /context while the bridge is active: the same answer MAI gives for a conversation a person is
 * handling (mode not 'bot', so no history), which every check of the workflow reads as «stop».
 */
export function bridgedContext<C extends { mode: string; messages: unknown[]; truncated: boolean }>(context: C, routing: Pick<AssistantRouting, 'relay'>): C {
  return routing.relay ? { ...context, mode: BRIDGE_MODE, messages: [], truncated: false } : context;
}

// ── the engine hook (piece 3.4) ─────────────────────────────────────────────────────────────────

export interface InboundRegisteredEvent {
  tenantId: string;
  conversationId: string;
  messageId: string;
  sender: 'user' | 'bot';
  contentType: string;
  deduped: boolean;
  routing: AssistantRouting;
  /** When the message was registered (the 7-second wait runs from here). Default: now. */
  registeredAt?: Date;
  /** saas-B: a reminder button tap that came through the NATIVE entry (registered as its label text,
   *  like n8n registers taps; the payload's action and appointment travel here). */
  reminderTap?: NativeReminderTap | null;
}

export type EngineHookResult =
  /** saas-3.4a: the engine's waiting turn was opened (or pushed to 7 s after this message — R1). */
  | { triggered: true; turnId: string; extended: boolean; reminderTap?: LinkedReminderTap }
  /** saas-S: a shadow (draft) turn was opened or extended. */
  | { triggered: true; turnId: string; extended: boolean; shadow: true }
  /** saas-S: the shadow turn could not be queued — logged only: n8n answers anyway, Gallery sees nothing. */
  | { triggered: false; reason: 'shadow_enqueue_failed'; code: string }
  | { triggered: false; reason: 'not_on_mai' | 'duplicate' | 'not_customer_text' }
  /** saas-3.4-0: a reminder «Confirmo» that n8n already confirmed AND answered (src/assistant/
   *  reminderTaps.ts, claimN8nAnsweredTap). The engine must not answer it too. */
  | { triggered: false; reason: 'answered_by_n8n'; reminderTap: LinkedReminderTap }
  /** The turn could not be queued (alert raised): n8n is silent for this client, so a person must look. */
  | { triggered: false; reason: 'enqueue_failed'; code: string; reminderTap?: LinkedReminderTap };

/**
 * Called once after every registration (n8n route and native entry, via registerInboundMessage).
 * saas-3.4a: this is where the engine's turn is queued (src/engine/queue.ts enqueueInbound):
 *   - only while the bridge is active for the conversation's owner (client on 'mai', engine
 *     available — never in production, src/assistant/mode.ts);
 *   - R9: a repeated wamid opens nothing and does not move the wait;
 *   - R10: only a customer TEXT opens or extends a turn (media, buttons, the bot's own messages: no);
 *   - a reminder «Confirmo» n8n already answered (answered_by_n8n) opens nothing;
 *   - a deferred reminder tap (reminderTap) opens the turn like any text; the engine (3.4b) confirms
 *     and answers per planReminderTap.
 *   - saas-B: a reminder button tap from the NATIVE entry arrives registered as its label text (the
 *     shape n8n registers taps in), with `event.reminderTap`; it is recorded already linked and opens
 *     the turn the same way. «Reprogramar» (change) is handed over too, with its appointment.
 * Never throws: a failure to queue is logged and alerted (the customer would otherwise get no answer).
 *
 * saas-S — a client on 'shadow': the same R9/R10 rule opens a SHADOW turn (kind 'shadow', output
 * 'draft'). Nothing else: no reminder-tap link or claim (those belong to the bridge, and n8n still
 * answers every tap), no alert on failure (only a log — n8n answers anyway, and nothing may reach the
 * client's alert recipients).
 */
export async function afterInboundRegistered(event: InboundRegisteredEvent): Promise<EngineHookResult> {
  if (event.routing.shadow && event.routing.clientId && !event.routing.relay) return queueShadow(event, event.routing.clientId);
  if (!event.routing.relay || !event.routing.clientId) return { triggered: false, reason: 'not_on_mai' };
  const opens = inboundOpensTurn(event);
  if (!opens.open) return { triggered: false, reason: opens.reason };
  // The only other writes here (never throw): a NATIVE reminder tap is recorded already linked to its
  // message (saas-B: n8n never saw it, so nothing to claim); otherwise linking a deferred n8n tap to
  // its registration, or — when there is none — claiming a «Confirmo» n8n already answered, so the
  // engine stays silent.
  const reminderTap = event.reminderTap
    ? await recordNativeReminderTap(event.tenantId, event.routing.clientId, event.conversationId, event.messageId, event.reminderTap)
    : await linkReminderTap(event.tenantId, event.conversationId, event.messageId);
  if (!reminderTap && !event.reminderTap) {
    const answered = await claimN8nAnsweredTap(event.tenantId, event.routing.clientId, event.conversationId, event.messageId);
    if (answered) return { triggered: false, reason: 'answered_by_n8n', reminderTap: answered };
  }
  const tap = reminderTap ? { reminderTap } : {};
  try {
    const r = await enqueueInbound({
      tenantId: event.tenantId, clientId: event.routing.clientId, conversationId: event.conversationId, messageId: event.messageId,
      registeredAt: event.registeredAt ?? new Date(), kind: 'live', outputMode: 'send',
    });
    if (r.ok) return { triggered: true, turnId: r.turnId, extended: r.extended, ...tap };
    return await enqueueFailed(event, r.code, tap);
  } catch (err) {
    return enqueueFailed(event, 'error', tap, err);
  }
}

async function queueShadow(event: InboundRegisteredEvent, clientId: string): Promise<EngineHookResult> {
  const opens = inboundOpensTurn(event);
  if (!opens.open) return { triggered: false, reason: opens.reason };
  try {
    const r = await enqueueInbound({
      tenantId: event.tenantId, clientId, conversationId: event.conversationId, messageId: event.messageId,
      registeredAt: event.registeredAt ?? new Date(), kind: 'shadow', outputMode: 'draft',
    });
    if (r.ok) return { triggered: true, turnId: r.turnId, extended: r.extended, shadow: true };
    logger.warn({ event: 'engine_shadow_enqueue_failed', tenantId: event.tenantId, clientId, conversationId: event.conversationId, code: r.code }, 'shadow turn not queued');
    return { triggered: false, reason: 'shadow_enqueue_failed', code: r.code };
  } catch (err) {
    logger.warn({ event: 'engine_shadow_enqueue_failed', tenantId: event.tenantId, clientId, conversationId: event.conversationId, code: 'error',
      err: err instanceof Error ? err.message : undefined }, 'shadow turn not queued');
    return { triggered: false, reason: 'shadow_enqueue_failed', code: 'error' };
  }
}

async function enqueueFailed(event: InboundRegisteredEvent, code: string, tap: { reminderTap?: LinkedReminderTap }, err?: unknown): Promise<EngineHookResult> {
  logger.error({ event: 'engine_enqueue_failed', tenantId: event.tenantId, clientId: event.routing.clientId, conversationId: event.conversationId, code,
    err: err instanceof Error ? err.message : undefined }, 'engine turn could not be queued');
  await raiseAlertSafely({ kind: 'turn_failed', tenantId: event.tenantId, clientId: event.routing.clientId, subjectRef: `${event.routing.clientId}:enqueue`, detail: { code: `enqueue_${code}` } });
  return { triggered: false, reason: 'enqueue_failed', code, ...tap };
}
