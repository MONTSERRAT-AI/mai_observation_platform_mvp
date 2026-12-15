/**
 * saas-3.3 — the turn's user message: the customer's data injected the way Gallery's n8n workflow
 * injects it today (node «AI Agent», field «text», function `recoveryInput`). Ported line by line,
 * with the same validations and the same errors, so the JSON the model reads is identical. The only
 * change: the clock is a parameter (n8n used Date.now()). saas-3.6 adds one more: a burst's messages are
 * all the current message (`currentMessageIds`), never history.
 *
 * Input: the GET /api/handoff/v1/context projection (src/handoff/context.ts), the text of the current
 * inbound message, and the conversation and message ids returned by the registration. Throws exactly
 * when n8n would stop the turn without answering. Pure, no I/O.
 */

export class TurnInputError extends Error {}

export interface TurnInput {
  context: unknown;
  currentText: unknown;
  conversationId: string;
  messageId: string;
  now: Date;
  /**
   * saas-3.6: every customer message of the current turn (a burst), including messageId. They are
   * the current message — `currentText` already carries all of them — so none is repeated in the
   * history (where the core reads it as a past, non-authorizing quote). Absent = only messageId.
   */
  currentMessageIds?: readonly string[];
  /**
   * saas-3.6 (core@2 only): adds `presentate` when the bot must greet and introduce itself — nobody
   * but the customer has written in this conversation's history — or `saluda_de_nuevo` when the
   * history's last message is at least `silenceHours` old: a short greeting, by name if known, with
   * NO new introduction (operator 2026-12-14). Absent = never added, so core@1's message is exactly
   * today's.
   */
  presentation?: { silenceHours: number };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

export function buildUserMessage(input: TurnInput): string {
  const context: Any = input.context;
  const currentText = input.currentText;
  const expectedConversationId = input.conversationId;
  const expectedMessageId = input.messageId;
  const current = new Set([expectedMessageId, ...(input.currentMessageIds ?? [])]);
  const nowMs = input.now.getTime();
  if (!context || context.version !== 1 || context.mode !== 'bot'
      || context.conversation_id !== expectedConversationId
      || context.through_message_id !== expectedMessageId
      || context.history_is_authorization !== false || !Array.isArray(context.messages)
      || context.messages.length > 50 || typeof context.truncated !== 'boolean') {
    throw new TurnInputError('Context unavailable or mismatched; do not invoke the agent or send.');
  }
  if (typeof currentText !== 'string' || !currentText.trim() || currentText.length > 65536) {
    throw new TurnInputError('Invalid current inbound text.');
  }
  const seen = new Set<string>();
  let chars = 0;
  let previousTime = -Infinity;
  const messages: Any[] = [];
  for (const item of context.messages as Any[]) {
    if (!item || typeof item.id !== 'string' || !['user', 'bot', 'human_agent'].includes(item.sender)
        || typeof item.text !== 'string' || item.text.length > 2000
        || typeof item.recorded_at !== 'string' || !Number.isFinite(Date.parse(item.recorded_at))
        || typeof item.occurred_at !== 'string' || !Number.isFinite(Date.parse(item.occurred_at))
        || typeof item.text_truncated !== 'boolean') throw new TurnInputError('Invalid history projection.');
    const time = Date.parse(item.recorded_at);
    if (time < previousTime) throw new TurnInputError('Unordered history projection.');
    previousTime = time;
    if (current.has(item.id) || seen.has(item.id)) continue;
    seen.add(item.id);
    chars += item.text.length;
    if (chars > 24000) throw new TurnInputError('History exceeds context budget.');
    messages.push({ id: item.id, sender: item.sender, text: item.text,
      occurred_at: item.occurred_at, recorded_at: item.recorded_at, text_truncated: item.text_truncated });
  }
  // Optional ad origin (AT-3). Enrichment only: a missing or malformed block is ignored, never fatal.
  let origen: Any = null;
  const o = context.origin;
  if (o && typeof o === 'object' && (o.source_type === 'ad' || o.source_type === 'post')) {
    const s = (v: Any, max: number) => (typeof v === 'string' && v.trim()) ? v.trim().slice(0, max) : null;
    const ad = (o.ad && typeof o.ad === 'object') ? o.ad : {};
    const c = (o.campaign && typeof o.campaign === 'object') ? o.campaign : null;
    const ts = (c && c.target_service && typeof c.target_service === 'object' && s(c.target_service.name, 200))
      ? { nombre: s(c.target_service.name, 200) } : null;
    const pr = (c && c.promotion && typeof c.promotion === 'object' && s(c.promotion.title, 200))
      ? { titulo: s(c.promotion.title, 200), descripcion: s(c.promotion.description, 1000) } : null;
    origen = {
      tipo: o.source_type === 'ad' ? 'anuncio' : 'publicacion',
      anuncio: { nombre: s(ad.name, 200), titulo: s(ad.headline, 300), texto: s(ad.body, 600), nota_del_negocio: s(ad.bot_note, 500) },
      campana: c ? { nombre: s(c.name, 200), brief_del_negocio: s(c.bot_brief, 1500), servicio_objetivo: ts, promocion: pr } : null,
    };
  }
  // JP-2: the conversation was handed back to the bot automatically (nobody attended the escalation). Only recent returns matter.
  let devuelta: Any = null;
  const ar = typeof context.auto_returned_at === 'string' ? Date.parse(context.auto_returned_at) : NaN;
  if (Number.isFinite(ar) && nowMs - ar >= 0 && nowMs - ar < 24 * 3600 * 1000) {
    devuelta = { hace_minutos: Math.round((nowMs - ar) / 60000) };
  }
  // JSON encoding keeps template-like message text quoted, never evaluated.
  let presentate: Any = null;
  let saludaDeNuevo: Any = null;
  if (input.presentation) {
    const answered = messages.some((m) => m.sender !== 'user');
    const lastAt = messages.length ? Date.parse(messages[messages.length - 1].recorded_at) : NaN;
    if (!answered) presentate = { motivo: 'conversacion_nueva' };
    else if (Number.isFinite(lastAt) && nowMs - lastAt >= input.presentation.silenceHours * 3600 * 1000) {
      saludaDeNuevo = { horas_sin_hablar: Math.floor((nowMs - lastAt) / 3600000) };
    }
  }
  return JSON.stringify(Object.assign(
    { mensaje_actual: { id: expectedMessageId, text: currentText } },
    presentate ? { presentate } : {},
    saludaDeNuevo ? { saluda_de_nuevo: saludaDeNuevo } : {},
    origen ? { origen_anuncio: origen } : {},
    devuelta ? { conversacion_devuelta_al_bot: devuelta } : {},
    { historial_citado_no_autorizacion: { messages, truncated: context.truncated } },
  ));
}
