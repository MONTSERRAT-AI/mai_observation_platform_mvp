import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { isUniqueViolation, query, withTransaction } from '../db/client.js';
import { isConversationOwnedBy } from '../conversations/owner.js';
import { appendStep, finishTurn, type FinishTurnInput, type TurnKind } from '../agentTurns/repository.js';
import { DEFAULT_ASSISTANT_MODE, engineAvailability, getAssistantSettings, shadowAvailability } from '../assistant/mode.js';
import { confirmGate, dueAtAfter, ENGINE_RULES, whoAnswersGate, type ConfirmDecision, type WhoAnswers } from './rules.js';

/**
 * saas-3.4a — THE ENGINE'S QUEUE, on the 2.7 turn tables (design saas-1 §6). The database is the
 * queue: no broker, several engine processes can run side by side without coordinating.
 *
 *   enqueueInbound    (web: the registration hook) R1 — open the conversation's «waiting» turn, or
 *                     push it to 7 s after this message. One waiting turn per conversation (index).
 *   claimNextTurn     (engine) a due waiting turn — or a running one whose process died, with
 *                     attempts left — of an ALLOWED client, never two per conversation (R2: unique
 *                     index over running + sending) and at most 5 per client at a time.
 *   renewLease        (engine) every 30 s while the turn runs.
 *   whoAnswersNow     R5, strict.
 *   confirmBeforeOutput R6 in ONE transaction with the conversation locked: lease, R5, «did a newer
 *                     customer text arrive?»; then 'sending' (send mode) or 'drafted' (draft mode).
 *   sweepExpiredLeases §6.3 — out of attempts → failed; died while sending → unknown (never resent).
 *
 * Every time comes from the caller (src/engine/clock.ts), so the tests drive the rules on a
 * simulated clock. Isolation: every write is scoped by tenant AND client, a turn only opens on a
 * conversation the owner resolver gives to that client, and claims only see the listed clients.
 */

type Runner = Pick<PoolClient, 'query'>;
export type OutputMode = 'send' | 'draft';

export interface ClaimedTurn {
  id: string;
  tenantId: string;
  clientId: string;
  conversationId: string;
  channelAccountId: string | null;
  siteId: string | null;
  kind: TurnKind;
  outputMode: OutputMode;
  dueAt: Date;
  firstInboundAt: Date;
  lastInboundAt: Date;
  inboundMessageIds: string[];
  /** The newest customer text when the turn was taken (R6 compares against it). */
  cursorMessageId: string | null;
  leaseToken: string;
  leaseUntil: Date;
  attemptNo: number;
  startedAt: Date;
  createdAt: Date;
}

interface TurnDbRow {
  id: string; tenant_id: string; client_id: string; conversation_id: string; channel_account_id: string | null; site_id: string | null;
  kind: TurnKind; output_mode: OutputMode; due_at: Date; first_inbound_at: Date; last_inbound_at: Date; inbound_message_ids: string[];
  inbound_cursor_message_id: string | null; lease_token: string; lease_until: Date; attempt_no: number; started_at: Date; created_at: Date;
}

const TURN_COLUMNS = `t.id, t.tenant_id, t.client_id, t.conversation_id, t.channel_account_id, t.site_id, t.kind, t.output_mode, t.due_at,
  t.first_inbound_at, t.last_inbound_at, t.inbound_message_ids, t.inbound_cursor_message_id, t.lease_token, t.lease_until, t.attempt_no,
  t.started_at, t.created_at`;

function toClaimed(r: TurnDbRow): ClaimedTurn {
  return {
    id: r.id, tenantId: r.tenant_id, clientId: r.client_id, conversationId: r.conversation_id, channelAccountId: r.channel_account_id,
    siteId: r.site_id, kind: r.kind, outputMode: r.output_mode, dueAt: r.due_at, firstInboundAt: r.first_inbound_at,
    lastInboundAt: r.last_inbound_at, inboundMessageIds: r.inbound_message_ids, cursorMessageId: r.inbound_cursor_message_id,
    leaseToken: r.lease_token, leaseUntil: r.lease_until, attemptNo: r.attempt_no, startedAt: r.started_at, createdAt: r.created_at,
  };
}

// ── R1: the registration hook's write ───────────────────────────────────────────────────────────

