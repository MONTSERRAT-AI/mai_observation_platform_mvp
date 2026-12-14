import { query } from '../db/client.js';
import { coreOf } from '../agentProfile/registry.js';
import type { HandoffNoticeContext } from '../agentProfile/core/v1.js';
import { DEFAULT_HANDOFF_NOTICE } from '../agentProfile/core/v1.js';
import { parseProfilePayload } from '../agentProfile/schema.js';
import { getPublishedProfile } from '../agentProfile/versions.js';

/**
 * saas-3.6 — THE HANDOFF NOTICE (no silent handoff). Whenever the engine hands a conversation to a
 * person — the bot's escalar_a_humano, or the engine's own rules (D1 late, D2 technical error, D12
 * usage cap) — it first tells the customer, in one short message, that a person will continue; then
 * the turn ends. Never when a person is already handling the conversation (src/engine/queue.ts
 * prepareHandoffNotice checks the mode is exactly 'pending').
 *
 * The text: the client's published configuration (`handoff_message`), else the default of the core
 * that configuration was published against. Without a readable configuration, the core@1 default.
 * core@2 also greets when this is the bot's first reply in the conversation and apologizes for a
 * complaint (`handoffNoticeContext`, operator 2026-12-14); core@1 ignores the context.
 */
export async function resolveHandoffNotice(tenantId: string, clientId: string, ctx?: HandoffNoticeContext): Promise<string> {
  try {
    const profile = await getPublishedProfile(tenantId, clientId);
    const parsed = profile ? parseProfilePayload(profile.payload) : null;
    if (!profile || !parsed?.ok) return DEFAULT_HANDOFF_NOTICE;
    return coreOf(profile.coreVersion).handoffNotice(parsed.payload, ctx);
  } catch {
    return DEFAULT_HANDOFF_NOTICE;
  }
}

/**
 * What the notice needs to know about the conversation: whether anyone but the customer has written in
 * it (a reminder or a person counts), and the reason of its latest move to 'pending'. A failed read
 * gives the plain notice (no greeting, no apology), never an error.
 */
export async function handoffNoticeContext(tenantId: string, conversationId: string): Promise<HandoffNoticeContext> {
  try {
    const r = await query<{ answered: boolean; reason_code: string | null }>(
      `SELECT EXISTS (SELECT 1 FROM handoff_messages WHERE tenant_id = $1 AND conversation_id = $2 AND sender <> 'user') AS answered,
              (SELECT reason_code FROM conversation_mode_transitions
                WHERE tenant_id = $1 AND conversation_id = $2 AND to_mode = 'pending' ORDER BY created_at DESC LIMIT 1) AS reason_code`,
      [tenantId, conversationId]);
    return { newConversation: !r.rows[0]?.answered, reasonCode: r.rows[0]?.reason_code ?? null };
  } catch {
    return {};
  }
}
