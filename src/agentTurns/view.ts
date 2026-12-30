import { query } from '../db/client.js';
import { isConversationOwnedBy } from '../conversations/owner.js';
import { DEFAULT_ASSISTANT_MODE, type AssistantMode, isAssistantMode } from '../assistant/mode.js';
import { addDays } from '../scheduling/series.js';
import { localWallClockToUtc } from '../scheduling/timezone.js';
import { localIsoWithOffset } from '../tools/lib/localTime.js';
import { outcomeOf, SLOW_TURN_MS, type Outcome, type StepLite } from './words.js';

/**
 * saas-5a — «TURNOS DEL ASISTENTE»: the reads behind the engine's own page (design saas-1 §11.2),
 * which replaces the n8n executions page for clients the engine serves.
 *
 * Isolation (§13.1): every read takes tenant AND client and filters by both; a turn, a conversation
 * or a message of another client is simply not found. Replay turns are never shown. Customer text
 * leaves this module only for the MAI-staff page (the caller enforces hasFullAccess) — never logs,
 * emails or chat.
 *
 * Filters (operator, stop A 2026-12-16): a range of local days (default today, at most 31), an outcome
 * (fallidos / lentos / persona / sin_respuesta — the SAME predicates as `outcomeOf`, written once in
 * SQL below and checked against it in the tests), a conversation, and live vs shadow.
 */

export const MAX_RANGE_DAYS = 31;
export const PAGE_SIZE = 50;
export const OUTCOME_FILTERS = ['fallidos', 'lentos', 'persona', 'sin_respuesta'] as const;
export type OutcomeFilter = (typeof OUTCOME_FILTERS)[number];
export const KIND_FILTERS = ['real', 'sombra'] as const;
export type KindFilter = (typeof KIND_FILTERS)[number];

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (v: unknown): v is string => typeof v === 'string' && UUID.test(v);

export function localDay(instant: Date, timeZone: string): string {
  return localIsoWithOffset(instant, timeZone).slice(0, 10);
}

const daysBetween = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);

/**
 * The local-day range of the page: default today; `hasta` before `desde` swaps them; longer than
 * 31 days keeps the last 31 (ending at `hasta`). [from, to) as instants in the client's zone.
 */
export function resolveRange(input: { desde?: string | null; hasta?: string | null }, timeZone: string, now: Date): { desde: string; hasta: string; from: Date; to: Date } {
  const today = localDay(now, timeZone);
  let desde = input.desde && DAY.test(input.desde) ? input.desde : null;
  let hasta = input.hasta && DAY.test(input.hasta) ? input.hasta : null;
  if (!desde && !hasta) desde = hasta = today;
  else if (!desde) desde = hasta!;
  else if (!hasta) hasta = desde > today ? desde : today;
  if (hasta! < desde!) [desde, hasta] = [hasta, desde];
  if (daysBetween(desde!, hasta!) >= MAX_RANGE_DAYS) desde = addDays(hasta!, -(MAX_RANGE_DAYS - 1));
  return { desde: desde!, hasta: hasta!, from: localWallClockToUtc(`${desde}T00:00:00`, timeZone), to: localWallClockToUtc(`${addDays(hasta!, 1)}T00:00:00`, timeZone) };
}

export interface TurnFilters {
  tenantId: string;
  clientId: string;
  from: Date;
  to: Date;
  outcome?: OutcomeFilter | null;
  conversationId?: string | null;
  kind?: KindFilter | null;
}

/** Shadow turn that recorded it WOULD have handed over (mirrors words.ts wouldEscalate). */
const WOULD_ESCALATE_SQL = `EXISTS (SELECT 1 FROM agent_turn_steps s WHERE s.turn_id = t.id AND s.tenant_id = t.tenant_id AND s.kind = 'tool_call' AND s.ok
  AND (s.name = 'would_escalate' OR (s.name IN ('escalar_a_humano', 'handoff_promise') AND s.payload->>'simulated' = 'true')))`;
const SEND_FAILED_SQL = `EXISTS (SELECT 1 FROM agent_turn_steps s WHERE s.turn_id = t.id AND s.tenant_id = t.tenant_id AND s.kind = 'send' AND s.name = 'whatsapp.send' AND NOT s.ok)`;

