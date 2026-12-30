/**
 * data-4 — an INDEPENDENT recount of the value dashboard's conversation metrics
 * (docs/data/metrics.md §2.4), for the read-only check (src/scripts/metricsCheck.ts) and the tests.
 *
 * Independent on purpose: it shares NO fragment with the screen's SQL (valueDashboardSql.ts Q2d/Q3).
 * The SQL below only reads plain rows (ids, senders, timestamps — never message text); turns, classes,
 * medians and percentiles are then computed here, in TypeScript, from the dictionary's prose. If the
 * two ever disagree, one of them has a bug. The one thing it does NOT redo is ownership: which client
 * owns a conversation is decided only by src/conversations/owner.ts (saas-2.1 contract).
 *
 * Prose rules applied:
 *  - the business's conversations: owned by this client without ambiguity — an unambiguous workflow
 *    or (saas-C1) its own native WhatsApp account (owner.ts ownedUnambiguouslyBy);
 *    minus test conversations (the contact is named «TEST», or its first touch is a test ad);
 *  - a turn starts at a customer message whose previous message (whole history) is not the
 *    customer's; its reply is the first non-customer message before the next turn; 30-minute window;
 *  - a conversation of the period: a turn starting in it, or a bot booking (origin n8n, not test)
 *    created in it and linked to it; human intervention = a team message in the period, a move to
 *    pending/human in the period, or the last move before the period left it outside the bot.
 */
import type { QueryResult, QueryResultRow } from 'pg';
import { ownerJoin, ownedUnambiguouslyBy } from '../conversations/owner.js';
import { botValueSql } from '../scheduling/botValues.js';

/** `at` and every instant below are MICROSECONDS since the epoch: PostgreSQL orders by µs, a JS Date only keeps ms. */
export interface RecountMessage { conversationId: string; id: string; sender: string; at: number }
export interface RecountTransition { conversationId: string; id: string; toMode: string; at: number }
export interface RecountInput {
  messages: RecountMessage[];
  transitions: RecountTransition[];
  /** conversation ids with a non-test bot booking created in the period */
  botBookings: string[];
  from: number;
  to: number;
  now: number;
  windowUs: number;
}

export interface RecountResult {
  turnos: number;
  bot: number;
  persona: number;
  tardia: number;
  sinRespuesta: number;
  enCurso: number;
  medianaBotS: number | null;
  p90BotS: number | null;
  conversaciones: number;
  conIntervencion: number;
  conIntervencionYCita: number;
  citaBot: number;
  enCursoConv: number;
  respondidasBot: number;
  conTurnosSinRespuesta: number;
}

