import { logger } from '../logger.js';
import { raiseAlertSafely, resolveAlertSafely } from '../alerts/store.js';
import { reportError } from '../observability/sentry.js';
import { beat } from '../ops/heartbeat.js';
import { appendStep, type TurnStatus } from '../agentTurns/repository.js';
import { query } from '../db/client.js';
import type { EscalationMailer } from '../tools/handoff/escalationAlert.js';
import type { AgentResult, ReplySender, TurnAgent, TurnContext } from './agent.js';
import { TurnAbortedError } from './agent.js';
import type { Clock } from './clock.js';
import { escalateConversation } from './escalate.js';
import { handoffNoticeContext, resolveHandoffNotice } from './handoffNotice.js';
import {
  claimNextTurn, closeTurn, confirmBeforeOutput, leaseHeld, nextStepSeq, oldestDueAgeMs, prepareHandoffNotice, releaseLease, renewLease,
  stuckTurns, sweepExpiredLeases, usageNumbers, whoAnswersNow, type ClaimedTurn,
} from './queue.js';
import { budgetDayStart, ENGINE_RULES, isStale, STALE_NOTE, usageGate } from './rules.js';

/**
 * saas-3.4a — THE ENGINE'S LOOP (design saas-1 §6). One instance takes up to 10 turns at a time
 * (5 per client), each through the same fixed sequence:
 *
 *   claim (queue) → R5 at claim → D1 late? → D12 over the cap? → agent (3.4b; R5 again between its
 *   rounds via ctx.checkpoint) → R6 confirmation (R5 a third time, newer text?, lease) →
 *   draft: recorded, never sent  |  send: 'sending' → sender (3.4c) → sent / failed
 *
 * What never happens:
 *   - a turn of a client outside `clientIds()` (production: none — src/assistant/mode.ts);
 *   - a turn without an agent: with `agent: null` (3.4a's service) the loop sweeps leases and keeps
 *     its health, but takes nothing;
 *   - a send without a sender, or in draft mode: the reply is recorded as a draft instead;
 *   - a resend after a crash in 'sending' (it becomes «sin confirmar», with an alert).
 *
 * Failures that reach a person (escalation with a reason a person reads in the Inbox):
 *   D1 late → respuesta_tardia · D12 cap → tope_de_uso · D2 model failed / turn kept dying → error_tecnico.
 * saas-3.6: no silent handoff — after every escalation of a turn (the bot's tool or these rules) the
 * customer gets the handoff notice (src/engine/handoffNotice.ts) unless a person already took the
 * conversation. Not after a failed send (sending is what failed) nor from the lease sweep (no turn).
 * Alerts: turn_failed (failed or stuck), turn_stale, usage_cap_reached, openai_rate_limited,
 * bot_send_failed, slow_response.
 */

export interface EngineRuntimeOptions {
  clock: Clock;
  agent: TurnAgent | null;
  sender: ReplySender | null;
  sendEmail: EscalationMailer;
  /** The clients this process may serve (every kind), read on every tick (env may be reloaded by tests). */
  clientIds: () => string[];
  /** saas-S: clients whose shadow (draft) turns only this process may take (src/assistant/mode.ts engineShadowClientIds). */
  shadowClientIds?: () => string[];
  env?: NodeJS.ProcessEnv;
  instanceConcurrency?: number;
  clientConcurrency?: number;
  pollMs?: number;
  /** Sweeps (expired leases, stuck turns, slow responses) run at most this often. */
  sweepMs?: number;
  /** R4: renew «escribiendo» this often while the agent works (tests shorten it). */
  typingRenewMs?: number;
}

export interface EngineHealth {
  status: 'ok' | 'idle' | 'stopping' | 'error';
  /** Why the engine takes no turns, when it does not. */
  /** agent_not_built: the service has no agent (no model key, src/engineMain.ts). */
  idleReason: 'agent_not_built' | 'no_clients' | null;
  startedAt: string;
  lastTickAt: string | null;
  lastTickOk: boolean;
  consecutiveTickErrors: number;
  inFlight: number;
  clients: number;
  oldestDueAgeMs: number;
  counts: Record<string, number>;
}

