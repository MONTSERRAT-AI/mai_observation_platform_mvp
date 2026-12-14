import { randomUUID } from 'node:crypto';
import { query } from '../db/client.js';
import { ManualClock } from '../engine/clock.js';
import { EngineRuntime } from '../engine/runtime.js';
import { EngineAgent } from '../engine/engineAgent.js';
import { WhatsappReplySender } from '../engine/sender.js';
import type { ModelProvider } from '../engine/provider.js';
import type { EscalationMailer } from '../tools/handoff/escalationAlert.js';
import { ingestMetaPayload } from '../inboxChannels/ingress.js';
import { confirmFromN8nTool } from '../tools/scheduling/confirm.js';
import { ENGINE_RULES } from '../engine/rules.js';
import { scopeOf, type EvalBusiness, type SeededScenario } from './seed.js';
import type { ToolTrace } from './toolTrace.js';

/**
 * saas-3.5 — drives ONE conversation through the real engine, in-process, against mai_eval:
 *   customer text → the native entry (ingestMetaPayload, the function behind the signed Meta webhook)
 *   → registration → the engine hook queues the turn → EngineRuntime (R1–R10, D1, D12) → EngineAgent
 *   (the real model, the 13 real tools, writes executed) → WhatsappReplySender → an in-process Graph
 *   that only records. Nothing leaves the process except the model calls (through the engine's egress
 *   door). Escalation e-mails go to a recorder, never to a mail provider.
 *
 * Grouping: the messages of one customer turn are registered back to back and the engine's clock then
 * moves past the 7-second wait, so R1 groups them exactly as the queue does in production.
 */

export interface BotReply { text: string; at: string }
export interface DeliveryResult {
  replies: BotReply[];
  /** The conversation's mode after the turn (bot | pending | human). */
  mode: string;
  /** Turns that ended without a reply and without escalating (failed, drafted, unknown…). */
  silentTurns: Array<{ status: string; errorCode: string | null }>;
  /** saas-3.6: the tool calls of these turns, in order, for the judge (the customer never sees them). */
  tools: ToolTrace[];
}


export class EvalDriver {
  readonly graphCalls: Array<{ path: string; body: Record<string, unknown> }> = [];
  readonly mails: Array<{ to: string; subject: string }> = [];
  private readonly clock = new ManualClock(Date.now());
  private readonly runtime: EngineRuntime;
  private conversationId: string | null = null;
  private seenBotIds = new Set<string>();
  private readonly reportedTurnIds = new Set<string>();

  constructor(private readonly b: EvalBusiness, private readonly s: SeededScenario, engineProvider: ModelProvider) {
    const mailer: EscalationMailer = async ({ to, subject }) => { this.mails.push({ to, subject }); return { recorded: true }; };
    const graph = (async (input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      this.graphCalls.push({ path: new URL(String(input)).pathname, body });
      if (body.status === 'read') return new Response(JSON.stringify({ success: true }), { status: 200 });
      return new Response(JSON.stringify({ messaging_product: 'whatsapp', messages: [{ id: `wamid.eval-out-${randomUUID()}` }] }), { status: 200 });
    }) as typeof fetch;
    this.runtime = new EngineRuntime({
      clock: this.clock,
      agent: new EngineAgent({ provider: engineProvider, sendEmail: mailer }),
      // The staging barriers open ONLY for this sender instance, whose network is the recorder above:
      // this conversation's synthetic phone id and customer. process.env is not touched.
      sender: new WhatsappReplySender({
        fetcher: graph,
        env: { ...process.env, STAGING_META_PHONE_ALLOW: b.phoneNumberId, STAGING_ENGINE_RECIPIENT_ALLOW: s.waId },
      }),
      sendEmail: mailer,
      clientIds: () => [b.clientId],
      env: process.env,
      sweepMs: 0,
    });
  }

  private payload(message: Record<string, unknown>) {
    return { object: 'whatsapp_business_account', entry: [{ id: this.b.wabaId, changes: [{ field: 'messages', value: {
      messaging_product: 'whatsapp', metadata: { phone_number_id: this.b.phoneNumberId },
      contacts: [{ wa_id: this.s.waId, profile: { name: this.s.customerName } }],
      messages: [{ id: `wamid.eval-in-${randomUUID()}`, from: this.s.waId, timestamp: String(Math.floor(Date.now() / 1000)), ...message }],
    } }] }] };
  }

  /** One customer text through the native entry. */
  async receiveText(text: string): Promise<void> {
    const r = await ingestMetaPayload(this.payload({ type: 'text', text: { body: text } }));
    if (r.retry) throw new Error('native entry asked for a retry');
  }

  /**
   * A reminder tap the way it arrives today, through the bridge: «Confirmo» first reaches /confirm
   * (confirmFromN8nTool: with the client on mai it records the tap for the engine and confirms
   * nothing), then its text is registered. «Necesito cambiarla» is a plain text the engine recognizes.
   *
   * saas-3.6: /confirm is called by n8n under ITS workflow namespace, which resolves to the client.
   * This business has no n8n workflow (its namespace is the native channel's, which the bridge's
   * routing read does not resolve), so the routing is the one n8n's namespace gives: this client, on
   * mai, relayed. Without it the tap took the «n8n answers» path in 3.5: confirmed silently, the
   * engine never saw it, and E17 looked like a missing confirmation text.
   */
  async receiveTap(label: 'Confirmo' | 'Necesito cambiarla', appointmentId: string): Promise<{ deferred: boolean }> {
    let deferred = false;
    if (label === 'Confirmo') {
      const routing = async () => ({ clientId: this.b.clientId, mode: 'mai' as const, relay: true as const });
      const r = await confirmFromN8nTool(scopeOf(this.b), { appointmentId, bodyText: '{"source":"reminder"}' }, { routing });
      deferred = r.ok && r.accepted === true;
    }
    await this.receiveText(label);
    return { deferred };
  }