/** The outcome predicates — the same rules as words.ts outcomeOf (the tests check both agree). */
export const OUTCOME_SQL: Record<OutcomeFilter, string> = {
  fallidos: `(t.status IN ('failed', 'unknown', 'capped') OR t.error_code = 'handoff_notice_failed' OR ${SEND_FAILED_SQL})`,
  lentos: `(COALESCE((t.timings->>'from_last_inbound_ms')::numeric, 0) > ${SLOW_TURN_MS})`,
  persona: `((t.kind = 'live' AND t.status IN ('escalated', 'stale', 'capped', 'failed', 'unknown')) OR (t.kind = 'shadow' AND ${WOULD_ESCALATE_SQL}))`,
  sin_respuesta: `(t.status IN ('superseded', 'skipped_mode'))`,
};

function whereOf(f: TurnFilters, extra: string[] = []): { sql: string; params: unknown[] } {
  const params: unknown[] = [f.tenantId, f.clientId, f.from, f.to];
  const where = [`t.tenant_id = $1`, `t.client_id = $2`, `t.kind <> 'replay'`, `t.created_at >= $3`, `t.created_at < $4`];
  if (f.outcome) where.push(OUTCOME_SQL[f.outcome]);
  if (f.kind) where.push(f.kind === 'sombra' ? `t.kind = 'shadow'` : `t.kind = 'live'`);
  if (f.conversationId) { params.push(f.conversationId); where.push(`t.conversation_id = $${params.length}`); }
  where.push(...extra);
  return { sql: where.join(' AND '), params };
}

export interface TurnContact { name: string | null; whatsappUsername: string | null; ref: string }

export interface TurnListRow {
  id: string;
  kind: 'live' | 'shadow';
  status: string;
  createdAt: string;
  conversationId: string;
  contact: TurnContact;
  customerText: string;
  replyText: string | null;
  durationMs: number | null;
  costUsd: number;
  model: string | null;
  coreVersion: string | null;
  packVersion: string | null;
  configVersionNo: number | null;
  errorCode: string | null;
  outcome: Outcome;
  slow: boolean;
}

interface RawListRow {
  id: string; kind: 'live' | 'shadow'; status: string; created_at: Date; cursor_ts: string; conversation_id: string;
  conversation_ref: string; contact_name: string | null; contact_whatsapp_username: string | null;
  customer_text: string | null; reply_text: string | null; draft_text: string | null; notice_text: string | null;
  timings: Record<string, number> | null; cost_usd: string; model: string | null; core_version: string | null; pack_version: string | null;
  config_version_no: number | null; error_code: string | null; steps: StepLite[] | null;
}

const CONTACT_SQL = `
  LEFT JOIN LATERAL (SELECT ct.name, ct.whatsapp_username FROM contacts ct
                      WHERE ct.id = c.contact_id AND ct.tenant_id = c.tenant_id AND ct.client_id = t.client_id) ct ON true`;