export interface EnqueueInput {
  tenantId: string;
  clientId: string;
  conversationId: string;
  /** The customer text just registered (new, not a duplicate — R9 — and text — R10). */
  messageId: string;
  /** When it was registered (the wait runs from here). */
  registeredAt: Date;
  kind?: Exclude<TurnKind, 'replay'>;
  outputMode?: OutputMode;
}

export type EnqueueResult =
  | { ok: true; turnId: string; extended: boolean }
  | { ok: false; code: 'not_owner' | 'message_not_found' | 'waiting_turn_of_another_scope' };

/**
 * R1: opens the conversation's waiting turn (due 7 s after this message), or — when one is already
 * waiting — adds the message and moves its due time to 7 s after it. A message already in the
 * waiting turn changes nothing (R9). The first/last inbound times are Meta's (the message's
 * occurred_at), for the turn log's timings.
 */
export async function enqueueInbound(input: EnqueueInput): Promise<EnqueueResult> {
  if (!(await isConversationOwnedBy(input.tenantId, input.clientId, input.conversationId))) return { ok: false, code: 'not_owner' };
  const kind = input.kind ?? 'live';
  const outputMode = input.outputMode ?? (kind === 'shadow' ? 'draft' : 'send');
  const due = dueAtAfter(input.registeredAt);
  const r = await query<{ id: string; extended: boolean }>(
    `WITH m AS (
       SELECT occurred_at FROM handoff_messages WHERE id = $4 AND tenant_id = $1 AND conversation_id = $3 AND sender = 'user')
     INSERT INTO agent_turns AS t (tenant_id, client_id, conversation_id, channel_account_id, site_id, kind, output_mode, due_at,
                                   first_inbound_at, last_inbound_at, inbound_message_ids)
     SELECT c.tenant_id, $2, c.id,
            CASE WHEN c.client_id = $2 THEN c.channel_account_id END, CASE WHEN c.client_id = $2 THEN c.site_id END,
            $5, $6, $7, m.occurred_at, m.occurred_at, ARRAY[$4::uuid]
       FROM conversations c, m
      WHERE c.id = $3 AND c.tenant_id = $1
     ON CONFLICT (conversation_id) WHERE status = 'waiting' AND kind <> 'replay' DO UPDATE SET
       due_at = CASE WHEN $4::uuid = ANY(t.inbound_message_ids) THEN t.due_at ELSE GREATEST(t.due_at, EXCLUDED.due_at) END,
       first_inbound_at = LEAST(t.first_inbound_at, EXCLUDED.first_inbound_at),
       last_inbound_at = GREATEST(t.last_inbound_at, EXCLUDED.last_inbound_at),
       inbound_message_ids = CASE WHEN $4::uuid = ANY(t.inbound_message_ids) THEN t.inbound_message_ids ELSE t.inbound_message_ids || $4::uuid END
      WHERE t.tenant_id = EXCLUDED.tenant_id AND t.client_id = EXCLUDED.client_id AND t.kind = EXCLUDED.kind
     RETURNING t.id, (t.xmax <> 0) AS extended`,
    [input.tenantId, input.clientId, input.conversationId, input.messageId, kind, outputMode, due],
  );
  if (r.rows[0]) return { ok: true, turnId: r.rows[0].id, extended: r.rows[0].extended };
  // Nothing inserted or updated: the message is not this conversation's customer message, or the
  // waiting turn belongs to another kind/client (the switch moved between two messages).
  const exists = await query(`SELECT 1 FROM handoff_messages WHERE id = $1 AND tenant_id = $2 AND conversation_id = $3 AND sender = 'user'`,
    [input.messageId, input.tenantId, input.conversationId]);
  return { ok: false, code: exists.rowCount ? 'waiting_turn_of_another_scope' : 'message_not_found' };
}

// ── claim and lease ─────────────────────────────────────────────────────────────────────────────

export interface ClaimOptions {
  /** The clients this process may serve, every kind (src/assistant/mode.ts engineClientIds). */
  clientIds: string[];
  /**
   * saas-S: clients whose SHADOW turns only (kind 'shadow', output 'draft') this process may take
   * (src/assistant/mode.ts engineShadowClientIds). In production this is the only engine work.
   */
  shadowClientIds?: string[];
  now: Date;
  clientConcurrency?: number;
  maxAttempts?: number;
  leaseMs?: number;
}

