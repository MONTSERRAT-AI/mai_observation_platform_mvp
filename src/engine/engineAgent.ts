import { query } from '../db/client.js';
import { readConversationOrigin, readEngineConversationContext } from '../db/repositories/handoffContext.js';
import { assemblePrompt, assembleTools, AssemblyError } from '../agentProfile/assemble.js';
import { loadBusinessSnapshot } from '../agentProfile/businessData.js';
import { getPublishedProfile } from '../agentProfile/versions.js';
import { TurnInputError } from '../agentProfile/userMessage.js';
import { buttonAgentTurn, type CompactAppointment } from '../agentProfile/reminderButton.js';
import { planReminderTap, type ConversationMode, type TapConfirmation } from '../assistant/reminderTaps.js';
import { BOT_VALUE } from '../scheduling/botValues.js';
import { confirmAppointmentTool, listAppointmentsTool, type ToolScope } from '../tools/index.js';
import type { EscalationMailer } from '../tools/handoff/escalationAlert.js';
import type { AgentResult, SettleInput, TurnAgent, TurnContext, TurnVersions } from './agent.js';
import { TurnAbortedError } from './agent.js';
import { ENGINE_MODEL, ModelCallError, modelCostUsd, modelTariff, type ModelItem, type ModelProvider } from './provider.js';
import { ENGINE_RULES } from './rules.js';
import { runEngineTool, senderIdentity, type EngineToolContext } from './tools.js';
import type { ClaimedTurn } from './queue.js';

/**
 * saas-3.4b — THE AGENT of a turn (design saas-1 §7): what n8n's «AI Agent» node does today, as code.
 *
 *  1. Load the turn: the conversation, the newest customer text (the cursor), the client's PUBLISHED
 *     configuration (src/agentProfile/versions.ts) and the live business data.
 *  2. Reminder taps (§9.1, src/assistant/reminderTaps.ts): a «Confirmo» the bridge deferred is
 *     confirmed (confirmAppointmentTool, source reminder); in mode bot it is answered per
 *     planReminderTap — the fixed text without the model, or the agent with the refusal. A plain
 *     «Necesito cambiarla» that came through n8n gets the appointment's context (operator decision,
 *     2026-12-10: built from the contact's active appointments).
 *  3. The prompt and the tools (src/agentProfile/assemble.ts) and the history from the same context
 *     /context gives n8n (src/db/repositories/handoffContext.ts).
 *  4. Up to 10 rounds of model + tools, 120 s per turn, 60 s per call (§7.1). An empty answer becomes
 *     today's fallback text (§7.3). The escalation tool ends the turn: the conversation is a person's
 *     now and, as in n8n, nothing is sent after it.
 *
 * Every model call and tool call is a step of the turn log (tokens, cost at the list price, timing,
 * what went in and out). Writes run only when the turn can really answer (output 'send'); in draft
 * they are simulated (src/engine/tools.ts).
 */

/** n8n's «Send message»: an empty model output is replaced by this text (§7.3). */
export const FALLBACK_REPLY = 'Perdón, se me cruzaron los cables un segundo 🙈 ¿Me repites lo último?';

/** The label of the «change» button of Gallery's reminder (the default n8n's «Contexto del botón» uses). */
export const CHANGE_BUTTON_LABELS: readonly string[] = ['necesito cambiarla'];
/** A «Necesito cambiarla» refers to the appointment whose reminder went out in this window. */
export const CHANGE_REMINDER_WINDOW_DAYS = 7;

export interface EngineAgentOptions {
  /** null: the service has no model key — every turn fails with model_not_configured (D2). */
  provider: ModelProvider | null;
  sendEmail: EscalationMailer;
  maxRounds?: number;
  turnBudgetMs?: number;
}

interface LoadedTurn {
  conversation: { id: string; workflowRef: string; ref: string; siteId: string | null; contactId: string | null; mode: ConversationMode };
  cursor: { id: string; text: string; wamid: string | null };
}

type Loaded = { ok: true; value: LoadedTurn } | { ok: false; code: string; detail: string };