const LIST_COLUMNS = `
  t.id, t.kind, t.status, t.created_at, t.created_at::text AS cursor_ts, t.conversation_id, c.conversation_ref,
  ct.name AS contact_name, ct.whatsapp_username AS contact_whatsapp_username,
  t.timings, t.cost_usd, t.core_version, t.pack_version, t.error_code, v.version_no AS config_version_no,
  (SELECT string_agg(m.text, E'\\n' ORDER BY m.created_at, m.id) FROM handoff_messages m
    WHERE m.id = ANY(t.inbound_message_ids) AND m.tenant_id = t.tenant_id AND m.conversation_id = t.conversation_id) AS customer_text,
  (SELECT r.text FROM handoff_messages r WHERE r.id = t.reply_message_id AND r.tenant_id = t.tenant_id) AS reply_text,
  (SELECT s.payload->>'text' FROM agent_turn_steps s WHERE s.turn_id = t.id AND s.tenant_id = t.tenant_id AND s.kind = 'send'
     AND s.name = 'draft' AND COALESCE(s.payload->>'handoff_notice', 'false') <> 'true' ORDER BY s.seq DESC LIMIT 1) AS draft_text,
  (SELECT s.payload->>'text' FROM agent_turn_steps s WHERE s.turn_id = t.id AND s.tenant_id = t.tenant_id AND s.kind = 'send'
     AND s.payload->>'handoff_notice' = 'true' ORDER BY s.seq DESC LIMIT 1) AS notice_text,
  (SELECT COALESCE(s.model, substring(s.name FROM 7)) FROM agent_turn_steps s WHERE s.turn_id = t.id AND s.tenant_id = t.tenant_id
     AND s.kind IN ('model_call', 'error') AND s.name LIKE 'model.%' ORDER BY s.seq LIMIT 1) AS model,
  (SELECT json_agg(json_build_object('kind', s.kind, 'name', s.name, 'ok', s.ok, 'error_code', s.error_code,
            'simulated', (s.payload->>'simulated') = 'true', 'handoff_notice', (s.payload->>'handoff_notice') = 'true',
            'arguments', CASE WHEN s.name = 'escalar_a_humano' THEN s.payload->>'arguments' END,
            'reason_code', CASE WHEN s.name = 'would_escalate' THEN s.payload->>'reason_code' END) ORDER BY s.seq)
     FROM agent_turn_steps s WHERE s.turn_id = t.id AND s.tenant_id = t.tenant_id AND s.kind IN ('tool_call', 'send')) AS steps`;

const FROM_SQL = `
  FROM agent_turns t
  JOIN conversations c ON c.id = t.conversation_id AND c.tenant_id = t.tenant_id
  ${CONTACT_SQL}
  LEFT JOIN agent_profile_versions v ON v.id = t.config_version_id AND v.tenant_id = t.tenant_id AND v.client_id = t.client_id`;

function toListRow(r: RawListRow): TurnListRow {
  const steps = r.steps ?? [];
  const outcome = outcomeOf({ kind: r.kind, status: r.status, errorCode: r.error_code, steps });
  const durationMs = typeof r.timings?.from_last_inbound_ms === 'number' ? r.timings.from_last_inbound_ms : null;
  return {
    id: r.id,
    kind: r.kind,
    status: r.status,
    createdAt: new Date(r.created_at).toISOString(),
    conversationId: r.conversation_id,
    contact: { name: r.contact_name, whatsappUsername: r.contact_whatsapp_username, ref: r.conversation_ref },
    customerText: r.customer_text ?? '',
    replyText: r.reply_text ?? r.draft_text ?? r.notice_text ?? null,
    durationMs,
    costUsd: Number(r.cost_usd) || 0,
    model: r.model,
    coreVersion: r.core_version,
    packVersion: r.pack_version,
    configVersionNo: r.config_version_no,
    errorCode: r.error_code,
    outcome,
    slow: durationMs !== null && durationMs > SLOW_TURN_MS,
  };
}

const PG_TS = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(\.\d{1,6})?([+-]\d{2}(:?\d{2})?|Z)?$/;

/** Cursor = the last row's created_at as Postgres text (µs kept) + its id. */
export function encodeCursor(ts: string, id: string): string {
  return Buffer.from(`${ts}|${id}`, 'utf8').toString('base64url');
}
export function decodeCursor(c: string | null | undefined): { ts: string; id: string } | null {
  if (!c || c.length > 200) return null;
  const [ts, id] = Buffer.from(c, 'base64url').toString('utf8').split('|');
  if (!ts || !isUuid(id) || !PG_TS.test(ts)) return null;
  return { ts, id };
}

/** One page of turns, newest first. */
export async function listTurns(f: TurnFilters & { cursor?: string | null; limit?: number }): Promise<{ rows: TurnListRow[]; nextCursor: string | null }> {
  const limit = Math.min(Math.max(f.limit ?? PAGE_SIZE, 1), 200);
  const cur = decodeCursor(f.cursor);
  const { sql, params } = whereOf(f);
  let where = sql;
  if (cur) {
    params.push(cur.ts, cur.id);
    where += ` AND (t.created_at, t.id) < ($${params.length - 1}::timestamptz, $${params.length}::uuid)`;
  }
  params.push(limit + 1);
  const r = await query<RawListRow>(`SELECT ${LIST_COLUMNS} ${FROM_SQL} WHERE ${where} ORDER BY t.created_at DESC, t.id DESC LIMIT $${params.length}`, params);
  const more = r.rows.length > limit;
  const rows = r.rows.slice(0, limit);
  const last = rows[rows.length - 1];
  return { rows: rows.map(toListRow), nextCursor: more && last ? encodeCursor(last.cursor_ts, last.id) : null };
}