/**
 * Takes ONE turn: a due waiting turn, or a running turn whose lease ran out with attempts left
 * (recovery first). Never a conversation with another turn running or sending (R2), never above the
 * per-client cap, never a client outside `clientIds`. Marks the newest customer text as the
 * turn's cursor (R6). Returns null when there is nothing to take.
 */
export async function claimNextTurn(opts: ClaimOptions): Promise<ClaimedTurn | null> {
  const shadowIds = opts.shadowClientIds ?? [];
  if (opts.clientIds.length === 0 && shadowIds.length === 0) return null;
  const token = randomUUID();
  try {
    const r = await query<TurnDbRow>(
      `WITH cand AS (
         SELECT t.id FROM agent_turns t
          WHERE (t.client_id = ANY($1::uuid[]) OR (t.kind = 'shadow' AND t.output_mode = 'draft' AND t.client_id = ANY($7::uuid[])))
            AND t.kind <> 'replay'
            AND ((t.status = 'waiting' AND t.due_at <= $2)
              OR (t.status = 'running' AND t.lease_until < $2 AND t.attempt_no < $4))
            AND NOT EXISTS (SELECT 1 FROM agent_turns a
                             WHERE a.conversation_id = t.conversation_id AND a.id <> t.id
                               AND a.status IN ('running','sending') AND a.kind <> 'replay')
            AND (SELECT count(*) FROM agent_turns a
                  WHERE a.tenant_id = t.tenant_id AND a.client_id = t.client_id AND a.id <> t.id
                    AND a.status IN ('running','sending') AND a.lease_until >= $2) < $5
          ORDER BY (t.status = 'running') DESC, t.due_at, t.id
          LIMIT 1
          FOR UPDATE OF t SKIP LOCKED)
       UPDATE agent_turns t
          SET status = 'running', lease_token = $3, lease_until = $2::timestamptz + make_interval(secs => $6),
              attempt_no = t.attempt_no + 1, started_at = $2,
              inbound_cursor_message_id = (
                SELECT m.id FROM handoff_messages m
                 WHERE m.tenant_id = t.tenant_id AND m.conversation_id = t.conversation_id AND m.sender = 'user' AND m.content_type = 'text'
                 ORDER BY m.created_at DESC, m.id DESC LIMIT 1)
         FROM cand WHERE t.id = cand.id
       RETURNING ${TURN_COLUMNS}`,
      [opts.clientIds, opts.now, token, opts.maxAttempts ?? ENGINE_RULES.maxAttempts, opts.clientConcurrency ?? ENGINE_RULES.clientConcurrency,
        (opts.leaseMs ?? ENGINE_RULES.leaseMs) / 1000, shadowIds],
    );
    return r.rows[0] ? toClaimed(r.rows[0]) : null;
  } catch (err) {
    // R2's index is the last word: a concurrent claim of the same conversation lost the race.
    if (isUniqueViolation(err)) return null;
    throw err;
  }
}

/** Extends the lease while the turn runs. False → another process took it (or it ended): stop. */
export async function renewLease(turn: Pick<ClaimedTurn, 'id' | 'tenantId' | 'clientId' | 'leaseToken'>, now: Date, leaseMs: number = ENGINE_RULES.leaseMs): Promise<boolean> {
  const r = await query(
    `UPDATE agent_turns SET lease_until = $5::timestamptz + make_interval(secs => $6)
      WHERE id = $1 AND tenant_id = $2 AND client_id = $3 AND lease_token = $4 AND status IN ('running','sending')`,
    [turn.id, turn.tenantId, turn.clientId, turn.leaseToken, now, leaseMs / 1000],
  );
  return (r.rowCount ?? 0) > 0;
}

/** On shutdown: give the turn back at once (lease expires now) so another process retries it. */
export async function releaseLease(turn: Pick<ClaimedTurn, 'id' | 'tenantId' | 'clientId' | 'leaseToken'>, now: Date): Promise<boolean> {
  const r = await query(
    `UPDATE agent_turns SET lease_until = $5
      WHERE id = $1 AND tenant_id = $2 AND client_id = $3 AND lease_token = $4 AND status = 'running'`,
    [turn.id, turn.tenantId, turn.clientId, turn.leaseToken, now],
  );
  return (r.rowCount ?? 0) > 0;
}

