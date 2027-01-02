import { query } from '../db/client.js';
import { deletedOnWhatsappSql, latestTextSql } from '../messaging/whatsappUpdateSql.js';
import { readConversationOrigin, readEngineConversationContext } from '../db/repositories/handoffContext.js';
import { packOf } from '../agentProfile/registry.js';
import { assemblePrompt, assembleTools, AssemblyError } from '../agentProfile/assemble.js';
import { loadBusinessSnapshot } from '../agentProfile/businessData.js';
import { getPublishedProfile } from '../agentProfile/versions.js';
import { TurnInputError } from '../agentProfile/userMessage.js';
import { buttonAgentTurn, type CompactAppointment } from '../agentProfile/reminderButton.js';
import { planReminderTap, type ConversationMode, type TapConfirmation } from '../assistant/reminderTaps.js';
import { raiseAlertSafely } from '../alerts/store.js';
import { BOT_VALUE } from '../scheduling/botValues.js';
import { confirmAppointmentTool, listAppointmentsTool, type ToolScope } from '../tools/index.js';
import type { EscalationMailer } from '../tools/handoff/escalationAlert.js';
import type { AgentResult, SettleInput, TurnAgent, TurnContext, TurnVersions } from './agent.js';
import { TurnAbortedError } from './agent.js';
import { ENGINE_MODEL, ModelCallError, modelCostUsd, modelTariff, type ModelItem, type ModelProvider } from './provider.js';
import { escalateConversation } from './escalate.js';
import { acceptedOffer, asksForMenu, bookingDayQuestion, offersServices, requestedServicePage, serviceChoice, serviceMenu } from './bookingService.js';
import { nameEvidence, recentMessages } from './bookingName.js';
import { ShadowAgenda } from './shadowAgenda.js';
import { cancellationRequest, chooseCancellation, isYes } from './cancelGuard.js';
import { confirmedCancellation, missingAppointment } from './confirmedCancellation.js';
import { lateArrival } from './lateArrival.js';
import { promisesHandoff } from './handoffPromise.js';
import { ENGINE_RULES } from './rules.js';
import { runEngineTool, senderIdentity, type EngineToolContext } from './tools.js';
import { localIsoWithOffset } from '../tools/lib/localTime.js';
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
 *     now; the runtime sends the handoff notice (saas-3.6, src/engine/handoffNotice.ts).
 *
 * saas-3.6, from the scenario evaluation:
 *  - A burst is ONE current message: every customer text the turn grouped goes into the current
 *    message (one per line), none into the history — where core reads it as a past quote that never
 *    authorizes, so a «sí, resérvala» followed by «gracias» used to lose the booking.
 *  - A promise must match an action: a reply that tells the customer a person continues, in a turn
 *    that did not escalate, makes the engine escalate (reason promesa_de_paso) — or raise an alert
 *    when it cannot (src/engine/handoffPromise.ts).
 *
 * Every model call and tool call is a step of the turn log (tokens, cost at the list price, timing,
 * what went in and out). Writes run only when the turn can really answer (output 'send'); in draft
 * they are simulated (src/engine/tools.ts).
 */

/** n8n's «Send message»: an empty model output is replaced by this text (§7.3). */
export const FALLBACK_REPLY = 'Perdón, se me cruzaron los cables un segundo 🙈 ¿Me repites lo último?';

/** The default label of the «change» button (n8n's «Contexto del botón» default). saas-B: the client's
 *  own labels come from its reminder buttons (changeButtonLabels) — Gallery's says «Reprogramar». */
export const CHANGE_BUTTON_LABELS: readonly string[] = ['necesito cambiarla'];
/** A «Necesito cambiarla» refers to the appointment whose reminder went out in this window. */
export const CHANGE_REMINDER_WINDOW_DAYS = 7;

export interface EngineAgentOptions {
  /** null: the service has no model key — every turn fails with model_not_configured (D2). */
  provider: ModelProvider | null;
  sendEmail: EscalationMailer;
  maxRounds?: number;
  turnBudgetMs?: number;
  /** Tests only: replaces the escalation the engine runs when a reply promises a person (saas-3.6). */
  escalate?: typeof escalateConversation;
}

