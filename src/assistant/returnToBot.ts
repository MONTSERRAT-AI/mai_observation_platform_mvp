import type { PoolClient } from 'pg';
import { linkedThreadKind } from '../db/repositories/inboxChannels.js';
import { assistantRoutingFor } from './bridge.js';

/**
 * saas-B — WHO ANSWERS a Meta-linked conversation handed back to the bot, besides the native-assistant
 * prototype (src/nativeAssistant/handoff.ts, its own gate, unchanged).
 *
 * The Inbox «Devolver al bot» refused every conversation linked to a Meta connection unless the
 * prototype pilot was on for it. Two kinds of linked conversation have a bot without that pilot:
 *
 *  - a thread in a client's n8n WORKFLOW namespace (the connection's `thread_namespace`, e.g.
 *    Gallery's, linked since #219): n8n or the engine answers it, per the client's switch, exactly
 *    as before #219 linked it — such a thread was always returnable;
 *  - a thread in the connection's own `inbox-channel:<id>` namespace whose owner client is on «mai»
 *    with an engine that can answer it (src/assistant/bridge.ts: routing.relay).
 *
 * Anything else (own namespace with the client on n8n/shadow or «mai» without an engine, or a link to
 * any other namespace) has no bot, so the return stays refused. Never throws for a read failure of the switch (the routing reads as n8n).
 */
export async function linkedConversationHasBot(tenantId: string, clientId: string, conversationId: string): Promise<boolean> {
  const thread = await linkedThreadKind(tenantId, clientId, conversationId);
  if (!thread || thread.kind === 'other') return false;
  if (thread.kind === 'workflow') return true;
  const routing = await assistantRoutingFor(tenantId, thread.namespace, thread.conversationRef);
  return routing.relay && routing.clientId === clientId;
}

/**
 * The same decision inside transitionMode's transaction (the click may race a switch change): a
 * SHARED hold on the switch's per-client lock (src/assistant/switch.ts takes it exclusively), so a
 * concurrent mode change waits until this return commits, or this return reads its result.
 */
export async function linkedConversationHasBotLocked(db: PoolClient, tenantId: string, clientId: string, conversationId: string): Promise<boolean> {
  await db.query(`SELECT pg_advisory_xact_lock_shared(hashtextextended('client_assistant_settings:' || $1, 0))`, [clientId]);
  return linkedConversationHasBot(tenantId, clientId, conversationId);
}