export async function leaseHeld(turn: Pick<ClaimedTurn, 'id' | 'tenantId' | 'clientId' | 'leaseToken'>, db?: Runner, lock = false): Promise<boolean> {
  const sql = `SELECT 1 FROM agent_turns WHERE id = $1 AND tenant_id = $2 AND client_id = $3 AND lease_token = $4 AND status = 'running'${lock ? ' FOR UPDATE' : ''}`;
  const params = [turn.id, turn.tenantId, turn.clientId, turn.leaseToken];
  const r = db ? await db.query(sql, params) : await query(sql, params);
  return (r.rowCount ?? 0) > 0;
}

// ── R5 ──────────────────────────────────────────────────────────────────────────────────────────

/**
 * R5, strict: reads the conversation's mode, its owner and the client's switch. Anything that cannot
 * be read means «do not answer» (unlike two of n8n's four checks, which assumed 'bot'). With `lock`,
 * the conversation row is locked (FOR UPDATE) — transitionMode takes the same lock, so a person
 * taking the conversation and the engine's last check are serialized.
 */
export async function whoAnswersNow(turn: Pick<ClaimedTurn, 'tenantId' | 'clientId' | 'conversationId' | 'kind'>, db?: Runner, lock = false, env: NodeJS.ProcessEnv = process.env, expectMode: 'bot' | 'pending' = 'bot', atClaim = false): Promise<WhoAnswers> {
  let conversationMode: string | null = null;
  let owned: boolean | null = null;
  let switchMode: string | null = null;
  let engineAvailable: boolean | null = null;
  try {
    const sql = `SELECT mode FROM conversations WHERE id = $1 AND tenant_id = $2${lock ? ' FOR UPDATE' : ''}`;
    const c = db ? await db.query<{ mode: string }>(sql, [turn.conversationId, turn.tenantId]) : await query<{ mode: string }>(sql, [turn.conversationId, turn.tenantId]);
    conversationMode = c.rows[0]?.mode ?? null;
    owned = await isConversationOwnedBy(turn.tenantId, turn.clientId, turn.conversationId, db);
    if (turn.kind !== 'replay') {
      switchMode = (await getAssistantSettings(turn.tenantId, turn.clientId, db))?.mode ?? DEFAULT_ASSISTANT_MODE;
      // saas-S: a shadow turn needs the client on the shadow list; a live one, the engine itself.
      engineAvailable = turn.kind === 'shadow' ? shadowAvailability(turn.clientId, env).available : engineAvailability(turn.clientId, env).available;
    }
  } catch {
    return { ok: false, code: 'unreadable' };
  }
  return whoAnswersGate({ kind: turn.kind, owned, conversationMode, switchMode, engineAvailable, expectMode, atClaim });
}

// ── R6 ──────────────────────────────────────────────────────────────────────────────────────────

/** A customer text this turn has not seen: a newer waiting turn, or a text registered after the cursor. */
export async function newerInbound(db: Runner, turn: ClaimedTurn): Promise<boolean> {
  const r = await db.query<{ newer: boolean }>(
    `SELECT EXISTS (
              SELECT 1 FROM agent_turns w
               WHERE w.conversation_id = $2 AND w.tenant_id = $1 AND w.status = 'waiting' AND w.kind <> 'replay' AND w.id <> $3)
         OR EXISTS (
              SELECT 1 FROM handoff_messages m
               WHERE m.tenant_id = $1 AND m.conversation_id = $2 AND m.sender = 'user' AND m.content_type = 'text'
                 AND ($4::uuid IS NULL OR (m.created_at, m.id) > (SELECT cm.created_at, cm.id FROM handoff_messages cm WHERE cm.id = $4))) AS newer`,
    [turn.tenantId, turn.conversationId, turn.id, turn.cursorMessageId],
  );
  return r.rows[0]?.newer ?? true;
}

export interface ConfirmInput {
  turn: ClaimedTurn;
  now: Date;
  /** The reply (recorded in the 'send' step of a draft; the sender gets it in send mode). */
  text: string;
  /** Closing fields for a superseded / skipped / drafted turn. */
  finish?: Omit<FinishTurnInput, 'tenantId' | 'clientId' | 'turnId' | 'status' | 'leaseToken'>;
  /** Next step number for the draft's 'send' step. */
  nextSeq: number;
  /** How a turn that may not answer ends: 'escalated' when its own tool moved the conversation to a person. */
  skippedAs?: 'skipped_mode' | 'escalated';
  env?: NodeJS.ProcessEnv;
}