interface LoadedTurn {
  conversation: { id: string; workflowRef: string; ref: string; siteId: string | null; contactId: string | null; mode: ConversationMode };
  cursor: { id: string; text: string; wamid: string | null };
  /** saas-3.6: every customer text of the turn up to the cursor, oldest first (the cursor last). */
  burst: Array<{ id: string; text: string }>;
}

type Loaded = { ok: true; value: LoadedTurn } | { ok: false; code: string; detail: string };

async function loadTurn(turn: ClaimedTurn): Promise<Loaded> {
  const c = (await query<{ id: string; n8n_workflow_id: string; conversation_ref: string; site_id: string | null; contact_id: string | null; mode: ConversationMode }>(
    `SELECT id, n8n_workflow_id, conversation_ref, site_id, contact_id, mode FROM conversations WHERE id = $1 AND tenant_id = $2`,
    [turn.conversationId, turn.tenantId])).rows[0];
  if (!c) return { ok: false, code: 'conversation_not_found', detail: 'La conversación del turno no existe.' };
  if (!turn.cursorMessageId) return { ok: false, code: 'no_customer_text', detail: 'El turno no tiene un texto del cliente.' };
  const m = (await query<{ id: string; text: string | null; external_message_id: string | null }>(
    // saas-ES: a message the customer edited on WhatsApp is read as its latest text.
    `SELECT id, ${latestTextSql('handoff_messages')} AS text, external_message_id FROM handoff_messages
      WHERE id = $1 AND tenant_id = $2 AND conversation_id = $3 AND sender = 'user' AND content_type = 'text'`,
    [turn.cursorMessageId, turn.tenantId, turn.conversationId])).rows[0];
  if (!m || !m.text) return { ok: false, code: 'no_customer_text', detail: 'El texto del cliente del turno no se encontró.' };
  const b = (await query<{ id: string; text: string }>(
    // saas-ES: the burst reads each message's latest text and leaves out the ones deleted on WhatsApp.
    `SELECT id, ${latestTextSql('handoff_messages')} AS text FROM handoff_messages
      WHERE tenant_id = $1 AND conversation_id = $2 AND id = ANY($3::uuid[]) AND sender = 'user' AND content_type = 'text'
        AND ${latestTextSql('handoff_messages')} IS NOT NULL AND (id = $4 OR NOT ${deletedOnWhatsappSql('handoff_messages')})
        AND (created_at, id) <= (SELECT cm.created_at, cm.id FROM handoff_messages cm WHERE cm.id = $4)
      ORDER BY created_at, id`,
    [turn.tenantId, turn.conversationId, turn.inboundMessageIds, m.id])).rows;
  const burst = b.some((x) => x.id === m.id) ? b.filter((x) => x.text.trim()) : [{ id: m.id, text: m.text }];
  return {
    ok: true,
    value: {
      conversation: { id: c.id, workflowRef: c.n8n_workflow_id, ref: c.conversation_ref, siteId: c.site_id ?? turn.siteId, contactId: c.contact_id, mode: c.mode },
      cursor: { id: m.id, text: m.text, wamid: m.external_message_id },
      burst,
    },
  };
}

type LinkedTap = { id: string; appointmentId: string; messageId: string; action: 'confirm' | 'change' };

/** The reminder taps handed to the engine and linked to a message of this turn: «Confirmo» deferred by
 *  the n8n bridge, and (saas-B) native taps — «Confirmar» and «Reprogramar» — from the direct entry. */
async function linkedTaps(turn: ClaimedTurn): Promise<LinkedTap[]> {
  if (!turn.inboundMessageIds.length) return [];
  const r = await query<{ id: string; appointment_id: string; linked_message_id: string; action: 'confirm' | 'change' }>(
    `SELECT id, appointment_id, linked_message_id, action FROM assistant_reminder_taps
      WHERE tenant_id = $1 AND client_id = $2 AND outcome = 'deferred' AND linked_message_id = ANY($3::uuid[])
      ORDER BY received_at`,
    [turn.tenantId, turn.clientId, turn.inboundMessageIds]);
  return r.rows.map((x) => ({ id: x.id, appointmentId: x.appointment_id, messageId: x.linked_message_id, action: x.action }));
}

/**
 * saas-B — the operator's rule for a REPEATED «Confirmar» (2026-12-15): it does nothing, unless the
 * first confirmation text failed to send — then it is sent again. «Answered» = an earlier confirm tap
 * of the same appointment (outside this turn) that n8n answered itself, or whose live turn ended
 * sent, uncertain (never re-sent: a duplicate is worse), or with a person handling it (no text by
 * design). A turn that failed, went stale or capped, was superseded, or whose reply Meta refused for
 * sure, did NOT answer — the text goes out again.
 */