async function loadTurn(turn: ClaimedTurn): Promise<Loaded> {
  const c = (await query<{ id: string; n8n_workflow_id: string; conversation_ref: string; site_id: string | null; contact_id: string | null; mode: ConversationMode }>(
    `SELECT id, n8n_workflow_id, conversation_ref, site_id, contact_id, mode FROM conversations WHERE id = $1 AND tenant_id = $2`,
    [turn.conversationId, turn.tenantId])).rows[0];
  if (!c) return { ok: false, code: 'conversation_not_found', detail: 'La conversación del turno no existe.' };
  if (!turn.cursorMessageId) return { ok: false, code: 'no_customer_text', detail: 'El turno no tiene un texto del cliente.' };
  const m = (await query<{ id: string; text: string | null; external_message_id: string | null }>(
    `SELECT id, text, external_message_id FROM handoff_messages
      WHERE id = $1 AND tenant_id = $2 AND conversation_id = $3 AND sender = 'user' AND content_type = 'text'`,
    [turn.cursorMessageId, turn.tenantId, turn.conversationId])).rows[0];
  if (!m || !m.text) return { ok: false, code: 'no_customer_text', detail: 'El texto del cliente del turno no se encontró.' };
  return {
    ok: true,
    value: {
      conversation: { id: c.id, workflowRef: c.n8n_workflow_id, ref: c.conversation_ref, siteId: c.site_id ?? turn.siteId, contactId: c.contact_id, mode: c.mode },
      cursor: { id: m.id, text: m.text, wamid: m.external_message_id },
    },
  };
}

/** The «Confirmo» taps the bridge deferred to the engine and linked to a message of this turn. */
async function linkedTaps(turn: ClaimedTurn): Promise<Array<{ id: string; appointmentId: string; messageId: string }>> {
  if (!turn.inboundMessageIds.length) return [];
  const r = await query<{ id: string; appointment_id: string; linked_message_id: string }>(
    `SELECT id, appointment_id, linked_message_id FROM assistant_reminder_taps
      WHERE tenant_id = $1 AND client_id = $2 AND outcome = 'deferred' AND linked_message_id = ANY($3::uuid[])
      ORDER BY received_at`,
    [turn.tenantId, turn.clientId, turn.inboundMessageIds]);
  return r.rows.map((x) => ({ id: x.id, appointmentId: x.appointment_id, messageId: x.linked_message_id }));
}

const scopeFor = (turn: ClaimedTurn, workflowRef: string): ToolScope => ({ tenantId: turn.tenantId, clientId: turn.clientId, workflowRef, botValue: BOT_VALUE });

/** The contact's active appointments, exactly as ver_mis_citas reads them (compact). */
async function activeAppointments(scope: ToolScope, conversationRef: string): Promise<CompactAppointment[]> {
  const id = senderIdentity(conversationRef);
  const r = await listAppointmentsTool(scope, { active: 'true', compact: 'true', ...(id.phone ? { phone: id.phone } : { external_id: id.externalId as string }) });
  const list = r.ok ? (r.body.appointments as unknown) : null;
  return Array.isArray(list) ? (list as CompactAppointment[]) : [];
}

/**
 * Confirm one deferred tap. In draft nothing is written: the confirmation is simulated from the
 * appointment as ver_mis_citas shows it (a draft must not change the agenda).
 */
async function confirmTap(scope: ToolScope, conversationRef: string, appointmentId: string, writes: 'execute' | 'simulate'): Promise<{ confirmation: TapConfirmation; simulated: boolean }> {
  if (writes === 'simulate') {
    const appt = (await activeAppointments(scope, conversationRef)).find((a) => a.id === appointmentId);
    return {
      confirmation: appt ? { ok: true, appointment: { contact: null, start_label: appt.start_label ?? null } } : { ok: false, code: 'appointment_not_found' },
      simulated: true,
    };
  }
  const r = await confirmAppointmentTool(scope, { appointmentId, bodyText: '{"source":"reminder"}' });
  if (r.ok) return { confirmation: { ok: true, appointment: (r.body.appointment ?? {}) as never }, simulated: false };
  const err = (r.body.error ?? null) as { code?: unknown } | null;
  return { confirmation: { ok: false, code: typeof err?.code === 'string' ? err.code : null }, simulated: false };
}