export type ConfirmOutcome = ConfirmDecision & { status: 'sending' | 'drafted' | 'superseded' | 'skipped_mode' | 'escalated' | null };

/**
 * R6 — the confirmation point, in ONE transaction with the conversation row locked:
 *   lease still ours → R5 (mode, owner, switch) → «a newer customer text?» → then
 *   - send mode: status 'sending' (the caller sends right after; a crash from here on is never resent);
 *   - draft mode: the reply goes into a 'send' step marked draft and the turn ends 'drafted' — nothing
 *     reaches the customer or the Inbox;
 *   - superseded: the turn ends 'superseded' and its messages join the waiting turn, which answers all;
 *   - skipped_mode: the turn ends without answering.
 */
export async function confirmBeforeOutput(input: ConfirmInput): Promise<ConfirmOutcome> {
  const { turn } = input;
  return withTransaction(async (db) => {
    // Lock order: conversation, then the turn (transitionMode locks the conversation first too).
    const who = await whoAnswersNow(turn, db, true, input.env);
    const held = await leaseHeld(turn, db, true);
    const newer = held && who.ok ? await newerInbound(db, turn) : false;
    const decision = confirmGate({ leaseHeld: held, whoAnswers: who, newerInbound: newer });
    const close = (status: 'superseded' | 'skipped_mode' | 'escalated' | 'drafted', extra: Partial<FinishTurnInput> = {}) =>
      finishTurn({ ...input.finish, ...extra, tenantId: turn.tenantId, clientId: turn.clientId, turnId: turn.id, status, leaseToken: turn.leaseToken }, db);
    switch (decision.action) {
      case 'lost_lease':
        return { ...decision, status: null };
      case 'skipped_mode': {
        const as = input.skippedAs ?? 'skipped_mode';
        await close(as, { errorCode: as === 'escalated' ? null : decision.code });
        return { ...decision, status: as };
      }
      case 'superseded':
        await close('superseded');
        // The burst this turn consumed joins the waiting turn, so the next turn's log shows it all.
        await db.query(
          `UPDATE agent_turns w SET inbound_message_ids = ARRAY(SELECT DISTINCT unnest(w.inbound_message_ids || $3::uuid[])),
                                   first_inbound_at = LEAST(w.first_inbound_at, $4)
            WHERE w.conversation_id = $2 AND w.tenant_id = $1 AND w.status = 'waiting' AND w.kind <> 'replay'`,
          [turn.tenantId, turn.conversationId, turn.inboundMessageIds, turn.firstInboundAt]);
        return { ...decision, status: 'superseded' };
      case 'proceed':
        if (turn.outputMode === 'draft') {
          // saas-S: the conversation's mode when the draft was recorded (a shadow draft may land on a
          // conversation n8n escalated or a person took meanwhile — the review flags it).
          const mode = turn.kind === 'shadow'
            ? (await db.query<{ mode: string }>(`SELECT mode FROM conversations WHERE id = $1 AND tenant_id = $2`, [turn.conversationId, turn.tenantId])).rows[0]?.mode ?? null
            : undefined;
          await appendStep({ tenantId: turn.tenantId, clientId: turn.clientId, turnId: turn.id, seq: input.nextSeq, kind: 'send', name: 'draft',
            startedAt: input.now, durationMs: 0, ok: true, payload: { mode: 'draft', text: input.text, ...(mode !== undefined ? { conversation_mode: mode } : {}) } }, db);
          await close('drafted');
          return { ...decision, status: 'drafted' };
        }
        await db.query(`UPDATE agent_turns SET status = 'sending' WHERE id = $1 AND tenant_id = $2 AND client_id = $3 AND lease_token = $4`,
          [turn.id, turn.tenantId, turn.clientId, turn.leaseToken]);
        return { ...decision, status: 'sending' };
    }
  });
}

export type HandoffNoticeDecision = 'send' | 'drafted' | 'skip' | 'lost_lease';

