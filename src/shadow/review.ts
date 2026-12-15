import { query } from '../db/client.js';
import { DEFAULT_ASSISTANT_MODE } from '../assistant/mode.js';
import { botValueSql } from '../scheduling/botValues.js';
import { addDays } from '../scheduling/series.js';
import { localWallClockToUtc } from '../scheduling/timezone.js';
import { localIsoWithOffset } from '../tools/lib/localTime.js';

/**
 * saas-S — THE SHADOW REVIEW: one row per shadow turn (the engine's draft) next to what n8n did with
 * the same customer message, and the automatic flags — computed WITHOUT a model, from the turn log
 * and what n8n left in MAI:
 *
 *   window   from the turn's first customer message to the next customer text (at most 15 minutes):
 *            n8n's reply (bot messages), its writes (appointment events by n8n / the bot on an
 *            appointment of this conversation or its contact), its escalations (mode transitions
 *            by the workflow), and anything a person did (a human_agent message, an agent transition).
 *   engine   the turn's steps: simulated agendar_cita / reprogramar_cita / cancelar_cita (would
 *            write), simulated escalar_a_humano / handoff_promise or «would_escalate» (would
 *            escalate), the draft (and the handoff notice drafted), status, cost, timings.
 *
 * Flags (SHADOW_FLAGS): only on turns that produced a result (drafted, or ended late / capped /
 * failed). A turn superseded by a newer text, or skipped because the switch moved or a person was
 * already handling the conversation, did its job by not drafting.
 *
 * Reads only. Customer text leaves this module only for the MAI-staff review page — never in logs,
 * emails or chat (the daily summary carries counts).
 */

export const SHADOW_FLAGS = [
  'engine_writes_n8n_not', 'n8n_writes_engine_not', 'engine_escalates_n8n_not', 'n8n_escalates_engine_not',
  'draft_failed', 'person_handling', 'bsuid',
] as const;
export type ShadowFlag = (typeof SHADOW_FLAGS)[number];

export const SHADOW_FLAG_LABEL: Record<ShadowFlag, string> = {
  engine_writes_n8n_not: 'MAI habría agendado, movido o cancelado; n8n no',
  n8n_writes_engine_not: 'n8n agendó, movió o canceló; MAI no lo habría hecho',
  engine_escalates_n8n_not: 'MAI habría pasado a una persona; n8n no',
  n8n_escalates_engine_not: 'n8n pasó a una persona; MAI no lo habría hecho',
  draft_failed: 'El borrador de MAI falló o no llegó a tiempo',
  person_handling: 'MAI habría respondido mientras atendía una persona',
  bsuid: 'Cliente sin número (solo BSUID): informativo, se cuenta aparte (desde saas-B el motor sí le envía)',
};

export type WriteKind = 'book' | 'reschedule' | 'cancel';
const ENGINE_WRITE: Record<string, WriteKind> = { agendar_cita: 'book', reprogramar_cita: 'reschedule', cancelar_cita: 'cancel' };
const N8N_WRITE: Record<string, WriteKind> = { appointment_created: 'book', appointment_rescheduled: 'reschedule', appointment_cancelled: 'cancel' };
export const WRITE_LABEL: Record<WriteKind, string> = { book: 'agendar', reschedule: 'mover', cancel: 'cancelar' };

const WINDOW_MAX_MINUTES = 15;
const RESULT_STATUSES = new Set(['drafted', 'stale', 'capped', 'failed', 'unknown']);
const FAILED_STATUSES = new Set(['stale', 'capped', 'failed', 'unknown']);
const PHONE = /^\+?[1-9]\d{7,14}$/;

export interface ShadowStep { name: string; kind: string; ok: boolean; error_code: string | null; payload: Record<string, any> | null }

export interface ShadowTurnRaw {
  id: string;
  conversation_id: string;
  conversation_ref: string;
  status: string;
  error_code: string | null;
  cost_usd: string | number;
  timings: Record<string, number> | null;
  created_at: Date;
  inbound_at: Date | null;
  customer_text: string | null;
  steps: ShadowStep[] | null;
  n8n_reply: string | null;
  n8n_reply_at: Date | null;
  n8n_writes: string[] | null;
  transitions: Array<{ to: string; source: string; reason: string | null }> | null;
  human_messages: number;
}

