/**
 * saas-3.4a — THE ENGINE'S RULES, as explicit pure functions (design saas-1 §6.2, §6.3, §6.6, §13.5).
 * No database, no clock of its own: every decision takes the time it is asked about, so the tests
 * drive them with a simulated clock. The queue (src/engine/queue.ts) and the runtime
 * (src/engine/runtime.ts) only ever decide through these.
 *
 *   R1  group: a customer text leaves a «waiting» turn due 7 s later; another text moves it to 7 s
 *       after the new one                                              → dueAtAfter
 *   R2  one at a time per conversation (running OR sending), guaranteed by a unique index
 *       (migration 1852100000000); the claim also skips such conversations → claim SQL
 *   R3  what the model receives (history limits)                       → HISTORY_LIMITS (used by 3.4b)
 *   R4  read + typing, renewed after 20 s                              → TYPING_RENEW_MS (src/engine/runtime.ts + sender.ts)
 *   R5  who answers, three times (claim, during generation, right before sending); strict: unreadable
 *       means «do not answer»                                          → whoAnswersGate
 *   R6  confirmation point: a newer customer text supersedes the turn  → confirmGate
 *   R7  what arrives after the confirmation opens a NEW turn (it sees the sent reply) — follows from
 *       R2 covering 'sending' + R6
 *   R8  order: Meta's time, then arrival, then id                      → compareInbound
 *   R9  a duplicate wamid never opens or extends a turn                → inboundOpensTurn
 *   R10 non-text never opens or extends a turn (media off)             → inboundOpensTurn
 *   §6.3 leases, attempts, «sending» never retried                     → expiredLeaseOutcome
 *   D1  a message older than 60 min goes to a person                   → isStale
 *   D12 30 turns / hour / conversation and a daily budget per client   → usageGate
 */

export const ENGINE_RULES = {
  /** R1: the grouping wait, from the LAST customer message. */
  groupWaitMs: 7_000,
  /** §6.3: lease length, renewal cadence, attempts before failing. */
  leaseMs: 120_000,
  leaseRenewMs: 30_000,
  maxAttempts: 3,
  /** D1: older than this → a person, with a note. */
  staleAfterMs: 60 * 60_000,
  /** §12.1: a turn running longer than this raises «turno atascado». */
  stuckAfterMs: 3 * 60_000,
  /** D12 defaults (client_assistant_settings.turns_per_conversation_hour / daily_budget_usd override). */
  turnsPerConversationHour: 30,
  dailyBudgetUsd: 2,
  /** §6.4: parallel turns per engine instance and per client. */
  instanceConcurrency: 10,
  clientConcurrency: 5,
  /** §7.1: a whole turn's budget (enforced by the agent, 3.4b). */
  turnBudgetMs: 120_000,
  /** R4: renew «escribiendo» before Meta turns it off (TYPING_RENEW_MS). */
  typingRenewMs: 20_000,
} as const;

/** R3 — the same limits as GET /api/handoff/v1/context today. */
export const HISTORY_LIMITS = { messages: 50, charsPerMessage: 2_000, charsTotal: 24_000 } as const;

/** R4 — Meta turns «typing» off after 25 s; renew before. */
export const TYPING_RENEW_MS = 20_000;

// ── R1 ──────────────────────────────────────────────────────────────────────────────────────────

/** R1: when a turn with a customer text registered at `registeredAt` may run. */
export function dueAtAfter(registeredAt: Date, waitMs: number = ENGINE_RULES.groupWaitMs): Date {
  return new Date(registeredAt.getTime() + waitMs);
}

// ── R9 / R10 ────────────────────────────────────────────────────────────────────────────────────

export type InboundDecision =
  | { open: true }
  | { open: false; reason: 'duplicate' | 'not_customer_text' };

/** R9 + R10: only a NEW customer TEXT opens or extends a turn. */
export function inboundOpensTurn(event: { deduped: boolean; sender: string; contentType: string }): InboundDecision {
  if (event.deduped) return { open: false, reason: 'duplicate' };
  if (event.sender !== 'user' || event.contentType !== 'text') return { open: false, reason: 'not_customer_text' };
  return { open: true };
}

// ── R8 ──────────────────────────────────────────────────────────────────────────────────────────

export interface OrderedInbound {
  id: string;
  /** Meta's timestamp of the message. */
  occurredAt: Date;
  /** When MAI registered it (arrival). */
  createdAt: Date;
}