const normalizeLabel = (t: string) => t.trim().toLowerCase().replace(/[\s.!¡?¿]+$/u, '');

/**
 * A «Necesito cambiarla» that came through n8n as plain text (n8n registers only the button's label):
 * the appointment is the contact's active one whose reminder went out most recently (last 7 days),
 * else the soonest active one. Returns the agent's current message, or null when the text is not
 * that label.
 */
async function changeTapContext(scope: ToolScope, turn: ClaimedTurn, conversationRef: string, text: string): Promise<{ textoAgente: string; appointmentId: string | null } | null> {
  if (!CHANGE_BUTTON_LABELS.includes(normalizeLabel(text))) return null;
  const list = await activeAppointments(scope, conversationRef);
  let appointmentId: string | null = null;
  const ids = list.map((a) => a.id).filter((x): x is string => typeof x === 'string');
  if (ids.length) {
    const r = await query<{ entity_id: string }>(
      `SELECT entity_id FROM outbound_deliveries
        WHERE tenant_id = $1 AND client_id = $2 AND entity_type = 'appointment' AND entity_id = ANY($3::uuid[])
          AND NOT is_test AND status = 'succeeded' AND created_at > now() - make_interval(days => $4)
        ORDER BY created_at DESC LIMIT 1`,
      [turn.tenantId, turn.clientId, ids, CHANGE_REMINDER_WINDOW_DAYS]);
    appointmentId = r.rows[0]?.entity_id ?? ids[0];
  }
  const t = buttonAgentTurn({ tap: { payload: `change:${appointmentId ?? ''}`, text }, appointments: list });
  return { textoAgente: t.textoAgente, appointmentId };
}

const errMessage = (err: unknown) => (err instanceof Error ? err.message : String(err)).slice(0, 300);

export class EngineAgent implements TurnAgent {
  private readonly maxRounds: number;
  private readonly turnBudgetMs: number;

  constructor(private readonly o: EngineAgentOptions) {
    this.maxRounds = o.maxRounds ?? 10;
    this.turnBudgetMs = o.turnBudgetMs ?? ENGINE_RULES.turnBudgetMs;
  }

  /**
   * R5 stopped the turn because a person is handling the conversation: a deferred «Confirmo» is
   * still confirmed (the customer did tap it), with no text; the note is the confirmation's own
   * entry in the Inbox appointment strip (operator decision, 2026-12-10).
   */
  async settleWithoutReply(input: SettleInput): Promise<void> {
    const taps = await linkedTaps(input.turn);
    if (!taps.length) return;
    const loaded = await loadTurn(input.turn);
    if (!loaded.ok) return;
    const scope = scopeFor(input.turn, loaded.value.conversation.workflowRef);
    const writes = input.outputMode === 'send' ? 'execute' : 'simulate';
    for (const tap of taps) {
      const started = input.now();
      const { confirmation, simulated } = await confirmTap(scope, loaded.value.conversation.ref, tap.appointmentId, writes);
      const plan = planReminderTap({ conversationMode: loaded.value.conversation.mode === 'bot' ? 'human' : loaded.value.conversation.mode, confirmation });
      await input.step({ kind: 'tool_call', name: 'reminder_tap', startedAt: started, durationMs: input.now().getTime() - started.getTime(), ok: confirmation.ok,
        errorCode: confirmation.ok ? null : confirmation.code ?? 'confirm_failed', payload: { tap: tap.id, appointment: tap.appointmentId, simulated, note: plan.internalNote } });
    }
  }