export interface EngineAction { kind: WriteKind | 'escalate'; detail: string }

export interface ShadowTurn {
  id: string;
  conversationId: string;
  at: string;
  status: string;
  errorCode: string | null;
  customerText: string;
  engineReply: string | null;
  engineNotice: string | null;
  engineActions: EngineAction[];
  n8nReply: string | null;
  n8nActions: Array<WriteKind | 'escalate'>;
  engineMs: number | null;
  n8nMs: number | null;
  costUsd: number;
  flags: ShadowFlag[];
}

/** The engine side of one turn, from its steps. */
export function engineSide(steps: ShadowStep[]): { reply: string | null; notice: string | null; actions: EngineAction[]; conversationMode: string | null } {
  let reply: string | null = null;
  let notice: string | null = null;
  let conversationMode: string | null = null;
  const actions: EngineAction[] = [];
  for (const s of steps) {
    const p = s.payload ?? {};
    if (s.kind === 'send' && s.name === 'draft') {
      if (p.handoff_notice) notice = typeof p.text === 'string' ? p.text : notice;
      else { reply = typeof p.text === 'string' ? p.text : reply; conversationMode = typeof p.conversation_mode === 'string' ? p.conversation_mode : conversationMode; }
      continue;
    }
    if (s.kind !== 'tool_call') continue;
    const write = ENGINE_WRITE[s.name];
    if (write && s.ok && p.simulated === true) actions.push({ kind: write, detail: typeof p.arguments === 'string' ? p.arguments.slice(0, 300) : '' });
    if ((s.name === 'escalar_a_humano' || s.name === 'handoff_promise') && s.ok && p.simulated === true) {
      actions.push({ kind: 'escalate', detail: s.name === 'handoff_promise' ? 'prometió que sigue una persona' : (typeof p.arguments === 'string' ? p.arguments.slice(0, 300) : '') });
    }
    if (s.name === 'would_escalate') actions.push({ kind: 'escalate', detail: String(p.reason_code ?? '') });
  }
  return { reply, notice, actions, conversationMode };
}

/** The automatic flags of one turn (pure). */
export function shadowFlags(input: {
  status: string; errorCode: string | null; conversationRef: string;
  engineActions: EngineAction[]; engineConversationMode: string | null;
  n8nWrites: WriteKind[]; transitions: Array<{ to: string; source: string }>; humanMessages: number;
}): ShadowFlag[] {
  const flags: ShadowFlag[] = [];
  const result = RESULT_STATUSES.has(input.status);
  if (FAILED_STATUSES.has(input.status) || (input.status === 'skipped_mode' && !['not_bot', 'switch_off', 'no_reply'].includes(input.errorCode ?? ''))) {
    flags.push('draft_failed');
  }
  if (result) {
    const engineWrites = input.engineActions.some((a) => a.kind !== 'escalate');
    const engineEscalates = input.engineActions.some((a) => a.kind === 'escalate');
    const n8nWrites = input.n8nWrites.length > 0;
    const n8nEscalates = input.transitions.some((t) => t.source === 'workflow' && (t.to === 'pending' || t.to === 'human'));
    if (engineWrites && !n8nWrites) flags.push('engine_writes_n8n_not');
    if (n8nWrites && !engineWrites) flags.push('n8n_writes_engine_not');
    if (engineEscalates && !n8nEscalates) flags.push('engine_escalates_n8n_not');
    if (n8nEscalates && !engineEscalates) flags.push('n8n_escalates_engine_not');
    const person = input.engineConversationMode === 'human' || input.humanMessages > 0
      || input.transitions.some((t) => t.source === 'agent' && t.to === 'human');
    if (input.status === 'drafted' && person) flags.push('person_handling');
  }
  if (!PHONE.test(input.conversationRef.trim())) flags.push('bsuid');
  return flags;
}

