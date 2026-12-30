import type { TurnDetail, TurnMessage, TurnStepView } from './view.js';
import { errorWords, reasonWords, summarizeArguments, summarizeOutput, toolLabel, type Tone } from './words.js';

/**
 * saas-5a — the turn detail as a TIMELINE in plain words (pure; unit-tested): what the customer
 * wrote, the wait, each model round and tool with what it asked and got back, the reply or draft,
 * and how the turn ended. Raw payloads ride along for the collapsed «Ver todo» blocks.
 */

export type Mark = 'ok' | 'fail' | 'warn' | 'muted';

export type TimelineBody =
  | { kind: 'messages'; messages: TurnMessage[] }
  | { kind: 'model'; decision: string; text: string | null; toolCalls: Array<{ name: string; arguments: string }>; prompt: { instructions: string; user: string } | null;
      tokens: { in: number; cached: number; out: number; reasoning: number }; costUsd: number | null; requestId: string | null }
  | { kind: 'tool'; asked: string | null; got: string | null; simulated: boolean; rawArguments: unknown; rawOutput: unknown }
  | { kind: 'bubble'; text: string | null; state: string | null; draft: boolean; notice: boolean }
  | { kind: 'text'; text: string | null }
  | { kind: 'error'; plain: string; code: string | null; detail: string | null; raw: unknown };

export interface TimelineItem {
  key: string;
  mark: Mark;
  title: string;
  at: string | null;
  durationMs: number | null;
  body: TimelineBody | null;
  /** Payload purged after 90 days. */
  purged?: boolean;
}

const MARK_OF_TONE: Record<Tone, Mark> = { ok: 'ok', warn: 'warn', fail: 'fail', muted: 'muted' };

/** Delivery state of the reply in words. */
export function deliveryWords(reply: TurnDetail['reply']): string | null {
  if (!reply) return null;
  if (reply.status === 'failed') return 'No se envió';
  if (reply.delivery === 'read') return 'Enviado · entregado · leído';
  if (reply.delivery === 'delivered') return 'Enviado · entregado';
  if (reply.status === 'sent') return 'Enviado';
  if (reply.status === 'sending') return 'Enviando…';
  return reply.status;
}

function str(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}

function modelItem(s: TurnStepView): TimelineItem {
  const p = (s.payload ?? {}) as Record<string, unknown>;
  const toolCalls = Array.isArray(p.tool_calls) ? (p.tool_calls as Array<{ name: string; arguments: string }>) : [];
  const round = typeof p.round === 'number' ? p.round : null;
  const decision = toolCalls.length
    ? `Decidió: ${toolCalls.map((t) => toolLabel(t.name).toLowerCase()).join(', ')}.`
    : 'Escribió la respuesta.';
  return {
    key: `s${s.seq}`,
    mark: 'muted',
    title: round ? `El asistente pensó (ronda ${round})` : 'El asistente pensó',
    at: s.startedAt,
    durationMs: s.durationMs,
    purged: s.purged,
    body: {
      kind: 'model', decision: s.purged ? 'El detalle de este paso ya no se guarda (más de 90 días).' : decision, text: str(p.text), toolCalls,
      prompt: typeof p.instructions === 'string' ? { instructions: p.instructions, user: str(p.user) ?? '' } : null,
      tokens: { in: s.tokensIn ?? 0, cached: s.tokensCached ?? 0, out: s.tokensOut ?? 0, reasoning: s.tokensReasoning ?? 0 },
      costUsd: s.costUsd, requestId: s.requestId,
    },
  };
}

function toolItem(s: TurnStepView): TimelineItem {
  const p = (s.payload ?? {}) as Record<string, unknown>;
  const simulated = p.simulated === true;
  if (s.name === 'would_escalate') {
    return { key: `s${s.seq}`, mark: 'warn', title: toolLabel(s.name), at: s.startedAt, durationMs: null,
      body: { kind: 'text', text: `${reasonWords(str(p.reason_code)) ?? 'Una regla del asistente'}. En sombra no pasa a nadie.` } };
  }
  if (s.name === 'handoff_promise') {
    return { key: `s${s.seq}`, mark: s.ok ? 'warn' : 'fail', title: toolLabel(s.name), at: s.startedAt, durationMs: s.durationMs,
      body: { kind: 'text', text: simulated ? 'La respuesta decía que sigue una persona: en sombra solo se anota.' : s.ok ? 'La respuesta decía que sigue una persona, así que el asistente pasó la conversación.' : errorWords(s.errorCode) } };
  }
  const asked = summarizeArguments(p.arguments ?? (s.name.startsWith('reminder_') ? p : null));
  const got = s.ok ? summarizeOutput(p.output, simulated) : (summarizeOutput(p.output) ?? errorWords(s.errorCode));
  return {
    key: `s${s.seq}`, mark: s.ok ? (s.name === 'escalar_a_humano' ? 'warn' : 'ok') : 'fail', title: toolLabel(s.name), at: s.startedAt, durationMs: s.durationMs, purged: s.purged,
    body: s.purged ? { kind: 'text', text: 'El detalle de este paso ya no se guarda (más de 90 días).' }
      : { kind: 'tool', asked, got, simulated, rawArguments: p.arguments ?? null, rawOutput: p.output ?? null },
  };
}