type Running = { turn: ClaimedTurn; abort: AbortController; done: Promise<void>; sending: boolean };

const SYSTEM_TECH_NOTE = 'El bot tuvo un error técnico y no respondió. Retómala una persona.';

export class EngineRuntime {
  private readonly o: Required<Omit<EngineRuntimeOptions, 'agent' | 'sender' | 'env'>> & Pick<EngineRuntimeOptions, 'agent' | 'sender' | 'env'>;
  private readonly running = new Map<string, Running>();
  private stopping = false;
  private tickTimer: NodeJS.Timeout | null = null;
  private renewTimer: NodeJS.Timeout | null = null;
  private ticking: Promise<void> | null = null;
  private lastSweepAt = 0;
  private lastBeatAt = 0;
  private readonly startedAt: Date;
  private lastTickAt: Date | null = null;
  private lastTickOk = true;
  private consecutiveTickErrors = 0;
  private lastOldestDueMs = 0;
  readonly counts: Record<string, number> = {};

  constructor(opts: EngineRuntimeOptions) {
    this.o = {
      instanceConcurrency: ENGINE_RULES.instanceConcurrency,
      clientConcurrency: ENGINE_RULES.clientConcurrency,
      pollMs: 1_000,
      sweepMs: 30_000,
      typingRenewMs: ENGINE_RULES.typingRenewMs,
      shadowClientIds: () => [],
      ...opts,
    };
    this.startedAt = opts.clock.now();
  }

  private count(key: string): void {
    this.counts[key] = (this.counts[key] ?? 0) + 1;
  }

  start(): void {
    if (this.tickTimer) return;
    this.tickTimer = setInterval(() => { void this.tick(); }, this.o.pollMs);
    this.renewTimer = setInterval(() => { void this.renewLeases(); }, ENGINE_RULES.leaseRenewMs);
    this.tickTimer.unref?.();
    this.renewTimer.unref?.();
    void this.tick();
  }

  /** One pass: sweeps when due, then claims while there is room. Never throws. Overlapping calls share one pass. */
  tick(): Promise<void> {
    if (this.ticking) return this.ticking;
    this.ticking = this.tickOnce().finally(() => { this.ticking = null; });
    return this.ticking;
  }

  private async tickOnce(): Promise<void> {
    if (this.stopping) return;
    const now = this.o.clock.now();
    const clientIds = this.o.clientIds();
    const shadowClientIds = this.o.shadowClientIds();
    const allIds = this.allClientIds();
    try {
      if (now.getTime() - this.lastSweepAt >= this.o.sweepMs) {
        this.lastSweepAt = now.getTime();
        await this.sweep(allIds, now);
      }
      if (this.o.agent && allIds.length > 0) {
        while (!this.stopping && this.running.size < this.o.instanceConcurrency) {
          const turn = await claimNextTurn({ clientIds, shadowClientIds, now: this.o.clock.now(), clientConcurrency: this.o.clientConcurrency });
          if (!turn) break;
          this.count('claimed');
          this.launch(turn);
        }
      }
      this.lastOldestDueMs = await oldestDueAgeMs({ clientIds: allIds, now });
      this.lastTickOk = true;
      this.consecutiveTickErrors = 0;
    } catch (err) {
      this.lastTickOk = false;
      this.consecutiveTickErrors += 1;
      logger.error({ event: 'engine_tick_failed', err: err instanceof Error ? err.message : String(err) }, 'engine tick failed');
      reportError(err, { where: 'engine.tick' });
    } finally {
      this.lastTickAt = now;
      if (now.getTime() - this.lastBeatAt >= 30_000) {
        this.lastBeatAt = now.getTime();
        const h = this.health();
        await beat('engine', h.status === 'error' ? 'error' : h.idleReason ? 'inert' : 'ok',
          { inFlight: h.inFlight, clients: h.clients, oldestDueAgeMs: h.oldestDueAgeMs, idleReason: h.idleReason });
      }
    }
  }

  private launch(turn: ClaimedTurn): void {
    const abort = new AbortController();
    const entry: Running = { turn, abort, sending: false, done: Promise.resolve() };
    entry.done = this.processTurn(entry).catch((err) => {
      logger.error({ event: 'engine_turn_crashed', turnId: turn.id, err: err instanceof Error ? err.message : String(err) }, 'engine turn crashed');
      reportError(err, { where: 'engine.turn' });
    }).finally(() => { this.running.delete(turn.id); });
    this.running.set(turn.id, entry);
  }