/** PostgreSQL's percentile_cont (linear interpolation between the closest ranks). */
function percentileCont(sorted: number[], p: number): number | null {
  if (sorted.length === 0) return null;
  const pos = p * (sorted.length - 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

const byTimeThenId = (a: { at: number; id: string }, b: { at: number; id: string }) => a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

export function recountConversations(input: RecountInput): RecountResult {
  const { from, to, now, windowUs } = input;
  const byConv = new Map<string, RecountMessage[]>();
  for (const m of input.messages) {
    const list = byConv.get(m.conversationId) ?? [];
    list.push(m);
    byConv.set(m.conversationId, list);
  }
  type State = 'bot' | 'persona' | 'tardia' | 'sin_respuesta' | 'en_curso';
  const turnsOf = new Map<string, State[]>();
  const botSeconds: number[] = [];
  for (const [conv, all] of byConv) {
    const msgs = all.filter((m) => m.at < now).sort(byTimeThenId);
    const starts = msgs.map((m, i) => ({ m, i })).filter(({ m, i }) => m.sender === 'user' && (i === 0 || msgs[i - 1].sender !== 'user'));
    starts.forEach(({ m: start, i }, k) => {
      if (start.at < from || start.at >= to) return;
      const nextStart = starts[k + 1]?.m.at ?? null;
      let reply: RecountMessage | null = null;
      for (let j = i + 1; j < msgs.length; j++) {
        if (nextStart !== null && msgs[j].at >= nextStart) break;
        if (msgs[j].sender !== 'user') { reply = msgs[j]; break; }
      }
      let state: State;
      if (reply && reply.at < start.at + windowUs) state = reply.sender === 'bot' ? 'bot' : 'persona';
      else if (reply) state = 'tardia';
      else if (start.at + windowUs <= now) state = 'sin_respuesta';
      else state = 'en_curso';
      if (state === 'bot') botSeconds.push((reply!.at - start.at) / 1_000_000);
      const list = turnsOf.get(conv) ?? [];
      list.push(state);
      turnsOf.set(conv, list);
    });
  }
  const allTurns = [...turnsOf.values()].flat();
  const count = (s: State) => allTurns.filter((x) => x === s).length;
  botSeconds.sort((a, b) => a - b);

  const booked = new Set(input.botBookings);
  const transitionsOf = new Map<string, RecountTransition[]>();
  for (const t of input.transitions) {
    const list = transitionsOf.get(t.conversationId) ?? [];
    list.push(t);
    transitionsOf.set(t.conversationId, list);
  }
  const population = new Set<string>([...turnsOf.keys(), ...booked]);
  const r = { conIntervencion: 0, conIntervencionYCita: 0, citaBot: 0, enCursoConv: 0, respondidasBot: 0, conTurnosSinRespuesta: 0 };
  for (const conv of population) {
    const teamMessage = (byConv.get(conv) ?? []).some((m) => m.sender === 'human_agent' && m.at >= from && m.at < to);
    const ts = transitionsOf.get(conv) ?? [];
    const movedToTeam = ts.some((t) => (t.toMode === 'pending' || t.toMode === 'human') && t.at >= from && t.at < to);
    const before = ts.filter((t) => t.at < from).sort(byTimeThenId).at(-1);
    const human = teamMessage || movedToTeam || (before !== undefined && before.toMode !== 'bot');
    const turns = turnsOf.get(conv) ?? [];
    if (human) {
      r.conIntervencion++;
      if (booked.has(conv)) r.conIntervencionYCita++;
    } else if (booked.has(conv)) r.citaBot++;
    else if (turns.includes('en_curso')) r.enCursoConv++;
    else if (turns.length > 0 && turns.every((x) => x === 'bot')) r.respondidasBot++;
    else r.conTurnosSinRespuesta++;
  }
  return {
    turnos: allTurns.length,
    bot: count('bot'),
    persona: count('persona'),
    tardia: count('tardia'),
    sinRespuesta: count('sin_respuesta'),
    enCurso: count('en_curso'),
    medianaBotS: percentileCont(botSeconds, 0.5),
    p90BotS: percentileCont(botSeconds, 0.9),
    conversaciones: population.size,
    ...r,
  };
}

/** A timestamptz as integer microseconds since the epoch (exact, as text). */
const US = (col: string) => `(extract(epoch FROM ${col}) * 1000000)::bigint::text`;

type Q = <T extends QueryResultRow>(text: string, values?: unknown[]) => Promise<QueryResult<T>>;

/** Reads the recount's plain rows (no message text). Written from the prose, not from the screen's SQL. */
export async function loadRecountInput(
  query: Q,
  p: { tenantId: string; clientId: string; fromIso: string; toIso: string; now: Date; windowMinutes?: number },
): Promise<RecountInput> {
  const CONVS = `
    SELECT c.id FROM conversations c ${ownerJoin('c')}
      LEFT JOIN contacts ct ON ct.id = c.contact_id
     WHERE c.tenant_id = $1 AND ${ownedUnambiguouslyBy('own', '$2::uuid')}
       AND coalesce(upper(trim(ct.name)), '') <> 'TEST'
       AND NOT EXISTS (SELECT 1 FROM attribution_touches t JOIN ads d ON d.id = t.ad_id WHERE t.id = ct.first_touch_id AND d.is_test)`;
  const [m, t, b] = await Promise.all([
    query<{ conversation_id: string; id: string; sender: string; at: string }>(
      `SELECT m.conversation_id, m.id::text AS id, m.sender, ${US('m.occurred_at')} AS at FROM handoff_messages m WHERE m.tenant_id = $1 AND m.conversation_id IN (${CONVS})`,
      [p.tenantId, p.clientId],
    ),
    query<{ conversation_id: string; id: string; to_mode: string; at: string }>(
      `SELECT t.conversation_id, t.id::text AS id, t.to_mode, ${US('t.created_at')} AS at FROM conversation_mode_transitions t WHERE t.tenant_id = $1 AND t.conversation_id IN (${CONVS})`,
      [p.tenantId, p.clientId],
    ),
    query<{ conversation_id: string }>(
      `SELECT DISTINCT a.source_conversation_id AS conversation_id
         FROM appointments a LEFT JOIN contacts ct ON ct.id = a.contact_id LEFT JOIN opportunities o ON o.id = a.opportunity_id
        WHERE a.tenant_id = $1 AND a.client_id = $2 AND ${botValueSql('a.origin')} AND a.created_at >= $3 AND a.created_at < $4
          AND a.source_conversation_id IN (${CONVS})
          AND coalesce(upper(trim(ct.name)), '') <> 'TEST'
          AND NOT EXISTS (SELECT 1 FROM attribution_touches t JOIN ads d ON d.id = t.ad_id
                           WHERE t.id = coalesce(o.origin_touch_id, ct.first_touch_id) AND d.is_test)`,
      [p.tenantId, p.clientId, p.fromIso, p.toIso],
    ),
  ]);
  return {
    messages: m.rows.map((r) => ({ conversationId: r.conversation_id, id: r.id, sender: r.sender, at: Number(r.at) })),
    transitions: t.rows.map((r) => ({ conversationId: r.conversation_id, id: r.id, toMode: r.to_mode, at: Number(r.at) })),
    botBookings: b.rows.map((r) => r.conversation_id),
    from: Date.parse(p.fromIso) * 1000,
    to: Date.parse(p.toIso) * 1000,
    now: p.now.getTime() * 1000,
    windowUs: (p.windowMinutes ?? 30) * 60_000_000,
  };
}
