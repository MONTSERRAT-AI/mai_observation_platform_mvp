import { withTransaction } from '../db/client.js';
import { getAssistantMode, type AssistantMode } from '../assistant/mode.js';
import {
  associateChannelConversation,
  findThreadNamespaceChannel,
  getConversationChannel,
  linkedThreadKind,
} from '../db/repositories/inboxChannels.js';
import { logger } from '../logger.js';
import { metaRecipient } from './recipient.js';
import type { ConversationChannel } from './types.js';

/**
 * saas-4A-2 — WHICH WAY A HUMAN REPLY FROM THE INBOX LEAVES. One rule, used by the text send, its
 * retry, the template selector and the thread header (so the composer shows the same window state
 * the send will enforce):
 *
 *   own thread  — the connection's own `inbox-channel:<id>` namespace (native entry, coexistence):
 *                 direct to Meta, whatever the switch says. Such a thread has no n8n webhook.
 *   «mai»       — the client's switch says MAI answers:
 *                   · the thread is already linked to a connection → direct;
 *                   · not linked, but the client has exactly ONE connected WhatsApp connection whose
 *                     `thread_namespace` is this thread's n8n workflow, and the thread's
 *                     conversation_ref is a phone or a BSUID (the #219 rule) → linked on send, then
 *                     direct;
 *                   · otherwise → the n8n webhook, as today.
 *   n8n/shadow  — n8n answers: the n8n webhook, as today, EVEN IF the thread is linked to a connection.
 *                 (Before 4A-2 a linked thread went direct whatever the switch said — since #219 that
 *                 includes Gallery's workflow threads once its connection exists.)
 *
 * Text through the direct route is sent only inside the 24 h window (src/inboxChannels/policy.ts);
 * outside it the send is refused and the template selector is offered. The n8n route is unchanged:
 * the webhook decides, and n8n has never checked the window.
 */

export type ReplyRoute = 'direct' | 'workflow';
export type ReplyRouteReason =
  | 'own_thread'
  | 'mai_linked'
  | 'mai_link_on_send'
  | 'mai_without_connection'
  | 'n8n_answers';

export interface ReplyRouteDecision {
  route: ReplyRoute;
  reason: ReplyRouteReason;
  /** Link the thread to the connection before sending (only with reason 'mai_link_on_send'). */
  link: boolean;
}

/** The rule itself. Pure. */
export function decideReplyRoute(input: { mode: AssistantMode; thread: 'own' | 'workflow' | 'other' | null; linkable: boolean }): ReplyRouteDecision {
  if (input.thread === 'own') return { route: 'direct', reason: 'own_thread', link: false };
  if (input.mode === 'mai') {
    if (input.thread) return { route: 'direct', reason: 'mai_linked', link: false };
    if (input.linkable) return { route: 'direct', reason: 'mai_link_on_send', link: true };
    return { route: 'workflow', reason: 'mai_without_connection', link: false };
  }
  return { route: 'workflow', reason: 'n8n_answers', link: false };
}

export interface ReplyThread {
  id: string;
  n8n_workflow_id: string;
  conversation_ref: string;
}

export interface ResolvedReplyRoute extends ReplyRouteDecision {
  mode: AssistantMode;
  /** The channel the direct route sends through: the linked one, or the one a link-on-send will use. */
  channel: ConversationChannel | null;
  /** The address a link-on-send stores (phone digits or the BSUID). */
  recipient: string | null;
}

/** Reads what the rule needs. Read-only: safe for the thread header. */
export async function resolveReplyRoute(tenantId: string, clientId: string, conv: ReplyThread): Promise<ResolvedReplyRoute> {
  const [mode, thread, linked] = await Promise.all([
    getAssistantMode(tenantId, clientId),
    linkedThreadKind(tenantId, clientId, conv.id),
    getConversationChannel(tenantId, clientId, conv.id),
  ]);
  let candidate: ConversationChannel | null = null;
  let recipient: string | null = null;
  if (!thread && mode === 'mai') {
    candidate = await findThreadNamespaceChannel(tenantId, clientId, conv.n8n_workflow_id);
    recipient = metaRecipient(conv.conversation_ref)?.value ?? null;
  }
  const decision = decideReplyRoute({ mode, thread: thread?.kind ?? null, linkable: Boolean(candidate && recipient) });
  return {
    ...decision,
    mode,
    channel: decision.route === 'direct' ? (decision.link ? candidate : linked) : linked,
    recipient: decision.link ? recipient : null,
  };
}

export type EnsuredReplyRoute =
  | (ResolvedReplyRoute & { ok: true })
  | (ResolvedReplyRoute & { ok: false; code: 'link_failed'; error: string });

/**
 * The route for a SEND: resolves it and, on 'mai_link_on_send', links the thread to the connection
 * first (the same link the native entry would write; refused if the address already belongs to
 * another thread of that connection). A failed link never falls back to n8n silently.
 */
export async function ensureReplyRoute(tenantId: string, clientId: string, conv: ReplyThread): Promise<EnsuredReplyRoute> {
  const r = await resolveReplyRoute(tenantId, clientId, conv);
  countReply(r.reason);
  if (!r.link || !r.channel || !r.recipient) return { ...r, ok: true };
  const channel = r.channel;
  const recipient = r.recipient;
  let linked = false;
  try {
    linked = await withTransaction((db) =>
      associateChannelConversation(db, { tenantId, clientId, accountId: channel.accountId, conversationId: conv.id, recipientAddress: recipient }),
    );
  } catch (err) {
    logger.warn({ event: 'human_reply_link_failed', conversationId: conv.id, err: err instanceof Error ? err.name : 'unknown' }, 'could not link the thread to its connection');
  }
  if (!linked) {
    countReply('link_failed');
    return {
      ...r,
      ok: false,
      code: 'link_failed',
      error: 'No pudimos enlazar esta conversación con la conexión de WhatsApp: ese cliente ya tiene otro hilo en esa cuenta. No se envió; avisa al equipo de MAI.',
    };
  }
  logger.info({ event: 'human_reply_linked', conversationId: conv.id, accountId: channel.accountId }, 'thread linked to its connection on send');
  return { ...r, ok: true };
}

// ── counters (process memory, like the native entry's): what MAI looks at with the logs ──────────────

type Counted = ReplyRouteReason | 'link_failed' | 'send_failed_direct' | 'send_failed_workflow';
const KEY = Symbol.for('mai.humanReply.counters');
const shared = globalThis as unknown as Record<symbol, Partial<Record<Counted, number>> | undefined>;

export function countReply(what: Counted): void {
  const c = (shared[KEY] ??= {});
  c[what] = (c[what] ?? 0) + 1;
}

export function humanReplyCounters(): Partial<Record<Counted, number>> {
  return { ...(shared[KEY] ?? {}) };
}
