import { isConversationOwnedBy } from '../conversations/owner.js';
import { query } from '../db/client.js';
import { IllegalModeTransitionError, ModuleDisabledError, transitionMode } from '../db/repositories/handoff.js';
import { alertOnEscalation, type EscalationMailer } from '../tools/handoff/escalationAlert.js';
import { sendAlertEmail } from '../alerts/mailer.js';

/**
 * saas-3.4a — ESCALATION BY CONVERSATION AND CLIENT (plan maestro, «Requisitos para la pieza 3.4»).
 * The n8n route identifies the conversation by connection + n8n `workflow_ref`; the engine already
 * holds the conversation and its owner client, so it escalates by those — and the owner resolver
 * (src/conversations/owner.ts) must agree the conversation is that client's.
 *
 * The same effects as the n8n route:
 *   - bot → pending through transitionMode, with the Inbox module gate (race-safe), which writes the
 *     audit row and emits `conversation.escalated` in its transaction;
 *   - the escalation email to the people with Inbox access (best-effort, never fails the escalation).
 * Already pending or human → nothing changes (a repeated escalation is a no-op, §6.3).
 *
 * `source`: the engine's own rules (D1 late, D2 technical error, D12 usage cap, a turn that kept
 * dying) are 'platform_rule' (the event says source «system»); the bot's escalar_a_humano tool
 * (piece 3.4b) is 'workflow' (the event says «bot»), as from n8n today.
 */

export interface EscalateConversationInput {
  tenantId: string;
  clientId: string;
  conversationId: string;
  /** null when the bot's tool call left it out (as the n8n route stores it). */
  reasonCode: string | null;
  /** The note a person reads in the Inbox (D1: «el bot no pudo responder a tiempo»). */
  detail: string | null;
  source: 'platform_rule' | 'workflow';
}

export type EscalateConversationResult =
  | { ok: true; changed: boolean; mode: string }
  | { ok: false; code: 'not_owner' | 'not_found' | 'module_disabled' };

export async function escalateConversation(input: EscalateConversationInput, deps: { sendEmail: EscalationMailer }): Promise<EscalateConversationResult> {
  if (!(await isConversationOwnedBy(input.tenantId, input.clientId, input.conversationId))) return { ok: false, code: 'not_owner' };
  const cur = (await query<{ mode: string }>(`SELECT mode FROM conversations WHERE id = $1 AND tenant_id = $2`, [input.conversationId, input.tenantId])).rows[0];
  if (!cur) return { ok: false, code: 'not_found' };
  if (cur.mode !== 'bot') return { ok: true, changed: false, mode: cur.mode };
  try {
    const r = await transitionMode(input.tenantId, input.conversationId, 'pending', {
      source: input.source,
      reasonCode: input.reasonCode,
      detail: input.detail === null ? null : input.detail.slice(0, 500),
      inboxGate: { clientId: input.clientId },
    });
    if (r.changed) {
      await alertOnEscalation({ tenantId: input.tenantId, clientId: input.clientId, conversationId: input.conversationId, reasonCode: input.reasonCode, detail: input.detail }, deps.sendEmail);
    }
    return { ok: true, changed: r.changed, mode: r.conversation.mode };
  } catch (err) {
    if (err instanceof ModuleDisabledError) return { ok: false, code: 'module_disabled' };
    // A person took the conversation between the read and the lock: the escalation is moot.
    if (err instanceof IllegalModeTransitionError) {
      const now = (await query<{ mode: string }>(`SELECT mode FROM conversations WHERE id = $1 AND tenant_id = $2`, [input.conversationId, input.tenantId])).rows[0];
      return { ok: true, changed: false, mode: now?.mode ?? 'unknown' };
    }
    throw err;
  }
}

/**
 * The engine's escalation mailer: the reviewed alert door (src/alerts/mailer.ts → src/egress.ts
 * fetchForAlertEmail) with the CLIENT audience — a test run records instead of sending, and staging
 * never emails a client's people. The web keeps web/lib/email.ts for the n8n route.
 */
export const engineEscalationMailer: EscalationMailer = async ({ to, subject, html }) =>
  sendAlertEmail({ subject, html, text: html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() }, { audience: 'client', to: [to] });
