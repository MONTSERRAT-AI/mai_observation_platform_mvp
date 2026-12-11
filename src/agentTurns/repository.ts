import type { PoolClient } from 'pg';
import { query } from '../db/client.js';
import { isConversationOwnedBy } from '../conversations/owner.js';

/** A pool or a transaction's client (saas-3.4a: the engine writes some steps inside its R6 transaction). */
type Runner = Pick<PoolClient, 'query'>;
const run = <R extends Record<string, unknown>>(db: Runner | undefined, sql: string, params: unknown[]) =>
  db ? db.query<R>(sql, params) : query<R>(sql, params);

/**
 * saas-2.7 — the turn log's data access (design saas-1 §11.1, appendix A-4). The engine (saas-3.4,
 * src/engine/) writes its steps and closes its turns through it; the queue itself (waiting, claim,
 * lease, confirmation) lives in src/engine/queue.ts.
 *
 * Isolation (§13.1): every function takes tenant AND client and filters by both. A turn can only be
 * opened on a conversation the owner resolver (src/conversations/owner.ts) says belongs to exactly
 * that client. Steps inherit the turn's tenant + client through the composite FK.
 *
 * Texts (prompt, tool inputs/outputs) go only in a step's `payload`, cut to 64 KB, and are purged
 * after 90 days by `purgeTurnPayloads` — which nothing schedules yet: during the equivalence phase
 * the design keeps them until phase 7.
 */

export type TurnKind = 'live' | 'shadow' | 'replay';
export type TurnStatus = 'waiting' | 'running' | 'sending' | 'sent' | 'drafted' | 'superseded' | 'skipped_mode' | 'escalated' | 'failed' | 'unknown' | 'stale' | 'capped';
export type StepKind = 'model_call' | 'tool_call' | 'send' | 'error';

export const PAYLOAD_MAX_BYTES = 64 * 1024;
export const PAYLOAD_RETENTION_DAYS = 90;

export class TurnScopeError extends Error {
  constructor() {
    super('conversation not owned by this client');
    this.name = 'TurnScopeError';
  }
}

export interface CreateTurnInput {
  tenantId: string;
  clientId: string;
  conversationId: string;
  channelAccountId?: string | null;
  siteId?: string | null;
  kind?: TurnKind;
  dueAt: Date;
  firstInboundAt: Date;
  lastInboundAt: Date;
  inboundMessageIds?: string[];
}

export async function createTurn(input: CreateTurnInput): Promise<{ id: string }> {
  if (!(await isConversationOwnedBy(input.tenantId, input.clientId, input.conversationId))) throw new TurnScopeError();
  const r = await query<{ id: string }>(
    `INSERT INTO agent_turns (tenant_id, client_id, conversation_id, channel_account_id, site_id, kind, due_at, first_inbound_at, last_inbound_at, inbound_message_ids)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::uuid[]) RETURNING id`,
    [input.tenantId, input.clientId, input.conversationId, input.channelAccountId ?? null, input.siteId ?? null, input.kind ?? 'live',
      input.dueAt, input.firstInboundAt, input.lastInboundAt, input.inboundMessageIds ?? []],
  );
  return r.rows[0];
}

/** Cuts a payload to fit 64 KB: long strings are shortened first, then the whole is replaced by a note. */
export function capPayload(payload: unknown): Record<string, unknown> | null {
  if (payload === undefined || payload === null) return null;
  const wrap = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : { value: v });
  let obj = wrap(payload);
  const size = (v: unknown) => Buffer.byteLength(JSON.stringify(v), 'utf8');
  if (size(obj) <= PAYLOAD_MAX_BYTES) return obj;
  const shorten = (v: unknown, max: number): unknown =>
    typeof v === 'string' ? (v.length > max ? `${v.slice(0, max)}…[recortado]` : v)
      : Array.isArray(v) ? v.map((x) => shorten(x, max))
        : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, shorten(x, max)])) : v;
  for (const max of [8000, 2000, 500]) {
    obj = wrap(shorten(obj, max));
    if (size(obj) <= PAYLOAD_MAX_BYTES) return { ...obj, truncated: true };
  }
  return { truncated: true, note: 'payload demasiado grande' };
}

export interface AppendStepInput {
  tenantId: string;
  clientId: string;
  turnId: string;
  seq: number;
  kind: StepKind;
  name: string;
  startedAt: Date;
  durationMs?: number | null;
  ok: boolean;
  errorCode?: string | null;
  payload?: unknown;
  model?: { provider: string; model: string; requestId?: string | null; tokensIn: number; tokensCached: number; tokensOut: number; tokensReasoning: number; tariff: Record<string, unknown>; costUsd: number | null };
}

export async function appendStep(input: AppendStepInput, db?: Runner): Promise<{ id: string }> {
  const m = input.model;
  const r = await run<{ id: string }>(db,
    `INSERT INTO agent_turn_steps (tenant_id, client_id, turn_id, seq, kind, name, started_at, duration_ms, ok, error_code, payload,
                                   provider, model, request_id, tokens_in, tokens_cached, tokens_out, tokens_reasoning, tariff_snapshot, cost_usd)
     SELECT $1, $2, t.id, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12, $13, $14, $15, $16, $17, $18, $19::jsonb, $20
       FROM agent_turns t WHERE t.id = $3 AND t.tenant_id = $1 AND t.client_id = $2
     RETURNING id`,
    [input.tenantId, input.clientId, input.turnId, input.seq, input.kind, input.name.slice(0, 80), input.startedAt, input.durationMs ?? null, input.ok,
      input.errorCode ?? null, JSON.stringify(capPayload(input.payload)),
      m?.provider ?? null, m?.model ?? null, m?.requestId ?? null, m?.tokensIn ?? null, m?.tokensCached ?? null, m?.tokensOut ?? null, m?.tokensReasoning ?? null,
      m ? JSON.stringify(m.tariff) : null, m?.costUsd ?? null],
  );
  if (!r.rows[0]) throw new TurnScopeError();
  return r.rows[0];
}

