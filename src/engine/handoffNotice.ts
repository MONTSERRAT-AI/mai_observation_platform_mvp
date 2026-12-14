import { coreOf } from '../agentProfile/registry.js';
import { DEFAULT_HANDOFF_NOTICE_TU } from '../agentProfile/core/v1.js';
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
 */
export async function resolveHandoffNotice(tenantId: string, clientId: string): Promise<string> {
  try {
    const profile = await getPublishedProfile(tenantId, clientId);
    const parsed = profile ? parseProfilePayload(profile.payload) : null;
    if (!profile || !parsed?.ok) return DEFAULT_HANDOFF_NOTICE_TU;
    return coreOf(profile.coreVersion).handoffNotice(parsed.payload);
  } catch {
    return DEFAULT_HANDOFF_NOTICE_TU;
  }
}