  /** Waits for every turn in flight (tests; shutdown). */
  async drain(): Promise<void> {
    while (this.running.size > 0) await Promise.allSettled([...this.running.values()].map((r) => r.done));
  }

  async renewLeases(): Promise<void> {
    const now = this.o.clock.now();
    for (const r of [...this.running.values()]) {
      try {
        if (!(await renewLease(r.turn, now))) r.abort.abort(new TurnAbortedError('lost_lease'));
      } catch (err) {
        logger.warn({ event: 'engine_lease_renew_failed', turnId: r.turn.id, err: err instanceof Error ? err.message : String(err) }, 'lease renewal failed');
      }
    }
  }

  /**
   * Graceful stop: no new claims; turns already sending finish; the others get `graceMs` to end, then
   * are aborted and their leases given back at once, so another instance retries them (never a turn
   * that was sending — it either finished or becomes «sin confirmar» on its lease).
   */
  async stop(graceMs = 20_000): Promise<void> {
    this.stopping = true;
    if (this.tickTimer) clearInterval(this.tickTimer);
    if (this.renewTimer) clearInterval(this.renewTimer);
    this.tickTimer = this.renewTimer = null;
    await this.ticking;
    const all = Promise.allSettled([...this.running.values()].map((r) => r.done));
    const timedOut = await Promise.race([all.then(() => false), new Promise<boolean>((res) => setTimeout(() => res(true), graceMs).unref?.())]);
    if (timedOut) {
      for (const r of this.running.values()) if (!r.sending) r.abort.abort(new TurnAbortedError('shutdown'));
      await Promise.race([Promise.allSettled([...this.running.values()].map((r) => r.done)), new Promise((res) => setTimeout(res, 5_000).unref?.())]);
    }
  }

  /** Every client this process serves in some way (sweeps, health): all kinds + shadow-only. */
  private allClientIds(): string[] {
    return [...new Set([...this.o.clientIds(), ...(this.o.shadowClientIds())])];
  }

  health(): EngineHealth {
    const clients = this.allClientIds().length;
    const idleReason = !this.o.agent ? 'agent_not_built' : clients === 0 ? 'no_clients' : null;
    const status = this.stopping ? 'stopping' : this.consecutiveTickErrors >= 3 ? 'error' : idleReason ? 'idle' : 'ok';
    return {
      status, idleReason, startedAt: this.startedAt.toISOString(), lastTickAt: this.lastTickAt?.toISOString() ?? null, lastTickOk: this.lastTickOk,
      consecutiveTickErrors: this.consecutiveTickErrors, inFlight: this.running.size, clients, oldestDueAgeMs: this.lastOldestDueMs, counts: { ...this.counts },
    };
  }

  // ── one turn ──────────────────────────────────────────────────────────────────────────────────

  /** 'send' only for a send turn with a sender in this service (3.4a/b: never). */
  private outputModeOf(turn: ClaimedTurn): 'send' | 'draft' {
    return turn.outputMode === 'send' && this.o.sender ? 'send' : 'draft';
  }

