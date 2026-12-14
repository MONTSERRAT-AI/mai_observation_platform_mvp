import { query } from '../db/client.js';
import type { CheckReport } from './checks.js';
import type { TranscriptLine } from './customer.js';
import type { JudgeOut } from './judge.js';
import type { CostRole } from './cost.js';

/**
 * saas-3.5 — THE RESULTS, kept in mai_eval itself (plan §6). Not a migration: these tables exist only
 * in the evaluation database, created by `scenario-eval setup`, and disappear with it at teardown.
 * Every conversation here is synthetic (fixtures + simulated customers), so its transcript may be kept.
 *
 * eval_spend is the budget's ledger: each model call of every run, so the brake starts from what was
 * already spent across runs (pilot + calibration + full run share one 10 USD).
 */

export const RESULTS_DDL = `
CREATE TABLE IF NOT EXISTS eval_runs (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind        text NOT NULL CHECK (kind IN ('pilot', 'full', 'calibration', 'subset')),
  started_at  timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  stopped_by_budget boolean NOT NULL DEFAULT false,
  notes       text
);
CREATE TABLE IF NOT EXISTS eval_conversations (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id      uuid NOT NULL REFERENCES eval_runs(id) ON DELETE CASCADE,
  case_key    text NOT NULL,
  variant     text NOT NULL DEFAULT 'original',
  started_at  timestamptz NOT NULL DEFAULT now(),
  status      text NOT NULL CHECK (status IN ('done', 'error')),
  error       text,
  transcript  jsonb NOT NULL DEFAULT '[]',
  checks      jsonb,
  verdict     jsonb,
  turns       int NOT NULL DEFAULT 0,
  engine_turns int NOT NULL DEFAULT 0,
  native_button_queued boolean,
  cost_engine_usd   numeric(12, 6) NOT NULL DEFAULT 0,
  cost_customer_usd numeric(12, 6) NOT NULL DEFAULT 0,
  cost_judge_usd    numeric(12, 6) NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS eval_conversations_run ON eval_conversations (run_id);
CREATE TABLE IF NOT EXISTS eval_spend (
  id       bigserial PRIMARY KEY,
  run_id   uuid REFERENCES eval_runs(id) ON DELETE SET NULL,
  case_key text,
  role     text NOT NULL CHECK (role IN ('engine', 'customer', 'judge')),
  model    text NOT NULL,
  usd      numeric(12, 6) NOT NULL,
  at       timestamptz NOT NULL DEFAULT now()
);
`;

export async function ensureResultTables(): Promise<void> {
  await query(RESULTS_DDL);
}

export async function totalSpentUsd(): Promise<number> {
  const r = await query<{ usd: string | null }>(`SELECT sum(usd)::text usd FROM eval_spend`);
  return Number(r.rows[0]?.usd ?? 0);
}

export async function recordSpend(runId: string, caseKey: string | null, role: CostRole, model: string, usd: number): Promise<void> {
  await query(`INSERT INTO eval_spend (run_id, case_key, role, model, usd) VALUES ($1, $2, $3, $4, $5)`, [runId, caseKey, role, model, usd]);
}

export async function startRun(kind: 'pilot' | 'full' | 'calibration' | 'subset', notes: string | null = null): Promise<string> {
  return (await query<{ id: string }>(`INSERT INTO eval_runs (kind, notes) VALUES ($1, $2) RETURNING id`, [kind, notes])).rows[0].id;
}

export async function finishRun(runId: string, stoppedByBudget: boolean): Promise<void> {
  await query(`UPDATE eval_runs SET finished_at = now(), stopped_by_budget = $2 WHERE id = $1`, [runId, stoppedByBudget]);
}

export interface ConversationRecord {
  runId: string;
  caseKey: string;
  variant?: string;
  status: 'done' | 'error';
  error?: string | null;
  transcript: TranscriptLine[];
  checks?: CheckReport | null;
  verdict?: JudgeOut | null;
  turns: number;
  engineTurns: number;
  nativeButtonQueued?: boolean | null;
  cost: Record<CostRole, number>;
  startedAt: Date;
}

export async function saveConversation(r: ConversationRecord): Promise<string> {
  return (await query<{ id: string }>(
    `INSERT INTO eval_conversations (run_id, case_key, variant, status, error, transcript, checks, verdict, turns, engine_turns,
       native_button_queued, cost_engine_usd, cost_customer_usd, cost_judge_usd, started_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15) RETURNING id`,
    [r.runId, r.caseKey, r.variant ?? 'original', r.status, r.error ?? null, JSON.stringify(r.transcript),
      r.checks ? JSON.stringify(r.checks) : null, r.verdict ? JSON.stringify(r.verdict) : null, r.turns, r.engineTurns,
      r.nativeButtonQueued ?? null, r.cost.engine, r.cost.customer, r.cost.judge, r.startedAt])).rows[0].id;
}

export interface StoredConversation {
  id: string;
  runId: string;
  caseKey: string;
  variant: string;
  status: string;
  error: string | null;
  transcript: TranscriptLine[];
  checks: CheckReport | null;
  verdict: JudgeOut | null;
  turns: number;
  engineTurns: number;
  nativeButtonQueued: boolean | null;
  costUsd: number;
  startedAt: Date;
}

export async function loadRun(runId: string): Promise<StoredConversation[]> {
  const r = await query<Record<string, unknown>>(
    `SELECT id, run_id, case_key, variant, status, started_at, error, transcript, checks, verdict, turns, engine_turns, native_button_queued,
            (cost_engine_usd + cost_customer_usd + cost_judge_usd)::float8 AS cost
       FROM eval_conversations WHERE run_id = $1 ORDER BY case_key, variant`, [runId]);
  return r.rows.map((x) => ({
    id: String(x.id), runId: String(x.run_id), caseKey: String(x.case_key), variant: String(x.variant), status: String(x.status),
    error: (x.error as string | null) ?? null, transcript: x.transcript as TranscriptLine[], checks: (x.checks as CheckReport | null) ?? null,
    verdict: (x.verdict as JudgeOut | null) ?? null, turns: Number(x.turns), engineTurns: Number(x.engine_turns),
    nativeButtonQueued: (x.native_button_queued as boolean | null) ?? null, costUsd: Number(x.cost),
    startedAt: new Date(x.started_at as string | Date),
  }));
}

export async function latestRunId(kind: string): Promise<string | null> {
  const r = await query<{ id: string }>(`SELECT id FROM eval_runs WHERE kind = $1 ORDER BY started_at DESC LIMIT 1`, [kind]);
  return r.rows[0]?.id ?? null;
}

export async function latestRunIds(kind: string, n: number): Promise<string[]> {
  const r = await query<{ id: string }>(`SELECT id FROM eval_runs WHERE kind = $1 ORDER BY started_at DESC LIMIT $2`, [kind, n]);
  return r.rows.map((x) => x.id).reverse();
}

/** saas-3.6: the run's notes (the prompt versions it measured; NULL for the 3.5 runs, which were core@1). */
export async function runNotesOf(runId: string): Promise<string | null> {
  const r = await query<{ notes: string | null }>(`SELECT notes FROM eval_runs WHERE id = $1`, [runId]);
  return r.rows[0]?.notes ?? null;
}