export interface TurnSummary {
  turns: number;
  answered: number;
  drafted: number;
  handedOver: number;
  failed: number;
  slow: number;
  notAnswered: number;
  costUsd: number;
  p95Ms: number | null;
  /** Both kinds present in the range (the page shows «Solo reales / Solo sombra» only then). */
  live: number;
  shadow: number;
}

/** Counts of the whole filtered range (not just the page). */
export async function summarizeTurns(f: TurnFilters): Promise<TurnSummary> {
  const { sql, params } = whereOf(f);
  const r = await query<Record<string, string | number | null>>(
    `SELECT count(*)::int AS turns,
            count(*) FILTER (WHERE t.status = 'sent')::int AS answered,
            count(*) FILTER (WHERE t.status = 'drafted')::int AS drafted,
            count(*) FILTER (WHERE ${OUTCOME_SQL.persona})::int AS handed_over,
            count(*) FILTER (WHERE ${OUTCOME_SQL.fallidos})::int AS failed,
            count(*) FILTER (WHERE ${OUTCOME_SQL.lentos})::int AS slow,
            count(*) FILTER (WHERE ${OUTCOME_SQL.sin_respuesta})::int AS not_answered,
            COALESCE(sum(t.cost_usd), 0)::float8 AS cost_usd,
            percentile_cont(0.95) WITHIN GROUP (ORDER BY (t.timings->>'from_last_inbound_ms')::numeric)
              FILTER (WHERE t.timings ? 'from_last_inbound_ms' AND t.status IN ('sent', 'drafted', 'escalated')) AS p95,
            count(*) FILTER (WHERE t.kind = 'live')::int AS live,
            count(*) FILTER (WHERE t.kind = 'shadow')::int AS shadow
       FROM agent_turns t WHERE ${sql}`, params);
  const x = r.rows[0] ?? {};
  const n = (k: string) => Number(x[k] ?? 0) || 0;
  return {
    turns: n('turns'), answered: n('answered'), drafted: n('drafted'), handedOver: n('handed_over'), failed: n('failed'), slow: n('slow'),
    notAnswered: n('not_answered'), costUsd: Math.round(n('cost_usd') * 1e6) / 1e6, p95Ms: x.p95 === null || x.p95 === undefined ? null : Math.round(Number(x.p95)),
    live: n('live'), shadow: n('shadow'),
  };
}

// ── Detail ──────────────────────────────────────────────────────────────────────────────

export interface TurnStepView {
  seq: number;
  kind: string;
  name: string;
  startedAt: string;
  durationMs: number | null;
  ok: boolean;
  errorCode: string | null;
  payload: Record<string, unknown> | null;
  purged: boolean;
  model: string | null;
  tokensIn: number | null;
  tokensCached: number | null;
  tokensOut: number | null;
  tokensReasoning: number | null;
  costUsd: number | null;
  requestId: string | null;
}

export interface TurnMessage { id: string; sender: string; text: string | null; contentType: string; at: string }

export interface TurnDetail extends TurnListRow {
  channelAccountId: string | null;
  outputMode: string;
  dueAt: string;
  firstInboundAt: string;
  lastInboundAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  attemptNo: number;
  promptHash: string | null;
  errorDetail: string | null;
  timings: Record<string, number>;
  tokens: { in: number; cached: number; out: number; reasoning: number };
  inbound: TurnMessage[];
  context: TurnMessage[];
  reply: { id: string; text: string | null; status: string; delivery: string | null; failureCode: string | null } | null;
  steps: TurnStepView[];
  noticeText: string | null;
}