  private async processTurn(entry: Running): Promise<void> {
    const { turn } = entry;
    const clock = this.o.clock;
    let seq = await nextStepSeq(turn);
    /**
     * saas-S — a shadow turn never changes anything outside its own turn log: an escalation is
     * recorded as a «would_escalate» step (the conversation, the Inbox, the team's email untouched)
     * and no alert fires (an alert can reach the client's own recipients — the client must not notice).
     * The daily shadow summary and the review page report what went wrong instead.
     */
    const shadow = turn.kind === 'shadow';
    const alert = (input: Parameters<typeof raiseAlertSafely>[0]) => shadow ? Promise.resolve(null) : raiseAlertSafely(input);
    const timings = (extra: Record<string, number> = {}) => {
      const end = clock.now().getTime();
      return {
        from_first_inbound_ms: Math.max(0, end - turn.firstInboundAt.getTime()),
        from_last_inbound_ms: Math.max(0, end - turn.lastInboundAt.getTime()),
        wait_ms: Math.max(0, turn.startedAt.getTime() - (turn.dueAt.getTime() - ENGINE_RULES.groupWaitMs)),
        ...extra,
      };
    };
    const finish = async (status: Exclude<TurnStatus, 'waiting' | 'running' | 'sending'>, extra: { errorCode?: string; errorDetail?: string; replyMessageId?: string; timings?: Record<string, number> } & Partial<Pick<Extract<AgentResult, { kind: 'reply' }>, 'contextMessageIds' | 'versions'>> = {}) => {
      this.count(status);
      return closeTurn(turn, { status, errorCode: extra.errorCode ?? null, errorDetail: extra.errorDetail ?? null, replyMessageId: extra.replyMessageId ?? null,
        contextMessageIds: extra.contextMessageIds, versions: extra.versions, timings: timings(extra.timings) });
    };
    const escalate = async (reasonCode: string, detail: string) => {
      if (shadow) {
        await appendStep({ tenantId: turn.tenantId, clientId: turn.clientId, turnId: turn.id, seq: seq++, kind: 'tool_call', name: 'would_escalate',
          startedAt: clock.now(), durationMs: 0, ok: true, payload: { simulated: true, reason_code: reasonCode, detail } }).catch((err) => reportError(err, { where: 'engine.shadow_escalate' }));
        return null;
      }
      return escalateConversation({ tenantId: turn.tenantId, clientId: turn.clientId, conversationId: turn.conversationId, reasonCode, detail, source: 'platform_rule' }, { sendEmail: this.o.sendEmail })
        .catch((err) => { reportError(err, { where: 'engine.escalate' }); return null; });
    };
    /**
     * saas-3.6 — the handoff notice, after an escalation of this turn: the configured text (or the
     * bot's own words when it already said a person continues), only while the conversation is
     * exactly 'pending'. Never throws; returns the Inbox row of what was sent.
     */
    const notifyHandoff = async (text?: string): Promise<{ replyMessageId?: string; errorCode?: string }> => {
      try {
        const notice = text ?? await resolveHandoffNotice(turn.tenantId, turn.clientId, await handoffNoticeContext(turn.tenantId, turn.conversationId));
        if (shadow) {
          // The conversation was not escalated (shadow), so the 'pending' check would skip it: record
          // the notice the customer would have read, as a draft.
          await appendStep({ tenantId: turn.tenantId, clientId: turn.clientId, turnId: turn.id, seq: seq++, kind: 'send', name: 'draft',
            startedAt: clock.now(), durationMs: 0, ok: true, payload: { mode: 'draft', text: notice, handoff_notice: true } });
          this.count('handoff_notice_drafted');
          return {};
        }
        const effective = turn.outputMode === 'send' && !this.o.sender ? { ...turn, outputMode: 'draft' as const } : turn;
        const decision = await prepareHandoffNotice({ turn: effective, now: clock.now(), text: notice, nextSeq: seq, env: this.o.env });
        this.count(`handoff_notice_${decision}`);
        if (decision === 'drafted') { seq += 1; return {}; }
        if (decision !== 'send') return {};
        entry.sending = true;
        const started = clock.now();
        const sent = await this.o.sender!.send({ turn, text: notice, signal: new AbortController().signal });
        await appendStep({ tenantId: turn.tenantId, clientId: turn.clientId, turnId: turn.id, seq: seq++, kind: 'send', name: 'whatsapp.send', startedAt: started,
          durationMs: clock.now().getTime() - started.getTime(), ok: sent.ok, errorCode: sent.ok ? null : sent.code, payload: { mode: 'send', text: notice, handoff_notice: true } });
        if (sent.ok) return { replyMessageId: sent.replyMessageId };
        await alert({ kind: 'bot_send_failed', tenantId: turn.tenantId, clientId: turn.clientId, subjectRef: turn.clientId, detail: { code: sent.code, turn: turn.id, handoff_notice: true } });
        return { replyMessageId: sent.replyMessageId, errorCode: 'handoff_notice_failed' };
      } catch (err) {
        reportError(err, { where: 'engine.handoff_notice' });
        return { errorCode: 'handoff_notice_failed' };
      }
    };

    try {
      // R5 at claim (for a shadow turn, the only check of the conversation's mode — rules.ts atClaim).
      const who = await whoAnswersNow(turn, undefined, false, this.o.env, 'bot', true);
      if (!who.ok) {
        // A person handles the conversation: what does not depend on answering still happens (a
        // reminder «Confirmo» is confirmed, with no text — src/engine/engineAgent.ts).
        if (who.code === 'not_bot' && this.o.agent?.settleWithoutReply) {
          await this.o.agent.settleWithoutReply({ turn, now: () => clock.now(), outputMode: this.outputModeOf(turn),
            step: async (s) => { await appendStep({ ...s, tenantId: turn.tenantId, clientId: turn.clientId, turnId: turn.id, seq: seq++ }); } })
            .catch((err) => reportError(err, { where: 'engine.settle' }));
        }
        await finish('skipped_mode', { errorCode: who.code });
        return;
      }

      // D1: too late to answer automatically.
      if (isStale(turn.lastInboundAt, clock.now())) {
        await escalate('respuesta_tardia', STALE_NOTE);
        const notice = await notifyHandoff();
        await finish('stale', { errorCode: 'stale', errorDetail: STALE_NOTE, replyMessageId: notice.replyMessageId });
        await alert({ kind: 'turn_stale', tenantId: turn.tenantId, clientId: turn.clientId, subjectRef: turn.clientId, detail: { turn: turn.id } });
        return;
      }

      // D12: over the conversation's hourly turns or the client's daily budget.
      const now = clock.now();
      const usage = usageGate(await usageNumbers(turn, now, budgetDayStart(now)));
      if (!usage.ok) {
        await escalate('tope_de_uso', usage.note);
        const notice = await notifyHandoff();
        await finish('capped', { errorCode: usage.code, errorDetail: usage.note, replyMessageId: notice.replyMessageId });
        await alert({ kind: 'usage_cap_reached', tenantId: turn.tenantId, clientId: turn.clientId, subjectRef: `${turn.clientId}:${budgetDayStart(now).toISOString().slice(0, 10)}`, detail: { code: usage.code } });
        return;
      }

      if (!this.o.agent) { await releaseLease(turn, clock.now()); return; }

      const ctx: TurnContext = {
        turn,
        now: () => clock.now(),
        signal: entry.abort.signal,
        checkpoint: async () => {
          if (entry.abort.signal.aborted) throw entry.abort.signal.reason instanceof TurnAbortedError ? entry.abort.signal.reason : new TurnAbortedError('shutdown');
          if (!(await leaseHeld(turn))) throw new TurnAbortedError('lost_lease');
          const w = await whoAnswersNow(turn, undefined, false, this.o.env);
          if (!w.ok) throw new TurnAbortedError(w.code);
        },
        step: async (s) => { await appendStep({ ...s, tenantId: turn.tenantId, clientId: turn.clientId, turnId: turn.id, seq: seq++ }); },
        outputMode: this.outputModeOf(turn),
      };
      // R4: «visto» + «escribiendo» while the agent works (send mode only), renewed before Meta turns
      // it off at 25 s. Each attempt is a step; a failure never stops the turn.
      const presence = ctx.outputMode === 'send' && this.o.sender?.presence ? this.o.sender : null;
      const showPresence = async () => {
        const started = clock.now();
        const r = await presence!.presence!({ turn }).catch(() => ({ ok: false as const, code: 'presence_error' }));
        await ctx.step({ kind: 'send', name: 'whatsapp.read_typing', startedAt: started, durationMs: clock.now().getTime() - started.getTime(),
          ok: r.ok, errorCode: r.ok ? null : r.code }).catch(() => undefined);
      };
      let typingTimer: NodeJS.Timeout | null = null;
      if (presence) {
        await showPresence();
        typingTimer = setInterval(() => { void showPresence(); }, this.o.typingRenewMs);
        typingTimer.unref?.();
      }
      let result: AgentResult;
      try {
        result = await this.o.agent.run(ctx);
      } finally {
        if (typingTimer) clearInterval(typingTimer);
      }

      if (result.kind === 'failed') {
        // D2: the customer gets nothing; a person takes it; an alert fires.
        await escalate('error_tecnico', SYSTEM_TECH_NOTE);
        const notice = await notifyHandoff();
        await finish('failed', { errorCode: result.code.slice(0, 60).toLowerCase().replace(/[^a-z0-9_]/g, '_') || 'model_failed', errorDetail: result.detail, versions: result.versions,
          replyMessageId: notice.replyMessageId });
        await alert({ kind: 'turn_failed', tenantId: turn.tenantId, clientId: turn.clientId, subjectRef: turn.clientId, detail: { code: result.code, turn: turn.id } });
        if (result.rateLimited) await alert({ kind: 'openai_rate_limited', tenantId: turn.tenantId, clientId: turn.clientId, subjectRef: turn.clientId, notifyThreshold: 3 });
        return;
      }
      if (result.kind === 'no_reply') {
        const notice = result.escalated ? await notifyHandoff() : {};
        await finish(result.escalated ? 'escalated' : 'skipped_mode', { errorCode: result.escalated ? notice.errorCode : 'no_reply', replyMessageId: notice.replyMessageId,
          contextMessageIds: result.contextMessageIds, versions: result.versions, timings: result.timings });
        return;
      }
      if (result.escalated) {
        // saas-3.6: the bot told the customer a person continues and the engine escalated for it
        // (src/engine/engineAgent.ts): its own words are the handoff notice.
        const notice = await notifyHandoff(result.text);
        await finish('escalated', { errorCode: notice.errorCode, replyMessageId: notice.replyMessageId, contextMessageIds: result.contextMessageIds, versions: result.versions, timings: result.timings });
        return;
      }

      // R6: the confirmation point. Without a sender (3.4a/b), a send turn is recorded as a draft.
      const forcedDraft = turn.outputMode === 'send' && !this.o.sender;
      const effective = forcedDraft ? { ...turn, outputMode: 'draft' as const } : turn;
      const outcome = await confirmBeforeOutput({
        turn: effective, now: clock.now(), text: result.text, nextSeq: seq,
        skippedAs: 'skipped_mode',
        finish: { contextMessageIds: result.contextMessageIds, versions: result.versions, timings: timings(result.timings),
          errorCode: forcedDraft ? 'sender_not_available' : null },
        env: this.o.env,
      });
      if (outcome.status === 'drafted') seq += 1;
      if (outcome.status) this.count(outcome.status);
      if (outcome.status !== 'sending') return;

      // Send mode, confirmed. From here a crash is never retried (§6.3).
      entry.sending = true;
      const sender = this.o.sender!;
      const sendStart = clock.now();
      // Never aborted, not even on shutdown: a send that started must finish or become «sin confirmar».
      const sent = await sender.send({ turn, text: result.text, signal: new AbortController().signal });
      const sendMs = clock.now().getTime() - sendStart.getTime();
      await appendStep({ tenantId: turn.tenantId, clientId: turn.clientId, turnId: turn.id, seq: seq++, kind: 'send', name: 'whatsapp.send', startedAt: sendStart,
        durationMs: sendMs, ok: sent.ok, errorCode: sent.ok ? null : sent.code, payload: { mode: 'send', text: result.text } });
      if (sent.ok) {
        await finish('sent', { replyMessageId: sent.replyMessageId, contextMessageIds: result.contextMessageIds, versions: result.versions, timings: { ...result.timings, send_ms: sendMs } });
      } else {
        // The customer may have no answer: a person takes the conversation (as the prototype did),
        // and the alert fires. An uncertain send is «unknown» — never re-sent.
        await finish(sent.uncertain ? 'unknown' : 'failed', { errorCode: sent.code, errorDetail: sent.detail, replyMessageId: sent.replyMessageId,
          contextMessageIds: result.contextMessageIds, versions: result.versions, timings: { ...result.timings, send_ms: sendMs } });
        await escalate('error_tecnico', SYSTEM_TECH_NOTE);
        await alert({ kind: 'bot_send_failed', tenantId: turn.tenantId, clientId: turn.clientId, subjectRef: turn.clientId, detail: { code: sent.code, turn: turn.id } });
      }
    } catch (err) {
      if (err instanceof TurnAbortedError) {
        if (err.code === 'lost_lease') { this.count('lost_lease'); return; }
        if (err.code === 'shutdown') { await releaseLease(turn, clock.now()); this.count('released'); return; }
        await finish('skipped_mode', { errorCode: err.code });
        return;
      }
      // An unexpected error (a bug, the database): retried by another attempt while there are any.
      reportError(err, { where: 'engine.turn' });
      if (turn.attemptNo < ENGINE_RULES.maxAttempts) { await releaseLease(turn, clock.now()).catch(() => false); this.count('retry'); return; }
      await escalate('error_tecnico', SYSTEM_TECH_NOTE);
      const notice = await notifyHandoff();
      await finish('failed', { errorCode: 'engine_error', errorDetail: err instanceof Error ? err.name : 'error', replyMessageId: notice.replyMessageId }).catch(() => false);
      await alert({ kind: 'turn_failed', tenantId: turn.tenantId, clientId: turn.clientId, subjectRef: turn.clientId, detail: { code: 'engine_error', turn: turn.id } });
    }
  }