export interface FinishTurnInput {
  tenantId: string;
  clientId: string;
  turnId: string;
  status: Exclude<TurnStatus, 'waiting' | 'running' | 'sending'>;
  replyMessageId?: string | null;
  contextMessageIds?: string[];
  versions?: { core?: string; pack?: string; configVersionId?: string; promptHash?: string };
  timings?: Record<string, number>;
  errorCode?: string | null;
  errorDetail?: string | null;
  metaCostUsd?: number | null;
  /** saas-3.4a: only close the turn while this lease is still the turn's (a process that lost it changes nothing). */
  leaseToken?: string;
}

/** Closes a turn; its token and cost totals are the sum of its model calls. */
export async function finishTurn(input: FinishTurnInput, db?: Runner): Promise<boolean> {
  const r = await run(db,
    `UPDATE agent_turns t SET status = $4, reply_message_id = $5, context_message_ids = COALESCE($6::uuid[], t.context_message_ids),
            core_version = COALESCE($7, t.core_version), pack_version = COALESCE($8, t.pack_version),
            config_version_id = COALESCE($9, t.config_version_id), prompt_hash = COALESCE($10, t.prompt_hash),
            timings = COALESCE($11::jsonb, t.timings), error_code = $12, error_detail = $13, meta_cost_usd = $14,
            tokens_in = s.tin, tokens_cached = s.tca, tokens_out = s.tout, tokens_reasoning = s.trs, cost_usd = s.cost,
            finished_at = now(), lease_token = NULL, lease_until = NULL
       FROM (SELECT COALESCE(sum(tokens_in),0)::int tin, COALESCE(sum(tokens_cached),0)::int tca, COALESCE(sum(tokens_out),0)::int tout,
                    COALESCE(sum(tokens_reasoning),0)::int trs, COALESCE(sum(cost_usd),0) cost
               FROM agent_turn_steps WHERE turn_id = $3 AND tenant_id = $1 AND client_id = $2 AND kind = 'model_call') s
      WHERE t.id = $3 AND t.tenant_id = $1 AND t.client_id = $2 AND ($15::uuid IS NULL OR t.lease_token = $15::uuid)`,
    [input.tenantId, input.clientId, input.turnId, input.status, input.replyMessageId ?? null, input.contextMessageIds ?? null,
      input.versions?.core ?? null, input.versions?.pack ?? null, input.versions?.configVersionId ?? null, input.versions?.promptHash ?? null,
      input.timings ? JSON.stringify(input.timings) : null, input.errorCode ?? null, input.errorDetail?.slice(0, 500) ?? null, input.metaCostUsd ?? null,
      input.leaseToken ?? null],
  );
  return (r.rowCount ?? 0) > 0;
}

export interface TurnRow {
  id: string;
  conversation_id: string;
  kind: TurnKind;
  status: TurnStatus;
  tokens_in: number;
  tokens_out: number;
  cost_usd: string;
  error_code: string | null;
  created_at: Date;
  finished_at: Date | null;
}

export async function getTurn(tenantId: string, clientId: string, turnId: string): Promise<(TurnRow & { steps: Array<{ seq: number; kind: StepKind; name: string; ok: boolean; payload: unknown }> }) | null> {
  const t = (await query<TurnRow>(
    `SELECT id, conversation_id, kind, status, tokens_in, tokens_out, cost_usd, error_code, created_at, finished_at
       FROM agent_turns WHERE id = $3 AND tenant_id = $1 AND client_id = $2`, [tenantId, clientId, turnId])).rows[0];
  if (!t) return null;
  const steps = (await query<{ seq: number; kind: StepKind; name: string; ok: boolean; payload: unknown }>(
    `SELECT seq, kind, name, ok, payload FROM agent_turn_steps WHERE turn_id = $3 AND tenant_id = $1 AND client_id = $2 ORDER BY seq`,
    [tenantId, clientId, turnId])).rows;
  return { ...t, steps };
}

export interface MonthlyUsage {
  month: string;
  turns: number;
  replies: number;
  tokens_in: string;
  tokens_out: string;
  cost_usd: string;
  meta_cost_usd: string;
}

/** The client's usage per month (live turns only), newest first — the input of the cap and billing. */
export async function monthlyUsage(tenantId: string, clientId: string): Promise<MonthlyUsage[]> {
  return (await query<MonthlyUsage>(
    `SELECT to_char(month, 'YYYY-MM') AS month, turns, replies, tokens_in, tokens_out, cost_usd, meta_cost_usd
       FROM agent_usage_monthly WHERE tenant_id = $1 AND client_id = $2 ORDER BY month DESC`, [tenantId, clientId])).rows;
}

/** Empties step texts older than the retention (numbers stay). Not scheduled yet (see header). */
export async function purgeTurnPayloads(olderThanDays = PAYLOAD_RETENTION_DAYS, batch = 1000): Promise<number> {
  const r = await query(
    `UPDATE agent_turn_steps SET payload = NULL, payload_purged_at = now()
      WHERE id IN (SELECT id FROM agent_turn_steps WHERE payload IS NOT NULL AND created_at < now() - make_interval(days => $1) LIMIT $2)`,
    [olderThanDays, batch],
  );
  return r.rowCount ?? 0;
}