/** One turn with its steps and messages, or null when it is not this client's (→ 404). */
export async function getTurnDetail(tenantId: string, clientId: string, turnId: string): Promise<TurnDetail | null> {
  if (!isUuid(turnId)) return null;
  const head = await query<RawListRow & {
    channel_account_id: string | null; output_mode: string; due_at: Date; first_inbound_at: Date; last_inbound_at: Date; started_at: Date | null;
    finished_at: Date | null; attempt_no: number; prompt_hash: string | null; error_detail: string | null; tokens_in: number; tokens_cached: number;
    tokens_out: number; tokens_reasoning: number; inbound_message_ids: string[]; context_message_ids: string[]; reply_message_id: string | null;
  }>(
    `SELECT ${LIST_COLUMNS}, t.channel_account_id, t.output_mode, t.due_at, t.first_inbound_at, t.last_inbound_at, t.started_at, t.finished_at,
            t.attempt_no, t.prompt_hash, t.error_detail, t.tokens_in, t.tokens_cached, t.tokens_out, t.tokens_reasoning,
            t.inbound_message_ids, t.context_message_ids, t.reply_message_id
       ${FROM_SQL}
      WHERE t.tenant_id = $1 AND t.client_id = $2 AND t.id = $3 AND t.kind <> 'replay'`, [tenantId, clientId, turnId]);
  const h = head.rows[0];
  if (!h) return null;
  const [steps, messages, reply] = await Promise.all([
    query<{ seq: number; kind: string; name: string; started_at: Date; duration_ms: number | null; ok: boolean; error_code: string | null; payload: Record<string, unknown> | null;
      payload_purged_at: Date | null; model: string | null; tokens_in: number | null; tokens_cached: number | null; tokens_out: number | null; tokens_reasoning: number | null;
      cost_usd: string | null; request_id: string | null }>(
      `SELECT seq, kind, name, started_at, duration_ms, ok, error_code, payload, payload_purged_at, model, tokens_in, tokens_cached, tokens_out, tokens_reasoning, cost_usd, request_id
         FROM agent_turn_steps WHERE tenant_id = $1 AND client_id = $2 AND turn_id = $3 ORDER BY seq`, [tenantId, clientId, turnId]),
    query<{ id: string; sender: string; text: string | null; content_type: string; created_at: Date }>(
      `SELECT m.id, m.sender, m.text, m.content_type, m.created_at FROM handoff_messages m
        WHERE m.tenant_id = $1 AND m.conversation_id = $2 AND m.id = ANY($3::uuid[]) ORDER BY m.created_at, m.id`,
      [tenantId, h.conversation_id, [...(h.inbound_message_ids ?? []), ...(h.context_message_ids ?? [])]]),
    h.reply_message_id
      ? query<{ id: string; text: string | null; status: string; delivery: string | null; failure_code: string | null }>(
        `SELECT id, text, status, metadata->>'meta_delivery_status' AS delivery, failure_code FROM handoff_messages
          WHERE tenant_id = $1 AND conversation_id = $2 AND id = $3`, [tenantId, h.conversation_id, h.reply_message_id])
      : Promise.resolve({ rows: [] as Array<{ id: string; text: string | null; status: string; delivery: string | null; failure_code: string | null }> }),
  ]);
  const inboundSet = new Set(h.inbound_message_ids ?? []);
  const toMsg = (m: { id: string; sender: string; text: string | null; content_type: string; created_at: Date }): TurnMessage =>
    ({ id: m.id, sender: m.sender, text: m.text, contentType: m.content_type, at: new Date(m.created_at).toISOString() });
  const iso = (d: Date | null) => (d ? new Date(d).toISOString() : null);
  const rp = reply.rows[0];
  return {
    ...toListRow(h),
    channelAccountId: h.channel_account_id,
    outputMode: h.output_mode,
    dueAt: iso(h.due_at)!,
    firstInboundAt: iso(h.first_inbound_at)!,
    lastInboundAt: iso(h.last_inbound_at)!,
    startedAt: iso(h.started_at),
    finishedAt: iso(h.finished_at),
    attemptNo: h.attempt_no,
    promptHash: h.prompt_hash,
    errorDetail: h.error_detail,
    timings: h.timings ?? {},
    tokens: { in: h.tokens_in, cached: h.tokens_cached, out: h.tokens_out, reasoning: h.tokens_reasoning },
    inbound: messages.rows.filter((m) => inboundSet.has(m.id)).map(toMsg),
    context: messages.rows.filter((m) => !inboundSet.has(m.id)).map(toMsg),
    reply: rp ? { id: rp.id, text: rp.text, status: rp.status, delivery: rp.delivery, failureCode: rp.failure_code } : null,
    noticeText: h.notice_text,
    steps: steps.rows.map((s) => ({
      seq: s.seq, kind: s.kind, name: s.name, startedAt: new Date(s.started_at).toISOString(), durationMs: s.duration_ms, ok: s.ok, errorCode: s.error_code,
      payload: s.payload, purged: s.payload_purged_at !== null, model: s.model, tokensIn: s.tokens_in, tokensCached: s.tokens_cached, tokensOut: s.tokens_out,
      tokensReasoning: s.tokens_reasoning, costUsd: s.cost_usd === null ? null : Number(s.cost_usd), requestId: s.request_id,
    })),
  };
}