  // ── sweeps ────────────────────────────────────────────────────────────────────────────────────

  private async sweep(clientIds: string[], now: Date): Promise<void> {
    for (const t of await sweepExpiredLeases({ clientIds, now })) {
      this.count(t.outcome === 'unknown' ? 'unknown' : 'failed');
      if (t.kind === 'shadow') continue; // saas-S: a dead draft escalates nothing and alerts nobody (the summary counts it).
      if (t.outcome === 'unknown') {
        await raiseAlertSafely({ kind: 'bot_send_failed', tenantId: t.tenantId, clientId: t.clientId, subjectRef: t.clientId, detail: { code: 'send_unconfirmed', turn: t.id } });
      } else {
        await escalateConversation({ tenantId: t.tenantId, clientId: t.clientId, conversationId: t.conversationId, reasonCode: 'error_tecnico', detail: SYSTEM_TECH_NOTE, source: 'platform_rule' }, { sendEmail: this.o.sendEmail })
          .catch((err) => reportError(err, { where: 'engine.sweep' }));
        await raiseAlertSafely({ kind: 'turn_failed', tenantId: t.tenantId, clientId: t.clientId, subjectRef: t.clientId, detail: { code: 'lease_expired', turn: t.id } });
      }
    }
    for (const t of await stuckTurns({ clientIds, now })) {
      if (t.kind === 'shadow') continue;
      await raiseAlertSafely({ kind: 'turn_failed', tenantId: t.tenantId, clientId: t.clientId, subjectRef: `${t.clientId}:stuck`, detail: { code: 'stuck', turn: t.id } });
    }
    await this.checkSlowResponses(clientIds, now);
  }