  /** The known gap (plan §1): the tap as a native `button` message. Returns whether a turn was queued. */
  async receiveNativeButton(label: string, appointmentId: string): Promise<{ queued: boolean }> {
    const before = await this.turnCount();
    await ingestMetaPayload(this.payload({ type: 'button', button: { payload: `confirm:${appointmentId}`, text: label } }));
    return { queued: (await this.turnCount()) > before };
  }

  private async turnCount(): Promise<number> {
    return Number((await query<{ n: number }>(`SELECT count(*)::int n FROM agent_turns WHERE tenant_id = $1`, [this.b.tenantId])).rows[0].n);
  }

  async conversation(): Promise<string> {
    if (this.conversationId) return this.conversationId;
    const r = await query<{ id: string }>(
      `SELECT id FROM conversations WHERE tenant_id = $1 AND n8n_workflow_id = $2 AND conversation_ref = $3`, [this.b.tenantId, this.b.namespace, this.s.waId]);
    if (!r.rows[0]) throw new Error('conversation not found');
    this.conversationId = r.rows[0].id;
    return this.conversationId;
  }

  /** Moves the engine's clock past the wait and runs every due turn to its end. */
  async runDueTurns(): Promise<DeliveryResult> {
    for (let i = 0; i < 5; i++) {
      this.clock.set(new Date(Date.now() + ENGINE_RULES.groupWaitMs + 1_000));
      await this.runtime.tick();
      await this.runtime.drain();
      const waiting = await query(`SELECT 1 FROM agent_turns WHERE tenant_id = $1 AND status IN ('waiting', 'running', 'sending')`, [this.b.tenantId]);
      if (!waiting.rowCount) break;
    }
    const conversationId = await this.conversation();
    const bots = (await query<{ id: string; text: string | null; created_at: Date }>(
      `SELECT id, text, created_at FROM handoff_messages WHERE conversation_id = $1 AND sender = 'bot' AND status = 'sent' ORDER BY created_at, id`, [conversationId])).rows;
    const replies: BotReply[] = [];
    for (const m of bots) {
      if (this.seenBotIds.has(m.id)) continue;
      this.seenBotIds.add(m.id);
      if (m.text) replies.push({ text: m.text, at: m.created_at.toISOString() });
    }
    const turns = (await query<{ id: string; status: string; error_code: string | null }>(
      `SELECT id, status, error_code FROM agent_turns WHERE tenant_id = $1 ORDER BY created_at`, [this.b.tenantId])).rows;
    // saas-3.6: a turn is queued when its message is registered, BEFORE this call, so «new» means not
    // yet reported (3.5 compared with a snapshot taken here, which already held the current turn: its
    // tool calls and a silent ending were never reported).
    const newTurns = turns.filter((t) => !this.reportedTurnIds.has(t.id) && !['waiting', 'running', 'sending'].includes(t.status));
    for (const t of newTurns) this.reportedTurnIds.add(t.id);
    const silentTurns = newTurns.filter((t) => !['sent', 'escalated'].includes(t.status)).map((t) => ({ status: t.status, errorCode: t.error_code }));
    const steps = newTurns.length ? (await query<{ name: string; ok: boolean; error_code: string | null; payload: Record<string, unknown> | null }>(
      `SELECT s.name, s.ok, s.error_code, s.payload FROM agent_turn_steps s JOIN agent_turns t ON t.id = s.turn_id
        WHERE s.tenant_id = $1 AND s.turn_id = ANY($2::uuid[]) AND s.kind = 'tool_call' ORDER BY t.created_at, s.seq`,
      [this.b.tenantId, newTurns.map((t) => t.id)])).rows : [];
    const tools: ToolTrace[] = steps.map((s) => {
      const p = s.payload ?? {};
      const { arguments: args, output, ...rest } = p as { arguments?: unknown; output?: unknown };
      // The model's tools carry {arguments, output}; the engine's own steps (reminder_tap, handoff_promise…) their payload.
      return 'output' in p ? { name: s.name, ok: s.ok, errorCode: s.error_code, input: args, output } : { name: s.name, ok: s.ok, errorCode: s.error_code, input: undefined, output: rest };
    });
    return { replies, mode: await this.mode(), silentTurns, tools };
  }

  /** Only the seeded history's bot lines: marked as seen so they are not read as replies. */
  async markExistingBotMessagesSeen(): Promise<void> {
    const r = await query<{ id: string }>(
      `SELECT m.id FROM handoff_messages m JOIN conversations c ON c.id = m.conversation_id
        WHERE c.tenant_id = $1 AND c.n8n_workflow_id = $2 AND c.conversation_ref = $3 AND m.sender = 'bot'`, [this.b.tenantId, this.b.namespace, this.s.waId]);
    for (const row of r.rows) this.seenBotIds.add(row.id);
  }

  async mode(): Promise<string> {
    const r = await query<{ mode: string }>(`SELECT mode FROM conversations WHERE id = $1`, [await this.conversation()]);
    return r.rows[0]?.mode ?? 'bot';
  }

  async stop(): Promise<void> {
    await this.runtime.stop(1_000);
  }
}