/**
 * saas-3.6 — the confirmation point of the HANDOFF NOTICE (the «una persona del equipo sigue» text
 * after an escalation), in one transaction with the conversation row locked:
 *   lease still ours → the conversation is exactly 'pending' (escalated, nobody took it: a person
 *   handling it — 'human' — or an escalation that did not happen — still 'bot' — means no notice),
 *   the owner and the switch as in R5 → then
 *   - send mode: status 'sending' (never retried after a crash, §6.3); the caller sends and closes the
 *     turn with its own status (escalated, stale, capped, failed);
 *   - draft mode: the notice goes into a 'send' step marked draft; the caller closes the turn.
 * A newer customer text does not supersede the notice: the next turn would not answer (the
 * conversation is a person's now), so the notice is the last thing the bot says.
 */
export async function prepareHandoffNotice(input: { turn: ClaimedTurn; now: Date; text: string; nextSeq: number; env?: NodeJS.ProcessEnv }): Promise<HandoffNoticeDecision> {
  const { turn } = input;
  return withTransaction(async (db) => {
    const who = await whoAnswersNow(turn, db, true, input.env, 'pending');
    const held = await leaseHeld(turn, db, true);
    if (!held) return 'lost_lease';
    if (!who.ok) return 'skip';
    if (turn.outputMode === 'draft') {
      await appendStep({ tenantId: turn.tenantId, clientId: turn.clientId, turnId: turn.id, seq: input.nextSeq, kind: 'send', name: 'draft',
        startedAt: input.now, durationMs: 0, ok: true, payload: { mode: 'draft', text: input.text, handoff_notice: true } }, db);
      return 'drafted';
    }
    await db.query(`UPDATE agent_turns SET status = 'sending' WHERE id = $1 AND tenant_id = $2 AND client_id = $3 AND lease_token = $4`,
      [turn.id, turn.tenantId, turn.clientId, turn.leaseToken]);
    return 'send';
  });
}

/** Closes a turn (status other than the queue's own), only while its lease is still ours. */
export async function closeTurn(turn: ClaimedTurn, input: Omit<FinishTurnInput, 'tenantId' | 'clientId' | 'turnId' | 'leaseToken'>): Promise<boolean> {
  return finishTurn({ ...input, tenantId: turn.tenantId, clientId: turn.clientId, turnId: turn.id, leaseToken: turn.leaseToken });
}

/** The step number after the last one written (a retried turn keeps appending). */
export async function nextStepSeq(turn: Pick<ClaimedTurn, 'id' | 'tenantId' | 'clientId'>): Promise<number> {
  const r = await query<{ next: number }>(
    `SELECT COALESCE(max(seq) + 1, 0)::int AS next FROM agent_turn_steps WHERE turn_id = $1 AND tenant_id = $2 AND client_id = $3`,
    [turn.id, turn.tenantId, turn.clientId]);
  return r.rows[0]?.next ?? 0;
}

// ── D12 inputs ──────────────────────────────────────────────────────────────────────────────────

export interface UsageNumbers {
  turnsLastHour: number;
  spentTodayUsd: number;
  turnsPerHour: number;
  dailyBudgetUsd: number;
}

/**
 * D12: the turns that already ran in this conversation in the last hour (not this one), the
 * client's AI cost since the start of the UTC day, and the client's limits (settings row, else the
 * defaults). Live and shadow turns both spend real model money; replays are excluded.
 */
export async function usageNumbers(turn: Pick<ClaimedTurn, 'id' | 'tenantId' | 'clientId' | 'conversationId'>, now: Date, dayStart: Date): Promise<UsageNumbers> {
  const r = await query<{ turns: number; spent: string; per_hour: number | null; budget: string | null }>(
    `SELECT (SELECT count(*)::int FROM agent_turns a
              WHERE a.tenant_id = $1 AND a.client_id = $2 AND a.conversation_id = $3 AND a.id <> $4
                AND a.kind <> 'replay' AND a.started_at IS NOT NULL AND a.started_at > $5::timestamptz - interval '1 hour' AND a.started_at <= $5) AS turns,
            (SELECT COALESCE(sum(a.cost_usd), 0) FROM agent_turns a
              WHERE a.tenant_id = $1 AND a.client_id = $2 AND a.kind <> 'replay' AND a.created_at >= $6) AS spent,
            s.turns_per_conversation_hour AS per_hour, s.daily_budget_usd AS budget
       FROM (SELECT 1) one
       LEFT JOIN client_assistant_settings s ON s.tenant_id = $1 AND s.client_id = $2`,
    [turn.tenantId, turn.clientId, turn.conversationId, turn.id, now, dayStart]);
  const row = r.rows[0];
  return {
    turnsLastHour: row?.turns ?? 0,
    spentTodayUsd: Number(row?.spent ?? 0),
    turnsPerHour: row?.per_hour ?? ENGINE_RULES.turnsPerConversationHour,
    dailyBudgetUsd: row?.budget != null ? Number(row.budget) : ENGINE_RULES.dailyBudgetUsd,
  };
}