/** The whole timeline of a turn. */
export function buildTimeline(d: TurnDetail): TimelineItem[] {
  const items: TimelineItem[] = [];
  items.push({ key: 'in', mark: 'muted', title: d.inbound.length > 1 ? `El cliente escribió ${d.inbound.length} mensajes` : 'El cliente escribió', at: d.inbound[0]?.at ?? d.firstInboundAt, durationMs: null,
    body: { kind: 'messages', messages: d.inbound } });
  const wait = d.timings.wait_ms;
  if (typeof wait === 'number' && wait > 0) {
    items.push({ key: 'wait', mark: 'muted', title: 'Esperó por si el cliente seguía escribiendo', at: d.lastInboundAt, durationMs: wait, body: null });
  }
  let typing: TimelineItem | null = null;
  for (const s of d.steps) {
    if (s.kind === 'send' && s.name === 'whatsapp.read_typing') {
      // The «visto» + «escribiendo» renewals are one line.
      if (!typing) {
        typing = { key: `s${s.seq}`, mark: s.ok ? 'muted' : 'warn', title: 'Mostró «visto» y «escribiendo…» al cliente', at: s.startedAt, durationMs: null, body: s.ok ? null : { kind: 'text', text: errorWords(s.errorCode) } };
        items.push(typing);
      }
      continue;
    }
    if (s.kind === 'model_call') { items.push(modelItem(s)); continue; }
    if (s.kind === 'error') {
      const p = (s.payload ?? {}) as Record<string, unknown>;
      items.push({ key: `s${s.seq}`, mark: 'fail', title: 'La llamada a OpenAI falló', at: s.startedAt, durationMs: s.durationMs,
        body: { kind: 'error', plain: errorWords(s.errorCode ? `model_${s.errorCode}` : null) ?? 'La llamada a OpenAI falló.', code: s.errorCode, detail: str(p.message), raw: s.payload } });
      continue;
    }
    if (s.kind === 'tool_call') { items.push(toolItem(s)); continue; }
    if (s.kind === 'send') {
      const p = (s.payload ?? {}) as Record<string, unknown>;
      const notice = p.handoff_notice === true;
      const draft = s.name === 'draft';
      const isReply = !draft && !notice;
      const title = draft
        ? (notice ? 'Redactó el aviso de que sigue una persona (no se envió)' : 'Redactó la respuesta (borrador, no se envió)')
        : (notice ? (s.ok ? 'Envió el aviso de que sigue una persona' : 'El aviso de que sigue una persona no se pudo enviar') : (s.ok ? 'Respondió' : 'La respuesta no se pudo enviar'));
      const state = draft ? 'No se envió (borrador)' : isReply ? (deliveryWords(d.reply) ?? (s.ok ? 'Enviado' : 'No se envió')) : (s.ok ? 'Enviado' : 'No se envió');
      items.push({ key: `s${s.seq}`, mark: draft ? 'muted' : s.ok ? 'ok' : 'fail', title, at: s.startedAt, durationMs: s.durationMs, purged: s.purged,
        body: { kind: 'bubble', text: str(p.text), state, draft, notice } });
      if (!s.ok && !draft) {
        items.push({ key: `s${s.seq}e`, mark: 'fail', title: 'Por qué no salió', at: null, durationMs: null,
          body: { kind: 'error', plain: errorWords(s.errorCode) ?? 'El envío falló.', code: s.errorCode, detail: d.reply?.failureCode ?? null, raw: null } });
      }
    }
  }
  // How it ended.
  const o = d.outcome;
  const live = d.kind === 'live';
  const after = live && o.handedOver ? ' La conversación quedó con una persona.' : '';
  // The end is never shown before the last step (the worker's clock and the DB's may differ by seconds).
  const lastAt = items.reduce<string | null>((m, i) => (i.at && (!m || i.at > m) ? i.at : m), null);
  const endAt = d.finishedAt && lastAt && lastAt > d.finishedAt ? lastAt : d.finishedAt;
  if (d.status === 'failed' || d.status === 'unknown' || d.status === 'capped' || d.status === 'stale') {
    items.push({ key: 'end', mark: MARK_OF_TONE[o.tone], title: o.label, at: endAt, durationMs: null,
      body: { kind: 'error', plain: `${errorWords(d.errorCode) ?? o.reason ?? ''}${after}`.trim(), code: d.errorCode, detail: d.errorDetail, raw: null } });
  } else if (d.status !== 'sent') {
    const text = [o.reason, d.status === 'escalated' && !d.noticeText ? 'El cliente no recibió aviso.' : null].filter(Boolean).join(' ');
    items.push({ key: 'end', mark: MARK_OF_TONE[o.tone], title: o.label, at: endAt, durationMs: null, body: text ? { kind: 'text', text } : null });
  }
  return items;
}

/** The context the bot saw, for «Historial que vio el asistente»: who wrote each message. */
export function senderWords(sender: string): string {
  if (sender === 'user') return 'Cliente';
  if (sender === 'bot') return 'Asistente';
  if (sender === 'human_agent') return 'Equipo';
  return sender;
}
