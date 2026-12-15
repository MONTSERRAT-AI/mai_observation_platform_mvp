import { z } from 'zod';
import type { ModelProvider, ModelUsage } from '../engine/provider.js';
import { dayPhrase, fillGoal, localDay, longLabel, resolveDay } from './dates.js';
import type { ConversationCase } from './fixtures.js';

/**
 * saas-3.5 — THE SIMULATED CUSTOMER (plan §2: a cheap model, gpt-5.6-luna with low reasoning). It
 * plays one persona with one goal and writes the next customer turn from the conversation so far.
 * It answers JSON: the messages of its turn (several = a burst, for personas that write that way)
 * and whether it is done.
 */

/** «herramienta» lines (saas-3.6) are the engine's tool calls, for the judge: the customer never sees them. */
export interface TranscriptLine { de: 'cliente' | 'asistente' | 'sistema' | 'herramienta'; texto: string }

/** What the customer sees: the conversation without the engine's tool calls. */
export const customerView = (lines: TranscriptLine[]) => lines.filter((l) => l.de !== 'herramienta');
export interface CustomerTurn { mensajes: string[]; terminar: boolean }

const Out = z.object({ mensajes: z.array(z.string()), terminar: z.boolean() });

export function customerInstructions(c: ConversationCase, now: Date): string {
  const p = c.persona;
  const today = localDay(now);
  const days = (['dia', 'dia_nuevo'] as const)
    .map((k) => c.datos[k])
    .filter((d): d is string => !!d)
    .map((d) => `- Cuando tu objetivo habla de «${dayPhrase(d, now)}», se refiere al ${longLabel(resolveDay(d, now))}.`);
  return [
    `Eres ${p.nombre}, un cliente de una barbería de Bogotá que le escribe por WhatsApp al asistente de la barbería. Esto es una prueba del asistente, pero tú te comportas como un cliente real: nunca digas que eres una simulación, un modelo o una prueba.`,
    '',
    `Tu forma de escribir (${p.titulo}): ${p.estilo}`,
    `Trato: ${p.trato === 'usted' ? 'tratas al asistente de usted' : 'tuteas al asistente'}.`,
    `Ejemplos de cómo escribes: ${p.ejemplos.map((e) => `«${e}»`).join(', ')}.`,
    '',
    `Tu objetivo en esta conversación: ${fillGoal(c.objetivo, c.datos, now)}`,
    `Hoy es ${longLabel(today)}.`,
    ...days,
    '',
    'Reglas:',
    '- Escribe solo lo que escribiría el cliente, en español de Colombia y con tu estilo.',
    '- Mensajes cortos, como en WhatsApp. No uses listas ni formato.',
    '- No des todos los datos de entrada, salvo que tu objetivo lo diga: responde lo que te pregunten.',
    `- Si te piden tu nombre, es ${p.nombre}.`,
    '- Si tu objetivo dice que cambias de opinión, hazlo una sola vez y en el momento indicado.',
    c.bursts ? '- En cada turno mandas entre 2 y 4 mensajes cortos seguidos (un elemento de "mensajes" por cada mensaje).' : '- En cada turno mandas un solo mensaje.',
    '- Termina ("terminar": true) cuando tu objetivo se cumplió y ya agradeciste o te despediste, cuando te digan que una persona del equipo te va a atender, o cuando ya no tenga sentido seguir. No alargues la conversación sin necesidad.',
    '- Si el asistente no respondió, puedes insistir una vez.',
    '',
    'Responde SOLO con un objeto JSON, sin texto antes ni después: {"mensajes": ["..."], "terminar": false}. Si terminas sin nada más que decir, usa "mensajes": [].',
  ].join('\n');
}

export function renderTranscript(lines: TranscriptLine[]): string {
  if (!lines.length) return 'La conversación todavía no empieza. Escribe tu primer turno.';
  const body = lines.map((l) => `[${l.de}] ${l.texto}`).join('\n');
  return `Conversación hasta ahora:\n${body}\n\nEscribe tu próximo turno.`;
}

/** Lenient: the first JSON object in the text; plain text becomes one message. */
export function parseCustomerTurn(text: string | null, bursts: boolean): CustomerTurn {
  const raw = (text ?? '').trim();
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  let turn: CustomerTurn | null = null;
  if (start >= 0 && end > start) {
    try {
      const parsed = Out.safeParse(JSON.parse(raw.slice(start, end + 1)));
      if (parsed.success) turn = parsed.data;
    } catch { /* falls through */ }
  }
  if (!turn) turn = { mensajes: raw ? [raw] : [], terminar: !raw };
  const mensajes = turn.mensajes.map((m) => m.trim()).filter(Boolean).slice(0, 4);
  // A persona that writes in one message never sends a burst.
  return { mensajes: bursts || mensajes.length <= 1 ? mensajes : [mensajes.join(' ')], terminar: turn.terminar };
}

export class SimulatedCustomer {
  constructor(
    private readonly provider: ModelProvider,
    private readonly c: ConversationCase,
    private readonly now: Date,
    /** The synthetic client id the evaluation's own calls go out under (src/eval/run.ts). */
    private readonly egressClientId: string,
    private readonly onUsage: (model: string, usage: ModelUsage) => void,
  ) {}

  async next(lines: TranscriptLine[]): Promise<CustomerTurn> {
    const r = await this.provider.respond({
      instructions: customerInstructions(this.c, this.now),
      input: [{ role: 'user', content: renderTranscript(customerView(lines)) }],
      tools: [],
      timeoutMs: 60_000,
      clientId: this.egressClientId,
    });
    this.onUsage(this.provider.model, r.usage);
    return parseCustomerTurn(r.text, this.c.bursts);
  }
}