async function earlierConfirmAnswered(turn: ClaimedTurn, tap: LinkedTap): Promise<boolean> {
  const r = await query<{ answered: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM assistant_reminder_taps e
        WHERE e.tenant_id = $1 AND e.client_id = $2 AND e.appointment_id = $3 AND e.action = 'confirm' AND e.id <> $4
          AND e.received_at <= (SELECT received_at FROM assistant_reminder_taps WHERE id = $4)
          AND (e.linked_message_id IS NULL OR NOT (e.linked_message_id = ANY($5::uuid[])))
          AND (e.outcome = 'answered_by_n8n' OR EXISTS (
                SELECT 1 FROM agent_turns t
                  LEFT JOIN handoff_messages rm ON rm.id = t.reply_message_id AND rm.tenant_id = t.tenant_id
                 WHERE t.tenant_id = $1 AND t.client_id = $2 AND t.kind = 'live' AND e.linked_message_id = ANY(t.inbound_message_ids)
                   AND t.status IN ('sending', 'sent', 'unknown', 'skipped_mode', 'escalated')
                   AND NOT (rm.id IS NOT NULL AND rm.status = 'failed' AND COALESCE(rm.failure_code, '') <> 'send_outcome_unknown')))
     ) AS answered`,
    [turn.tenantId, turn.clientId, tap.appointmentId, tap.id, turn.inboundMessageIds]);
  return r.rows[0]?.answered ?? false;
}

/** saas-B — the client's «change» button labels: its reminder templates' buttons with action
 *  'change' (Gallery: «Reprogramar»), plus the default. Normalized like the tapped text. */
async function changeButtonLabels(turn: ClaimedTurn): Promise<string[]> {
  const r = await query<{ label: string }>(
    `SELECT DISTINCT b->>'text' AS label
       FROM outbound_triggers t, jsonb_array_elements(COALESCE(t.whatsapp_template->'buttons', '[]'::jsonb)) b
      WHERE t.tenant_id = $1 AND t.client_id = $2 AND t.deleted_at IS NULL AND t.whatsapp_template IS NOT NULL
        AND jsonb_typeof(t.whatsapp_template->'buttons') = 'array' AND b->>'action' = 'change' AND COALESCE(b->>'text', '') <> ''`,
    [turn.tenantId, turn.clientId]);
  return [...new Set([...CHANGE_BUTTON_LABELS, ...r.rows.map((x) => normalizeLabel(x.label))])];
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
 * A «change» tap. Through n8n it arrives as plain text (n8n registers only the button's label): when
 * the text is one of the client's «change» labels, the appointment is the contact's active one whose
 * reminder went out most recently (last 7 days), else the soonest active one. saas-B: a native tap
 * carries its appointment (`knownAppointmentId`) — no guessing. Returns the agent's current message,
 * or null when the text is not a «change» label (and no native tap says so).
 */
async function changeTapContext(scope: ToolScope, turn: ClaimedTurn, conversationRef: string, text: string, knownAppointmentId?: string): Promise<{ textoAgente: string; appointmentId: string | null } | null> {
  if (!knownAppointmentId && !(await changeButtonLabels(turn)).includes(normalizeLabel(text))) return null;
  const list = await activeAppointments(scope, conversationRef);
  if (knownAppointmentId) {
    const t = buttonAgentTurn({ tap: { payload: `change:${knownAppointmentId}`, text }, appointments: list });
    return { textoAgente: t.textoAgente, appointmentId: knownAppointmentId };
  }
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

/**
 * saas-3.6 — the cancel rule's «previous message»: the newest message before the customer's current
 * one (its first text), when the bot sent it; null when it was a person's, or there is none.
 */
async function previousBotMessage(turn: ClaimedTurn, conversationId: string, firstCurrentId: string) {
  const r = await query<{ id: string; sender: string; text: string | null; created_at: Date }>(
    // saas-ES: a team message edited from the WhatsApp Business app reads as its latest text; a deleted one is skipped.
    `SELECT id, sender, created_at, ${latestTextSql('handoff_messages')} AS text FROM handoff_messages
      WHERE tenant_id = $1 AND conversation_id = $2
        AND ((sender = 'bot' AND status IN ('received', 'sent')) OR (sender = 'human_agent' AND status = 'sent'))
        AND content_type = 'text' AND text IS NOT NULL AND btrim(text) <> '' AND NOT ${deletedOnWhatsappSql('handoff_messages')}
        AND (created_at, id) < (SELECT cm.created_at, cm.id FROM handoff_messages cm WHERE cm.id = $3 AND cm.tenant_id = $1)
      ORDER BY created_at DESC, id DESC LIMIT 1`,
    [turn.tenantId, conversationId, firstCurrentId]);
  const row = r.rows[0];
  return row && row.sender === 'bot' ? row : null;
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
    const taps = (await linkedTaps(input.turn)).filter((t) => t.action === 'confirm'); // a person answers a «change»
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
    /** Set when a reminder tap or a «Necesito cambiarla» replaced the customer's text with the agent's context. */
    let replaced = false;
    const taps = await linkedTaps(turn);
    for (const tap of taps) {
      if (tap.action === 'change') {
        // saas-B: a native «Reprogramar» — the agent gets THAT appointment's context.
        if (tap.messageId !== cursor.id) continue;
        const change = await changeTapContext(scope, turn, conversation.ref, cursor.text, tap.appointmentId);
        if (change) { currentText = change.textoAgente; replaced = true; }
        await ctx.step({ kind: 'tool_call', name: 'reminder_change', startedAt: ctx.now(), durationMs: 0, ok: true, payload: { tap: tap.id, appointment: tap.appointmentId } });
        continue;
      }
      const started = ctx.now();
      if (await earlierConfirmAnswered(turn, tap)) {
        // saas-B: a repeated «Confirmar» whose first answer went out (or was not due) does nothing.
        await ctx.step({ kind: 'tool_call', name: 'reminder_tap', startedAt: started, durationMs: ctx.now().getTime() - started.getTime(), ok: true,
          payload: { tap: tap.id, appointment: tap.appointmentId, repeated: true } });
        if (tap.messageId === cursor.id) return { kind: 'no_reply', timings: timings() };
        continue;
      }
      const { confirmation, simulated } = await confirmTap(scope, conversation.ref, tap.appointmentId, writes);
      const plan = planReminderTap({ conversationMode: 'bot', tapText: cursor.id === tap.messageId ? cursor.text : null, confirmation });
      await ctx.step({ kind: 'tool_call', name: 'reminder_tap', startedAt: started, durationMs: ctx.now().getTime() - started.getTime(), ok: confirmation.ok,
        errorCode: confirmation.ok ? null : confirmation.code ?? 'confirm_failed', payload: { tap: tap.id, appointment: tap.appointmentId, simulated, fixed_reply: plan.fixedReply } });
      if (tap.messageId !== cursor.id) continue; // a later text in the burst answers the turn
      if (plan.fixedReply) return { kind: 'reply', text: plan.fixedReply, timings: timings() };
      if (plan.agentTurn) { currentText = plan.agentTurn; replaced = true; }
    }
    if (!taps.some((t) => t.messageId === cursor.id)) {
      const change = await changeTapContext(scope, turn, conversation.ref, cursor.text);
      if (change) {
        currentText = change.textoAgente;
        replaced = true;
        await ctx.step({ kind: 'tool_call', name: 'reminder_change', startedAt: ctx.now(), durationMs: 0, ok: true, payload: { appointment: change.appointmentId } });
      }
    }
    // saas-3.6: the burst is the current message (a tap the engine already handled stays history).
    let currentMessageIds: string[] = [cursor.id];
    if (!replaced) {
      const tapIds = new Set(taps.map((t) => t.messageId));
      const burst = loaded.value.burst.filter((x) => !tapIds.has(x.id));
      if (burst.length > 1) {
        currentText = burst.map((x) => x.text.trim()).join('\n');
        currentMessageIds = burst.map((x) => x.id);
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
    const contextMessageIds = context.messages.map((m) => m.id).filter((id) => !currentMessageIds.includes(id));

    let assembled;
    let tools;
    try {
      assembled = assemblePrompt({ profile, business, turn: { context: origin ? { ...context, origin } : context, currentText, conversationId: conversation.id, messageId: cursor.id, currentMessageIds, now: ctx.now() } });
      tools = assembleTools({ profile, business });
    } catch (err) {
      if (err instanceof TurnInputError || err instanceof AssemblyError) {
        return { kind: 'failed', code: err instanceof TurnInputError ? 'context_invalid' : 'profile_invalid', detail: errMessage(err) };
      }
      throw err;
    }
    const versions: TurnVersions = { core: assembled.coreVersion, pack: assembled.packVersion, configVersionId: assembled.configVersionId ?? undefined, promptHash: assembled.promptHash };

    const previous = await previousBotMessage(turn, conversation.id, currentMessageIds[0]);
    // An earlier yes or refusal cannot be replayed as part of a new turn.
    const priorMessages = context.messages.filter(m => !currentMessageIds.includes(m.id));
    const history = recentMessages(priorMessages, ctx.now());
    const preceding = !replaced && !taps.length && history.at(-1)?.sender === 'bot' &&
      previous?.id === contextMessageIds.at(-1) ? previous : null;
    // A bare yes to a choice does not identify a slot. When we showed
    // the same list again, bind the next selection to the original list.
    let offset = -1;
    if (preceding?.text?.endsWith(chooseCancellation)) {
      while (history.at(offset - 1)?.sender === 'user' && isYes(history.at(offset - 1)!.text) &&
          history.at(offset - 2)?.sender === 'bot' && history.at(offset - 2)?.text === preceding.text) offset -= 2;
    }
    const prior = history.at(offset - 1);
    const choice = offset < -1 ? priorMessages.at(offset) : undefined;
    const request = !replaced && !taps.length && (writes === 'execute' || turn.kind === 'shadow')
      ? cancellationRequest(currentText, preceding?.text ?? null,
          prior?.sender === 'user' ? prior.text : undefined)
      : null;
    // A fresh request is anchored to its first inbound, never to the last bot greeting.
    const anchor = request && request.within === undefined
      ? new Date(Math.min(turn.firstInboundAt.getTime(), turn.createdAt.getTime()))
      : choice ? new Date(choice.recorded_at) : preceding?.created_at;
    const pack = packOf(assembled.packVersion);
    const toolCtx: EngineToolContext = {
      tenantId: turn.tenantId, clientId: turn.clientId, conversationId: conversation.id, workflowRef: conversation.workflowRef,
      conversationRef: conversation.ref, siteId: business.siteId, timeZone: business.timeZone, lastWamid: cursor.wamid,
      writes, checkpoint: () => ctx.checkpoint(), sendEmail: this.o.sendEmail,
      availabilityFirst: pack.availabilityFirst, concreteAlternatives: pack.concreteAlternatives,
      writerContactId: conversation.contactId,
      serviceRequest: { history, current: replaced ? '' : currentText, reminderChange: replaced },
      bookingName: nameEvidence(
        history,
        replaced ? [] : currentText.split('\n'),
      ),
      shadowAgenda: turn.kind === 'shadow' && writes === 'simulate' ? new ShadowAgenda(scope, () => ctx.now()) : undefined,
      cancelCheck: {
        previousBotText: preceding?.text ?? null,
        askedAt: anchor, request: request ?? undefined,
        // Relative dates belong to the question, even across midnight.
        currentText, today: localIsoWithOffset(anchor ?? ctx.now(), business.timeZone).slice(0, 10),
      },
    };
    const callTool = async (name: string, args: string, expectedId?: string) => {
      const tStart = ctx.now();
      const scope = expectedId && toolCtx.cancelCheck
        ? { ...toolCtx, cancelCheck: { ...toolCtx.cancelCheck, expectedId } } : toolCtx;
      const r = await runEngineTool(scope, name, args);
      const tMs = ctx.now().getTime() - tStart.getTime();
      toolsMs += tMs;
      await ctx.step({ kind: 'tool_call', name, startedAt: tStart, durationMs: tMs, ok: r.ok, errorCode: r.errorCode,
        payload: { arguments: args, output: r.output, simulated: r.simulated } });
      return r;
    };
    if ((request || preceding) && (writes === 'execute' || toolCtx.shadowAgenda)) {
      const cancellation = await confirmedCancellation(ctx, toolCtx, callTool, choice?.id ?? preceding?.id);
      if (cancellation) return { ...cancellation, contextMessageIds, versions, timings: timings() };
    }
    if (!replaced && ['core@2', 'core@3', 'core@4', 'core@5'].includes(profile.coreVersion)) {
      const start = ctx.now();
      const late = await lateArrival(ctx, toolCtx, currentText, assembled.lateGraceMinutes, previous,
        () => activeAppointments(scope, conversation.ref));
      if (late) {
        toolsMs += ctx.now().getTime() - start.getTime();
        return { ...late, contextMessageIds, versions, timings: timings() };
      }
    }
    const page = !replaced && !taps.length ? requestedServicePage(currentText) : undefined;
    if (page !== undefined) {
      await callTool('ver_servicios', '{}');
      return { kind: 'reply', text: serviceMenu(toolCtx.catalog ?? [], '', page), contextMessageIds, versions, timings: timings() };
    }
    const provider = this.o.provider;
    const tariff = modelTariff(provider.model);
    let user = assembled.user;
    const service = toolCtx.serviceRequest;
    const accepted = service && !taps.length && !replaced ? acceptedOffer(service) : undefined;
    if (service && accepted) {
      await callTool('ver_servicios', '{}');
      const catalog = toolCtx.catalog ?? [];
      const selection = serviceChoice(service, catalog.map(s => s.name), catalog);
      // An expired offer cannot authorize a lookup or a change to another appointment.
      if (accepted === 'now' && (selection.kind !== 'chosen' || !selection.offer)) {
        return { kind: 'reply', text: serviceMenu(catalog), contextMessageIds, versions, timings: timings() };
      }
      if (selection.kind === 'chosen' && selection.offer) {
        toolCtx.continuation = selection;
        const { name, offer, justAccepted } = selection;
        if (offer === 'rebook' && justAccepted && !/\b(hoy|mañana|lunes|martes|mi[eé]rcoles|jueves|viernes|s[aá]bado|domingo)\b|\d/iu.test(currentText)) {
          return { kind: 'reply', text: bookingDayQuestion(name), contextMessageIds, versions, timings: timings() };
        }
        // Keep catalog data in the quoted user input. The versioned system
        // prompt is unchanged and the turn log records the actual input.
        user = JSON.stringify({ ...JSON.parse(user), reserva_en_curso: {
          servicio_elegido: name, nueva_reserva: true, solo_consultar: !!justAccepted || preceding?.text === bookingDayQuestion(name),
          tras_cancelacion: offer === 'rebook',
          siguiente_paso: 'Conserva el servicio. Consulta disponibilidad si ya tienes el día. Si falta, pide solo el día. Para reservar usa agendar_cita, nunca reprogramar_cita.',
        } });
      }
    }
    const input: ModelItem[] = [{ role: 'user', content: user }];

    // ── rounds of model + tools ─────────────────────────────────────────────────────────────────
    let retriedService = false;
    let escalationCalled = false;
    let agendaChanged = false;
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
          ...(round === 1 ? { instructions: assembled.system, user, tools_hash: tools.toolsHash, reasoning_effort: ENGINE_MODEL.reasoningEffort } : {}),
        },
        model: {
          provider: provider.id, model: provider.model, requestId: resp.requestId, tokensIn: resp.usage.input, tokensCached: resp.usage.cached,
          tokensOut: resp.usage.output, tokensReasoning: resp.usage.reasoning, tariff: tariff ? { ...tariff } : { unknown: provider.model }, costUsd: modelCostUsd(resp.usage, tariff),
        },
      });

      if (!resp.toolCalls.length) {
        const text = (resp.text ?? '').trim() || FALLBACK_REPLY;
        if (!escalationCalled && promisesHandoff(text)) {
          const escalated = await this.keepHandoffPromise(ctx, conversation.id, text, writes);
          return { kind: 'reply', text, escalated, contextMessageIds, versions, timings: timings() };
        }
        if (!escalationCalled && !agendaChanged && !replaced && (asksForMenu(currentText) || offersServices(text, toolCtx.catalog))) {
          if (toolCtx.continuation && !asksForMenu(currentText)) {
            if (!retriedService && round < this.maxRounds) {
              retriedService = true;
              input.push({ role: 'user', content: JSON.stringify({
                servicio_ya_elegido: toolCtx.continuation.name,
                correccion: 'No repitas el menú. Usa la fecha indicada para consultar horarios. Si falta la fecha, pide solo el día.',
              }) });
              continue;
            }
            return { kind: 'reply', text: bookingDayQuestion(toolCtx.continuation.name),
              contextMessageIds, versions, timings: timings() };
          }
          if (!toolCtx.catalog) await callTool('ver_servicios', '{}');
          if (toolCtx.catalog) return { kind: 'reply', text: serviceMenu(toolCtx.catalog, text),
            contextMessageIds, versions, timings: timings() };
        }
        return { kind: 'reply', text, contextMessageIds, versions, timings: timings() };
      }

      input.push(...resp.items);
      for (const call of resp.toolCalls) {
        if (call.name === 'escalar_a_humano') escalationCalled = true;
        const r = await callTool(call.name, call.arguments);
        if (r.ok && ['agendar_cita', 'reprogramar_cita', 'cancelar_cita'].includes(call.name)) agendaChanged = true;
        if (call.name === 'cancelar_cita' && r.errorCode === 'appointment_not_found') {
          return { kind: 'reply', text: missingAppointment, contextMessageIds, versions, timings: timings() };
        }
        // Never let a refused booking turn into a confirmation, retry or handoff in the same batch.
        if (r.serviceQuestion) return { kind: 'reply', text: r.serviceQuestion, contextMessageIds, versions, timings: timings() };
        if (r.nameQuestion) return { kind: 'reply', text: r.nameQuestion, contextMessageIds, versions, timings: timings() };
        // A real handoff ends the turn. In shadow, draft the configured notice through
        // the normal confirmation point, preserving both the draft and the escalation flag.
        if (r.shadowNotice !== undefined) {
          return { kind: 'reply', text: r.shadowNotice, contextMessageIds, versions, timings: timings() };
        }
        input.push({ type: 'function_call_output', call_id: call.callId, output: r.output });
        // The conversation is a person's now: no further model round or tool. The runtime sends the
        // handoff notice (saas-3.6) and the turn ends 'escalated'.
        if (r.escalated) return { kind: 'no_reply', escalated: true, contextMessageIds, versions, timings: timings() };
      }
    }
    return { kind: 'failed', code: 'max_rounds', detail: `El modelo siguió llamando herramientas después de ${this.maxRounds} rondas.`, versions };
  }

  /**
   * saas-3.6: the reply says a person continues but the turn did not escalate — the engine escalates
   * (reason promesa_de_paso, the bot's words in the note). True when the conversation is now pending
   * (the runtime sends the reply as the handoff notice). When it cannot, an alert fires and the reply
   * goes out as an ordinary one. In draft nothing is written (the escalation is simulated).
   */
  private async keepHandoffPromise(ctx: TurnContext, conversationId: string, text: string, writes: 'execute' | 'simulate'): Promise<boolean> {
    const turn = ctx.turn;
    const started = ctx.now();
    const step = (ok: boolean, payload: Record<string, unknown>, errorCode: string | null = null) =>
      ctx.step({ kind: 'tool_call', name: 'handoff_promise', startedAt: started, durationMs: ctx.now().getTime() - started.getTime(), ok, errorCode, payload });
    if (writes === 'simulate') { await step(true, { simulated: true }); return false; }
    await ctx.checkpoint();
    let r: Awaited<ReturnType<typeof escalateConversation>> | null = null;
    try {
      r = await (this.o.escalate ?? escalateConversation)({ tenantId: turn.tenantId, clientId: turn.clientId, conversationId, reasonCode: 'promesa_de_paso',
        detail: `El bot le dijo al cliente que una persona seguía, sin escalar; el motor escaló. Respuesta: «${text.slice(0, 300)}»`, source: 'platform_rule' }, { sendEmail: this.o.sendEmail });
    } catch (err) {
      r = null;
      await step(false, { message: errMessage(err) }, 'escalation_error');
    }
    if (r?.ok && r.mode === 'pending') { await step(true, { changed: r.changed, mode: r.mode }); return true; }
    if (r) await step(false, r.ok ? { mode: r.mode } : { code: r.code }, r.ok ? `mode_${r.mode}` : r.code);
    if (!(r?.ok && r.mode === 'human')) {
      await raiseAlertSafely({ kind: 'handoff_promise_unfulfilled', tenantId: turn.tenantId, clientId: turn.clientId, subjectRef: turn.clientId,
        detail: { turn: turn.id, conversation: conversationId, code: r ? (r.ok ? `mode_${r.mode}` : r.code) : 'escalation_error' } });
    }
    return false;
  }
}