  /** §6.5 / §12.1: p95 of «from the last customer message to the reply» above 40 s over 15 minutes. */
  private async checkSlowResponses(clientIds: string[], now: Date): Promise<void> {
    if (clientIds.length === 0) return;
    const r = await query<{ tenant_id: string; client_id: string; n: number; p95: number | null }>(
      `SELECT tenant_id, client_id, count(*)::int AS n,
              percentile_cont(0.95) WITHIN GROUP (ORDER BY (timings->>'from_last_inbound_ms')::numeric) AS p95
         FROM agent_turns
        WHERE client_id = ANY($1::uuid[]) AND kind = 'live' AND status = 'sent'
          AND finished_at > $2::timestamptz - interval '15 minutes' AND finished_at <= $2 AND timings ? 'from_last_inbound_ms'
        GROUP BY tenant_id, client_id`,
      [clientIds, now]);
    const seen = new Set<string>();
    for (const row of r.rows) {
      seen.add(row.client_id);
      const slow = row.n >= 3 && (row.p95 ?? 0) > 40_000;
      if (slow) await raiseAlertSafely({ kind: 'slow_response', tenantId: row.tenant_id, clientId: row.client_id, subjectRef: row.client_id, detail: { p95_ms: Math.round(Number(row.p95)), turns: row.n } });
      else await resolveAlertSafely({ kind: 'slow_response', tenantId: row.tenant_id, clientId: row.client_id, subjectRef: row.client_id });
    }
  }
}