// ── §6.3: expired leases ────────────────────────────────────────────────────────────────────────

export interface ExpiredTurn {
  id: string;
  tenantId: string;
  clientId: string;
  conversationId: string;
  kind: TurnKind;
  outcome: 'failed' | 'unknown';
}

/**
 * Settles the turns whose process died for good:
 *   - 'sending' with an expired lease → 'unknown' («sin confirmar»): never resent;
 *   - 'running' with an expired lease and no attempts left → 'failed'.
 * (A 'running' turn with attempts left is retried by claimNextTurn instead.)
 */
export async function sweepExpiredLeases(opts: { clientIds: string[]; now: Date; maxAttempts?: number }): Promise<ExpiredTurn[]> {
  if (opts.clientIds.length === 0) return [];
  const r = await query<{ id: string; tenant_id: string; client_id: string; conversation_id: string; status: string; kind: TurnKind }>(
    `UPDATE agent_turns t
        SET status = CASE WHEN t.status = 'sending' THEN 'unknown' ELSE 'failed' END,
            error_code = CASE WHEN t.status = 'sending' THEN 'send_unconfirmed' ELSE 'lease_expired' END,
            error_detail = CASE WHEN t.status = 'sending'
              THEN 'El proceso se detuvo mientras enviaba: no se reenvía. El estado de entrega de Meta lo confirmará.'
              ELSE 'El turno se detuvo ' || t.attempt_no || ' veces sin terminar.' END,
            finished_at = $2, lease_token = NULL, lease_until = NULL
      WHERE t.client_id = ANY($1::uuid[]) AND t.kind <> 'replay' AND t.lease_until < $2
        AND (t.status = 'sending' OR (t.status = 'running' AND t.attempt_no >= $3))
     RETURNING t.id, t.tenant_id, t.client_id, t.conversation_id, t.status, t.kind`,
    [opts.clientIds, opts.now, opts.maxAttempts ?? ENGINE_RULES.maxAttempts]);
  return r.rows.map((x) => ({ id: x.id, tenantId: x.tenant_id, clientId: x.client_id, conversationId: x.conversation_id, kind: x.kind, outcome: x.status === 'unknown' ? 'unknown' : 'failed' }));
}

/** Running turns that have been at it longer than the «stuck» limit (their lease is still renewed). */
export async function stuckTurns(opts: { clientIds: string[]; now: Date; stuckAfterMs?: number }): Promise<Array<{ id: string; tenantId: string; clientId: string; kind: TurnKind }>> {
  if (opts.clientIds.length === 0) return [];
  const r = await query<{ id: string; tenant_id: string; client_id: string; kind: TurnKind }>(
    `SELECT id, tenant_id, client_id, kind FROM agent_turns
      WHERE client_id = ANY($1::uuid[]) AND kind <> 'replay' AND status IN ('running','sending')
        AND started_at < $2::timestamptz - make_interval(secs => $3) AND lease_until >= $2`,
    [opts.clientIds, opts.now, (opts.stuckAfterMs ?? ENGINE_RULES.stuckAfterMs) / 1000]);
  return r.rows.map((x) => ({ id: x.id, tenantId: x.tenant_id, clientId: x.client_id, kind: x.kind }));
}

/** The age of the oldest due waiting turn of the listed clients, in ms (0 = none): a health signal. */
export async function oldestDueAgeMs(opts: { clientIds: string[]; now: Date }): Promise<number> {
  if (opts.clientIds.length === 0) return 0;
  const r = await query<{ due_at: Date | null }>(
    `SELECT min(due_at) AS due_at FROM agent_turns WHERE client_id = ANY($1::uuid[]) AND status = 'waiting' AND kind <> 'replay' AND due_at <= $2`,
    [opts.clientIds, opts.now]);
  const due = r.rows[0]?.due_at;
  return due ? Math.max(0, opts.now.getTime() - due.getTime()) : 0;
}