/** R8: Meta's time, then arrival, then id (a total, stable order). */
export function compareInbound(a: OrderedInbound, b: OrderedInbound): number {
  return a.occurredAt.getTime() - b.occurredAt.getTime()
    || a.createdAt.getTime() - b.createdAt.getTime()
    || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/** R8 as SQL, for ORDER BY on handoff_messages (alias `m`). Kept next to compareInbound on purpose. */
export const INBOUND_ORDER_SQL = (alias = 'm') => `${alias}.occurred_at, ${alias}.created_at, ${alias}.id`;
export const INBOUND_ORDER_DESC_SQL = (alias = 'm') => `${alias}.occurred_at DESC, ${alias}.created_at DESC, ${alias}.id DESC`;

// ── R5 ──────────────────────────────────────────────────────────────────────────────────────────

export type TurnKind = 'live' | 'shadow' | 'replay';

export type WhoAnswers =
  | { ok: true }
  | { ok: false; code: 'not_bot' | 'switch_off' | 'engine_unavailable' | 'not_owner' | 'unreadable' };

/**
 * R5: may this turn still answer? Strict on every point: a mode that is not exactly 'bot', a switch
 * that is not the one the turn was queued for, or anything that could not be read → no.
 *  - live turns answer for a client on 'mai'; shadow turns draft for a client on 'shadow'; replay
 *    turns never depend on the live switch (piece 3.5 reads recorded conversations).
 */
export function whoAnswersGate(input: {
  kind: TurnKind;
  owned: boolean | null;
  conversationMode: string | null;
  switchMode: string | null;
  engineAvailable: boolean | null;
  /**
   * saas-3.6: the mode the conversation must be in. 'bot' for every answer; 'pending' only for the
   * handoff notice — the conversation was just escalated and nobody took it yet. 'human' (a person
   * is handling it) never passes.
   */
  expectMode?: 'bot' | 'pending';
  /**
   * saas-S: true only for the check when the turn is taken. A SHADOW turn checks the conversation's
   * mode only then (a person already handling it → no draft). Later checks ignore it: n8n answers the
   * same message meanwhile and may escalate it, and a draft writes and sends nothing — the review
   * flags a draft whose conversation a person took during the turn instead.
   */
  atClaim?: boolean;
}): WhoAnswers {
  if (input.owned === null || input.conversationMode === null || (input.kind !== 'replay' && (input.switchMode === null || input.engineAvailable === null))) {
    return { ok: false, code: 'unreadable' };
  }
  if (!input.owned) return { ok: false, code: 'not_owner' };
  const modeMatters = input.kind !== 'shadow' || input.atClaim === true || input.expectMode === 'pending';
  if (modeMatters && input.conversationMode !== (input.expectMode ?? 'bot')) return { ok: false, code: 'not_bot' };
  if (input.kind === 'replay') return { ok: true };
  const expected = input.kind === 'shadow' ? 'shadow' : 'mai';
  if (input.switchMode !== expected) return { ok: false, code: 'switch_off' };
  if (!input.engineAvailable) return { ok: false, code: 'engine_unavailable' };
  return { ok: true };
}

// ── R6 ──────────────────────────────────────────────────────────────────────────────────────────

export type ConfirmDecision =
  | { action: 'proceed' }
  | { action: 'superseded' }
  | { action: 'skipped_mode'; code: Exclude<WhoAnswers, { ok: true }>['code'] }
  | { action: 'lost_lease' };

/**
 * R6: the last word before sending (or recording the draft). Order matters: a turn that lost its
 * lease does nothing at all; a conversation that is no longer the bot's is not answered; a newer
 * customer text means the next turn answers everything.
 */
export function confirmGate(input: { leaseHeld: boolean; whoAnswers: WhoAnswers; newerInbound: boolean }): ConfirmDecision {
  if (!input.leaseHeld) return { action: 'lost_lease' };
  if (!input.whoAnswers.ok) return { action: 'skipped_mode', code: input.whoAnswers.code };
  if (input.newerInbound) return { action: 'superseded' };
  return { action: 'proceed' };
}

// ── §6.3 ────────────────────────────────────────────────────────────────────────────────────────

export type ExpiredLeaseOutcome = 'retry' | 'failed' | 'unknown';

/**
 * §6.3: what happens to a turn whose lease ran out (its process died or hung).
 *  - 'running' with attempts left → another process retries it (safe: idempotent booking key,
 *    escalation is a no-op once pending, reads have no effects);
 *  - 'running' out of attempts → failed (alert + a person);
 *  - 'sending' → NEVER resent: «sin confirmar» (unknown) with an alert; Meta's delivery status
 *    settles it later.
 */
export function expiredLeaseOutcome(input: { status: 'running' | 'sending'; attemptNo: number; maxAttempts?: number }): ExpiredLeaseOutcome {
  if (input.status === 'sending') return 'unknown';
  return input.attemptNo < (input.maxAttempts ?? ENGINE_RULES.maxAttempts) ? 'retry' : 'failed';
}

// ── D1 ──────────────────────────────────────────────────────────────────────────────────────────

/** D1: the burst's last customer message (Meta's time) is older than 60 minutes. */
export function isStale(lastInboundAt: Date, now: Date, staleAfterMs: number = ENGINE_RULES.staleAfterMs): boolean {
  return now.getTime() - lastInboundAt.getTime() > staleAfterMs;
}

export const STALE_NOTE = 'El bot no pudo responder a tiempo: el último mensaje del cliente llegó hace más de 60 minutos. Retómala una persona.';

// ── D12 ─────────────────────────────────────────────────────────────────────────────────────────

export type UsageDecision =
  | { ok: true }
  | { ok: false; code: 'conversation_hourly_cap' | 'client_daily_budget'; note: string };

/**
 * D12: above either limit the bot goes quiet — the messages keep registering, the conversation goes
 * to a person (`tope_de_uso`) and an alert fires. `turnsLastHour` counts the turns that already ran
 * in the conversation in the last hour (not this one); `spentTodayUsd` the client's AI cost today.
 */
export function usageGate(input: { turnsLastHour: number; turnsPerHour: number; spentTodayUsd: number; dailyBudgetUsd: number }): UsageDecision {
  if (input.turnsLastHour >= input.turnsPerHour) {
    return { ok: false, code: 'conversation_hourly_cap', note: `El bot llegó a su tope de uso: ${input.turnsPerHour} turnos en una hora en esta conversación. Retómala una persona.` };
  }
  if (input.spentTodayUsd >= input.dailyBudgetUsd) {
    return { ok: false, code: 'client_daily_budget', note: `El bot llegó a su tope de uso: el presupuesto diario de IA del cliente (${input.dailyBudgetUsd} USD). Retómala una persona.` };
  }
  return { ok: true };
}

/** The start of the budget day (UTC) that `now` falls in. */
export function budgetDayStart(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}