// ── Links and navigation ───────────────────────────────────────────────────────────────

/** How many turns a conversation has (the Inbox link shows only when > 0). */
export async function countConversationTurns(tenantId: string, clientId: string, conversationId: string): Promise<number> {
  if (!isUuid(conversationId)) return 0;
  const r = await query<{ n: number }>(
    `SELECT count(*)::int AS n FROM agent_turns WHERE tenant_id = $1 AND client_id = $2 AND conversation_id = $3 AND kind <> 'replay'`,
    [tenantId, clientId, conversationId]);
  return r.rows[0]?.n ?? 0;
}

/** The conversation's contact for the filter chip (null when it is not this client's: no turn of it here and not owned by it). */
export async function conversationLabel(tenantId: string, clientId: string, conversationId: string): Promise<TurnContact | null> {
  if (!isUuid(conversationId)) return null;
  const r = await query<{ conversation_ref: string; name: string | null; whatsapp_username: string | null; has_turn: boolean }>(
    `SELECT c.conversation_ref, ct.name, ct.whatsapp_username,
            EXISTS (SELECT 1 FROM agent_turns t WHERE t.tenant_id = c.tenant_id AND t.client_id = $2 AND t.conversation_id = c.id) AS has_turn
       FROM conversations c
       LEFT JOIN LATERAL (SELECT x.name, x.whatsapp_username FROM contacts x WHERE x.id = c.contact_id AND x.tenant_id = c.tenant_id AND x.client_id = $2) ct ON true
      WHERE c.tenant_id = $1 AND c.id = $3`, [tenantId, clientId, conversationId]);
  const x = r.rows[0];
  if (!x) return null;
  if (!x.has_turn && !(await isConversationOwnedBy(tenantId, clientId, conversationId))) return null;
  return { name: x.name, whatsappUsername: x.whatsapp_username, ref: x.conversation_ref };
}

export interface EngineClientState { mode: AssistantMode; hasTurns: boolean }

/**
 * Per client of the tenant: its switch and whether it has engine turns. The page (and its rail
 * item) exists for a client on «sombra» or «mai», or with turns (so the history stays readable
 * after going back to n8n).
 */
export async function engineClientStates(tenantId: string): Promise<Record<string, EngineClientState>> {
  const r = await query<{ client_id: string; mode: string | null; has_turns: boolean }>(
    `SELECT cl.id AS client_id, s.mode,
            EXISTS (SELECT 1 FROM agent_turns t WHERE t.tenant_id = cl.tenant_id AND t.client_id = cl.id AND t.kind <> 'replay') AS has_turns
       FROM clients cl
       LEFT JOIN client_assistant_settings s ON s.tenant_id = cl.tenant_id AND s.client_id = cl.id
      WHERE cl.tenant_id = $1 AND NOT cl.is_default`, [tenantId]);
  const out: Record<string, EngineClientState> = {};
  for (const row of r.rows) out[row.client_id] = { mode: isAssistantMode(row.mode) ? row.mode : DEFAULT_ASSISTANT_MODE, hasTurns: row.has_turns };
  return out;
}

export function hasTurnsPage(s: EngineClientState | null | undefined): boolean {
  return !!s && (s.mode === 'shadow' || s.mode === 'mai' || s.hasTurns);
}