export function toShadowTurn(r: ShadowTurnRaw): ShadowTurn {
  const engine = engineSide(r.steps ?? []);
  const n8nWrites = (r.n8n_writes ?? []).map((e) => N8N_WRITE[e]).filter((x): x is WriteKind => Boolean(x));
  const transitions = r.transitions ?? [];
  const n8nActions: Array<WriteKind | 'escalate'> = [...n8nWrites];
  if (transitions.some((t) => t.source === 'workflow' && (t.to === 'pending' || t.to === 'human'))) n8nActions.push('escalate');
  return {
    id: r.id,
    conversationId: r.conversation_id,
    at: new Date(r.created_at).toISOString(),
    status: r.status,
    errorCode: r.error_code,
    customerText: r.customer_text ?? '',
    engineReply: engine.reply,
    engineNotice: engine.notice,
    engineActions: engine.actions,
    n8nReply: r.n8n_reply,
    n8nActions,
    engineMs: typeof r.timings?.from_last_inbound_ms === 'number' ? r.timings.from_last_inbound_ms : null,
    n8nMs: r.n8n_reply_at && r.inbound_at ? Math.max(0, new Date(r.n8n_reply_at).getTime() - new Date(r.inbound_at).getTime()) : null,
    costUsd: Number(r.cost_usd) || 0,
    flags: shadowFlags({
      status: r.status, errorCode: r.error_code, conversationRef: r.conversation_ref, engineActions: engine.actions,
      engineConversationMode: engine.conversationMode, n8nWrites, transitions, humanMessages: Number(r.human_messages) || 0,
    }),
  };
}

/** [start, end) of a local calendar day, as instants. */
export function dayBounds(day: string, timeZone: string): { from: Date; to: Date } {
  return { from: localWallClockToUtc(`${day}T00:00:00`, timeZone), to: localWallClockToUtc(`${addDays(day, 1)}T00:00:00`, timeZone) };
}

export function localDay(instant: Date, timeZone: string): string {
  return localIsoWithOffset(instant, timeZone).slice(0, 10);
}

/** The client's time zone (its first site's), Bogotá by default. */
export async function clientTimeZone(tenantId: string, clientId: string): Promise<string> {
  const r = await query<{ timezone: string }>(`SELECT timezone FROM sites WHERE tenant_id = $1 AND client_id = $2 ORDER BY created_at, id LIMIT 1`, [tenantId, clientId]);
  return r.rows[0]?.timezone ?? 'America/Bogota';
}

const TURNS_SQL = `
  WITH t AS (
    SELECT t.* FROM agent_turns t
     WHERE t.tenant_id = $1 AND t.client_id = $2 AND t.kind = 'shadow'
       AND t.created_at >= $3 AND t.created_at < $4 AND t.status NOT IN ('waiting', 'running')
     ORDER BY t.created_at DESC, t.id DESC
     LIMIT $5
  )
  SELECT t.id, t.conversation_id, c.conversation_ref, t.status, t.error_code, t.cost_usd, t.timings, t.created_at,
         w.last_at AS inbound_at,
         (SELECT string_agg(m.text, E'\\n' ORDER BY m.created_at, m.id) FROM handoff_messages m
           WHERE m.id = ANY(t.inbound_message_ids) AND m.tenant_id = t.tenant_id) AS customer_text,
         (SELECT json_agg(json_build_object('name', s.name, 'kind', s.kind, 'ok', s.ok, 'error_code', s.error_code, 'payload', s.payload) ORDER BY s.seq)
            FROM agent_turn_steps s WHERE s.turn_id = t.id AND s.tenant_id = t.tenant_id AND s.kind IN ('send', 'tool_call')) AS steps,
         (SELECT string_agg(b.text, E'\\n' ORDER BY b.created_at, b.id) FROM handoff_messages b
           WHERE b.tenant_id = t.tenant_id AND b.conversation_id = t.conversation_id AND b.sender = 'bot'
             AND b.created_at > w.first_at AND b.created_at < w.end_at) AS n8n_reply,
         (SELECT min(b.created_at) FROM handoff_messages b
           WHERE b.tenant_id = t.tenant_id AND b.conversation_id = t.conversation_id AND b.sender = 'bot'
             AND b.created_at > w.first_at AND b.created_at < w.end_at) AS n8n_reply_at,
         (SELECT json_agg(e.event_type ORDER BY e.created_at) FROM appointment_events e
            JOIN appointments a ON a.id = e.appointment_id AND a.tenant_id = e.tenant_id
           WHERE e.tenant_id = t.tenant_id AND ${botValueSql('e.actor_type')}
             AND e.event_type IN ('appointment_created', 'appointment_rescheduled', 'appointment_cancelled')
             AND (a.source_conversation_id = t.conversation_id OR (c.contact_id IS NOT NULL AND a.contact_id = c.contact_id))
             AND e.created_at >= w.first_at AND e.created_at < w.end_at) AS n8n_writes,
         (SELECT json_agg(json_build_object('to', x.to_mode, 'source', x.source, 'reason', x.reason_code) ORDER BY x.created_at)
            FROM conversation_mode_transitions x
           WHERE x.tenant_id = t.tenant_id AND x.conversation_id = t.conversation_id
             AND x.created_at >= w.first_at AND x.created_at < w.end_at) AS transitions,
         (SELECT count(*)::int FROM handoff_messages h
           WHERE h.tenant_id = t.tenant_id AND h.conversation_id = t.conversation_id AND h.sender = 'human_agent'
             AND h.created_at >= w.first_at AND h.created_at < w.end_at) AS human_messages
    FROM t
    JOIN conversations c ON c.id = t.conversation_id AND c.tenant_id = t.tenant_id
    CROSS JOIN LATERAL (
      SELECT b.first_at, b.last_at,
             LEAST(b.last_at + make_interval(mins => ${WINDOW_MAX_MINUTES}),
                   COALESCE((SELECT min(n.created_at) FROM handoff_messages n
                              WHERE n.tenant_id = t.tenant_id AND n.conversation_id = t.conversation_id AND n.sender = 'user'
                                AND n.content_type = 'text' AND n.created_at > b.last_at AND NOT (n.id = ANY(t.inbound_message_ids))), 'infinity'::timestamptz)) AS end_at
        FROM (SELECT COALESCE(min(m.created_at), t.first_inbound_at) AS first_at, COALESCE(max(m.created_at), t.last_inbound_at) AS last_at
                FROM handoff_messages m WHERE m.id = ANY(t.inbound_message_ids) AND m.tenant_id = t.tenant_id) b
    ) w
   ORDER BY t.created_at DESC, t.id DESC`;