  async run(ctx: TurnContext): Promise<AgentResult> {
    const turn = ctx.turn;
    const deadline = ctx.now().getTime() + this.turnBudgetMs;
    const writes = ctx.outputMode === 'send' ? 'execute' : 'simulate';
    let modelMs = 0;
    let toolsMs = 0;
    const timings = () => ({ model_ms: modelMs, tools_ms: toolsMs });

    const loaded = await loadTurn(turn);
    if (!loaded.ok) return { kind: 'failed', code: loaded.code, detail: loaded.detail };
    const { conversation, cursor } = loaded.value;
    const scope = scopeFor(turn, conversation.workflowRef);

    // ── reminder taps ──────────────────────────────────────────────────────────────────────────
    let currentText = cursor.text;
    const taps = await linkedTaps(turn);
    for (const tap of taps) {
      const started = ctx.now();
      const { confirmation, simulated } = await confirmTap(scope, conversation.ref, tap.appointmentId, writes);
      const plan = planReminderTap({ conversationMode: 'bot', tapText: cursor.id === tap.messageId ? cursor.text : null, confirmation });
      await ctx.step({ kind: 'tool_call', name: 'reminder_tap', startedAt: started, durationMs: ctx.now().getTime() - started.getTime(), ok: confirmation.ok,
        errorCode: confirmation.ok ? null : confirmation.code ?? 'confirm_failed', payload: { tap: tap.id, appointment: tap.appointmentId, simulated, fixed_reply: plan.fixedReply } });
      if (tap.messageId !== cursor.id) continue; // a later text in the burst answers the turn
      if (plan.fixedReply) return { kind: 'reply', text: plan.fixedReply, timings: timings() };
      if (plan.agentTurn) currentText = plan.agentTurn;
    }
    if (!taps.some((t) => t.messageId === cursor.id)) {
      const change = await changeTapContext(scope, turn, conversation.ref, cursor.text);
      if (change) {
        currentText = change.textoAgente;
        await ctx.step({ kind: 'tool_call', name: 'reminder_change', startedAt: ctx.now(), durationMs: 0, ok: true, payload: { appointment: change.appointmentId } });
      }
    }

    // ── the prompt, the tools, the history ───────────────────────────────────────────────────────
    if (!this.o.provider) return { kind: 'failed', code: 'model_not_configured', detail: 'El servicio no tiene la clave del modelo.' };
    const profile = await getPublishedProfile(turn.tenantId, turn.clientId);
    if (!profile) return { kind: 'failed', code: 'profile_missing', detail: 'El cliente no tiene una configuración del bot publicada.' };
    const business = await loadBusinessSnapshot({ tenantId: turn.tenantId, clientId: turn.clientId, conversationSiteId: conversation.siteId, now: ctx.now() });
    if (!business) return { kind: 'failed', code: 'business_missing', detail: 'No se pudieron leer los datos del negocio.' };
    const context = await readEngineConversationContext({ tenantId: turn.tenantId, clientId: turn.clientId, conversationId: conversation.id, throughMessageId: cursor.id });
    if (!context) return { kind: 'failed', code: 'context_unavailable', detail: 'No se pudo leer el historial de la conversación.' };
    const origin = await readConversationOrigin({ tenantId: turn.tenantId, clientId: turn.clientId, conversationId: conversation.id });
    const contextMessageIds = context.messages.map((m) => m.id);

    let assembled;
    let tools;
    try {
      assembled = assemblePrompt({ profile, business, turn: { context: origin ? { ...context, origin } : context, currentText, conversationId: conversation.id, messageId: cursor.id, now: ctx.now() } });
      tools = assembleTools({ profile, business });
    } catch (err) {
      if (err instanceof TurnInputError || err instanceof AssemblyError) {
        return { kind: 'failed', code: err instanceof TurnInputError ? 'context_invalid' : 'profile_invalid', detail: errMessage(err) };
      }
      throw err;
    }
    const versions: TurnVersions = { core: assembled.coreVersion, pack: assembled.packVersion, configVersionId: assembled.configVersionId ?? undefined, promptHash: assembled.promptHash };

    const toolCtx: EngineToolContext = {
      tenantId: turn.tenantId, clientId: turn.clientId, conversationId: conversation.id, workflowRef: conversation.workflowRef,
      conversationRef: conversation.ref, siteId: business.siteId, timeZone: business.timeZone, lastWamid: cursor.wamid,
      writes, checkpoint: () => ctx.checkpoint(), sendEmail: this.o.sendEmail,
    };
    const provider = this.o.provider;
    const tariff = modelTariff(provider.model);
    const input: ModelItem[] = [{ role: 'user', content: assembled.user }];

    // ── rounds of model + tools ─────────────────────────────────────────────────────────────────
    for (let round = 1; round <= this.maxRounds; round++) {
      await ctx.checkpoint();
      const left = deadline - ctx.now().getTime();
      if (left <= 0) return { kind: 'failed', code: 'turn_timeout', detail: 'El turno pasó de 120 s.', versions };
      const started = ctx.now();
      let resp;
      try {
        resp = await provider.respond({ instructions: assembled.system, input, tools: tools.tools, timeoutMs: left, signal: ctx.signal, clientId: turn.clientId });
      } catch (err) {
        const ms = ctx.now().getTime() - started.getTime();
        modelMs += ms;
        if (ctx.signal.aborted) throw ctx.signal.reason instanceof TurnAbortedError ? ctx.signal.reason : new TurnAbortedError('shutdown');
        const e = err instanceof ModelCallError ? err : new ModelCallError('network', errMessage(err));
        await ctx.step({ kind: 'error', name: `model.${provider.model}`, startedAt: started, durationMs: ms, ok: false, errorCode: e.code,
          payload: { round, status: e.status, request_id: e.requestId, retries: e.retries, message: e.message } });
        return { kind: 'failed', code: `model_${e.code}`, detail: e.message, rateLimited: e.rateLimited, versions };
      }
      const ms = ctx.now().getTime() - started.getTime();
      modelMs += ms;
      await ctx.step({
        kind: 'model_call', name: `model.${provider.model}`, startedAt: started, durationMs: ms, ok: true,
        payload: {
          round, retries: resp.retries, text: resp.text, tool_calls: resp.toolCalls.map((t) => ({ name: t.name, arguments: t.arguments })),
          ...(round === 1 ? { instructions: assembled.system, user: assembled.user, tools_hash: tools.toolsHash, reasoning_effort: ENGINE_MODEL.reasoningEffort } : {}),
        },
        model: {
          provider: provider.id, model: provider.model, requestId: resp.requestId, tokensIn: resp.usage.input, tokensCached: resp.usage.cached,
          tokensOut: resp.usage.output, tokensReasoning: resp.usage.reasoning, tariff: tariff ? { ...tariff } : { unknown: provider.model }, costUsd: modelCostUsd(resp.usage, tariff),
        },
      });

      if (!resp.toolCalls.length) {
        const text = (resp.text ?? '').trim() || FALLBACK_REPLY;
        return { kind: 'reply', text, contextMessageIds, versions, timings: timings() };
      }

      input.push(...resp.items);
      for (const call of resp.toolCalls) {
        const tStart = ctx.now();
        const r = await runEngineTool(toolCtx, call.name, call.arguments);
        const tMs = ctx.now().getTime() - tStart.getTime();
        toolsMs += tMs;
        await ctx.step({ kind: 'tool_call', name: call.name, startedAt: tStart, durationMs: tMs, ok: r.ok, errorCode: r.errorCode,
          payload: { arguments: call.arguments, output: r.output, simulated: r.simulated } });
        input.push({ type: 'function_call_output', call_id: call.callId, output: r.output });
        // The conversation is a person's now: as in n8n (its last mode check reads 'pending'), the
        // turn sends nothing more — and runs no further model round or tool.
        if (r.escalated) return { kind: 'no_reply', escalated: true, contextMessageIds, versions, timings: timings() };
      }
    }
    return { kind: 'failed', code: 'max_rounds', detail: `El modelo siguió llamando herramientas después de ${this.maxRounds} rondas.`, versions };
  }
}