/** The shadow turns of one client between two instants, newest first, with their flags. */
export async function listShadowTurns(input: { tenantId: string; clientId: string; from: Date; to: Date; limit?: number }): Promise<ShadowTurn[]> {
  const r = await query<ShadowTurnRaw>(TURNS_SQL, [input.tenantId, input.clientId, input.from, input.to, Math.min(Math.max(input.limit ?? 500, 1), 2000)]);
  return r.rows.map(toShadowTurn);
}

export interface ShadowSummary {
  turns: number;
  drafted: number;
  flagged: number;
  byFlag: Record<ShadowFlag, number>;
  costUsd: number;
}

export function summarize(turns: ShadowTurn[]): ShadowSummary {
  const byFlag = Object.fromEntries(SHADOW_FLAGS.map((f) => [f, 0])) as Record<ShadowFlag, number>;
  for (const t of turns) for (const f of t.flags) byFlag[f] += 1;
  return {
    turns: turns.length,
    drafted: turns.filter((t) => t.status === 'drafted').length,
    // BSUID is counted apart (informative — saas-B made these drafts sendable): it alone does not make a turn «flagged».
    flagged: turns.filter((t) => t.flags.some((f) => f !== 'bsuid')).length,
    byFlag,
    costUsd: Math.round(turns.reduce((s, t) => s + t.costUsd, 0) * 1e4) / 1e4,
  };
}

/** Clients of the tenant that are on shadow now or have shadow turns (for the page's selector). */
export async function shadowClients(tenantId: string): Promise<Array<{ id: string; name: string; mode: string }>> {
  const r = await query<{ id: string; name: string; mode: string }>(
    `SELECT cl.id, cl.name, COALESCE(s.mode, $2) AS mode FROM clients cl
       LEFT JOIN client_assistant_settings s ON s.tenant_id = cl.tenant_id AND s.client_id = cl.id
      WHERE cl.tenant_id = $1 AND NOT cl.is_default
        AND (s.mode = 'shadow' OR EXISTS (SELECT 1 FROM agent_turns t WHERE t.tenant_id = cl.tenant_id AND t.client_id = cl.id AND t.kind = 'shadow'))
      ORDER BY cl.name, cl.id`, [tenantId, DEFAULT_ASSISTANT_MODE]);
  return r.rows;
}
