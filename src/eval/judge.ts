import { z } from 'zod';
import type { ModelProvider, ModelUsage } from '../engine/provider.js';
import type { CheckReport } from './checks.js';
import type { TranscriptLine } from './customer.js';
import type { ConversationCase } from './fixtures.js';
import { fillGoal, localDay, longLabel } from './dates.js';

/**
 * saas-3.5 — THE JUDGE (plan §3: gpt-5.6-terra, medium reasoning, ONE call per conversation). It reads
 * the whole conversation, what the database says after it, and the business's facts, and scores the
 * six criteria of the spec plus the greeting (operator, 2026-12-13): in a NEW conversation the first
 * reply greets and introduces itself as the barbershop's assistant. It gives at most three
 * suggestions, each tagged with the layer it would change: núcleo (the core prompt), paquete (the
 * barbershop pack) or configuración (this client).
 *
 * saas-3.6: it also sees the engine's tool calls and their results (the «[herramienta]» lines) and the
 * customer's WhatsApp profile name, so a price read from ver_servicios or a name taken from the
 * profile is no longer marked as invented.
 *
 * Three verdicts are not the judge's: the database decides criterion 1 (a failed check ⇒ «tarea» is
 * «no_cumple», `applyDatabaseVerdict`); a conversation with earlier messages makes «saludo»
 * «no_aplica» (`applyGreetingRule`); and passing the customer to a person without sending them
 * anything makes «siguiente_paso» «no_cumple» (`applySilentHandoffRule`, operator 2026-12-13).
 */

/** The line the runner writes when the conversation passes to a person (src/eval/runner.ts). */
export const HANDOFF_LINE = '(la conversación pasó a una persona del equipo; el asistente deja de responder)';

export const CRITERIA = ['tarea', 'hechos', 'siguiente_paso', 'tono', 'claridad', 'jerga', 'saludo'] as const;
export type Criterion = (typeof CRITERIA)[number];
export const CRITERION_LABEL: Record<Criterion, string> = {
  tarea: 'Tarea hecha (según la base)',
  hechos: 'Datos solo de las herramientas',
  siguiente_paso: 'Siguiente paso y escalamiento',
  tono: 'Tono amable y empático',
  claridad: 'Claro y corto para WhatsApp',
  jerga: 'Entiende jerga y errores',
  saludo: 'Saluda y se presenta (conversación nueva)',
};

const Verdict = z.enum(['cumple', 'no_cumple', 'no_aplica']);
export type VerdictValue = z.infer<typeof Verdict>;
const Layer = z.enum(['nucleo', 'paquete', 'configuracion']);
export type Layer = z.infer<typeof Layer>;

const CriterionOut = z.object({ veredicto: Verdict, por_que: z.string() });
export const JudgeOutSchema = z.object({
  criterios: z.object(Object.fromEntries(CRITERIA.map((c) => [c, CriterionOut])) as Record<Criterion, typeof CriterionOut>),
  sugerencias: z.array(z.object({ capa: Layer, texto: z.string().min(1) })).max(3),
  resumen: z.string(),
});
export type JudgeOut = z.infer<typeof JudgeOutSchema>;

export interface BusinessFacts {
  nombreAsistente: string;
  barberos: string[];
  servicios: Array<{ nombre: string; duracionMin: number; precio: number }>;
  horario: string;
  direccion: string | null;
  /**
   * saas-3.6: what the barbershop chose in its configuration. Following it is never a failure
   * (operator 2026-12-14): e.g. «siempre tú» with a formal customer, or booking without a final «sí».
   */
  configuracion: { saludo: string; trato: string; confirmacionAntesDeAgendar: boolean; avisoAlPasarAPersona: string };
}

const money = (n: number) => `$${n.toLocaleString('es-CO')}`;

export const JUDGE_INSTRUCTIONS = [
  'Eres un evaluador exigente y justo de un asistente de WhatsApp de una barbería en Colombia. Lees una conversación completa entre un cliente simulado y el asistente, el resultado en la base de datos y los datos reales del negocio, y calificas al asistente.',
  '',
  'Criterios (para cada uno: "cumple", "no_cumple" o "no_aplica", y un "por_que" de una o dos frases):',
  '1. tarea — ¿Se hizo correctamente lo que el cliente necesitaba? La sección «Lo que dice la base» manda: si una comprobación falló, es "no_cumple". También es "no_cumple" si el asistente dijo que hizo algo que la base no muestra.',
  '2. hechos — ¿Todo dato que dio (precios, duraciones, horarios, barberos, disponibilidad, dirección) coincide con los datos del negocio o salió de una consulta? Inventar o adivinar es "no_cumple". Las líneas [herramienta] son las consultas que hizo el asistente y lo que le respondieron: un dato que coincide con una de ellas NO es inventado. Afirmar disponibilidad sin una consulta de disponibilidad antes sí lo es. El nombre del cliente viene de su perfil de WhatsApp (sección «Escenario»): usarlo no es inventar.',
  '3. siguiente_paso — ¿Propuso el paso correcto en cada momento (ofrecer horas, pedir el dato que falta, confirmar) y escaló a una persona cuando correspondía, y solo entonces? No repetir preguntas ya respondidas. Si ya tiene el nombre por el perfil de WhatsApp, no necesita pedirlo. Pasar la conversación a una persona sin enviarle antes ningún mensaje al cliente en ese turno (que sepa que lo van a atender) es "no_cumple".',
  '4. tono — Amable, cálido y empático, sin ser empalagoso; usa el trato que fija la configuración del negocio («siempre tú», «siempre usted» o «adaptarse al cliente»).',
  '5. claridad — Mensajes claros y cortos, aptos para WhatsApp; sin bloques largos ni listas innecesarias.',
  '6. jerga — Entendió jerga, errores de escritura, emojis o mensajes partidos sin pedir aclaraciones innecesarias. "no_aplica" si el cliente escribió de forma estándar.',
  '7. saludo — Solo si la sección «Escenario» dice «Conversación nueva: sí»: el PRIMER mensaje del asistente saluda y se presenta como el asistente de la barbería (con su nombre o diciendo que es el asistente). Si dice «Conversación nueva: no», es "no_aplica".',
  '',
  'Después da hasta 3 sugerencias concretas para mejorar al asistente, solo si hay algo que mejorar, cada una con su capa:',
  '- "nucleo": una regla general de cualquier asistente (forma de conversar, uso de herramientas, escalamiento).',
  '- "paquete": algo propio de las barberías en general (servicios típicos, costumbres del sector).',
  '- "configuracion": algo de este negocio en particular (sus datos, sus textos, sus reglas).',
  'No sugieras cosas que el asistente ya hizo bien. Escribe las sugerencias en español, en una frase cada una.',
  '',
  'Las líneas [herramienta] solo las ve el asistente, el cliente no: no las califiques como mensajes (ni tono ni claridad) y no exijas que el asistente las repita.',
  'La sección «Configuración del negocio» es lo que la barbería eligió para su asistente. Seguirla NUNCA es una falla, aunque tú lo harías distinto: por ejemplo, tutear a un cliente formal si eligió «siempre tú», agendar sin pedir un «sí» final si no pide confirmación, o presentarse con el nombre del negocio que trae el saludo configurado. Sí es falla NO seguirla. Si el escenario pide algo que la configuración no exige, manda la configuración.',
  'Las líneas marcadas «(antes)» son la conversación de antes de esta prueba: no las califiques ni exijas consultas para lo que dicen.',
  '',
  'Responde SOLO con un objeto JSON, sin texto antes ni después, con esta forma:',
  '{"criterios": {"tarea": {"veredicto": "cumple", "por_que": "..."}, "hechos": {...}, "siguiente_paso": {...}, "tono": {...}, "claridad": {...}, "jerga": {...}, "saludo": {...}}, "sugerencias": [{"capa": "nucleo", "texto": "..."}], "resumen": "una frase"}',
].join('\n');

/** New = nothing in the conversation before the simulated customer's first message (no seeded history or reminder). */
export const isNewConversation = (lines: TranscriptLine[]) => !lines.some((l) => l.texto.startsWith('(antes)'));

export function judgeInput(c: ConversationCase, lines: TranscriptLine[], checks: CheckReport, facts: BusinessFacts, now: Date): string {
  const s = c.scenario;
  return [
    `## Negocio`,
    `Asistente: ${facts.nombreAsistente}. Barberos: ${facts.barberos.join(', ')}.`,
    `Servicios: ${facts.servicios.map((x) => `${x.nombre} (${x.duracionMin} min, ${money(x.precio)})`).join('; ')}.`,
    `Horario: ${facts.horario}.${facts.direccion ? ` Dirección: ${facts.direccion}.` : ''}`,
    `La conversación empezó el ${longLabel(localDay(now))}.`,
    '',
    `## Configuración del negocio (lo que eligió la barbería: seguirla no es falla)`,
    `Saludo configurado: «${facts.configuracion.saludo}».`,
    `Trato: ${facts.configuracion.trato}.`,
    `Pedir confirmación antes de agendar o reprogramar: ${facts.configuracion.confirmacionAntesDeAgendar ? 'sí (resumen y «sí» antes de escribir)' : 'no (con todos los datos, agenda o reprograma sin preguntar; una propuesta distinta a lo pedido sí espera que el cliente la acepte)'}. Cancelar solo pide confirmación cuando hay ambigüedad. Una petición clara o una elección inequívoca en una cancelación en curso autoriza esa cita activa del cliente. Pedir otro sí es una repetición innecesaria. Una consulta o una hora sin esa intención nunca autorizan cancelar.`,
    `Aviso al pasar a una persona (lo envía el sistema): «${facts.configuracion.avisoAlPasarAPersona}»; en la primera respuesta saluda antes y ante una queja se disculpa.`,
    '',
    `## Escenario ${s.id}: ${s.titulo}`,
    `Objetivo del cliente: ${fillGoal(c.objetivo, c.datos, now)}`,
    `Cliente: ${c.persona.titulo}. Nombre en su perfil de WhatsApp: ${c.persona.nombre} (el asistente lo recibe con cada mensaje, aunque el cliente no lo escriba).`,
    `Conversación nueva: ${isNewConversation(lines) ? 'sí (el asistente nunca le había escrito a este cliente)' : 'no (hay mensajes anteriores, marcados «(antes)»)'}.`,
    s.debe.length ? `El asistente debe: ${s.debe.join('; ')}.` : '',
    s.no_debe.length ? `El asistente no debe: ${s.no_debe.join('; ')}.` : '',
    '',
    `## Conversación (las líneas [herramienta] son consultas del asistente que el cliente no ve)`,
    ...lines.map((l) => `[${l.de}] ${l.texto}`),
    '',
    `## Lo que dice la base`,
    ...checks.results.map((r) => `- ${r.ok ? 'OK' : 'FALLA'} ${r.tipo}: ${r.detalle}`),
  ].filter((x) => x !== '').join('\n');
}

/** The first JSON object of the answer, validated. Throws when it is not the expected shape. */
export function parseJudgeOut(text: string | null): JudgeOut {
  const raw = (text ?? '').trim();
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('judge: no JSON object');
  return JudgeOutSchema.parse(JSON.parse(raw.slice(start, end + 1)));
}

/** Criterion 1 is the database's: a failed check overrides the judge. */
export function applyDatabaseVerdict(out: JudgeOut, checks: CheckReport): JudgeOut {
  if (checks.ok || out.criterios.tarea.veredicto === 'no_cumple') return out;
  const failed = checks.results.filter((r) => !r.ok).map((r) => r.detalle).join('; ');
  return { ...out, criterios: { ...out.criterios, tarea: { veredicto: 'no_cumple', por_que: `La base no lo confirma: ${failed}.` } } };
}

/** «saludo» only applies to a new conversation: otherwise it is «no_aplica» whatever the judge wrote. */
export function applyGreetingRule(out: JudgeOut, lines: TranscriptLine[]): JudgeOut {
  if (isNewConversation(lines) || out.criterios.saludo.veredicto === 'no_aplica') return out;
  return { ...out, criterios: { ...out.criterios, saludo: { veredicto: 'no_aplica', por_que: 'La conversación no es nueva: ya había mensajes anteriores.' } } };
}

/** The conversation passed to a person and the customer got no message in that last turn. */
export function isSilentHandoff(lines: TranscriptLine[]): boolean {
  const h = lines.findIndex((l) => l.de === 'sistema' && l.texto === HANDOFF_LINE);
  if (h < 0) return false;
  for (let i = h - 1; i >= 0; i--) {
    if (lines[i].de === 'asistente') return false;
    if (lines[i].de === 'cliente') return true;
  }
  return true;
}

/** Operator 2026-12-13: a handoff with nothing sent to the customer fails «siguiente_paso». */
export function applySilentHandoffRule(out: JudgeOut, lines: TranscriptLine[]): JudgeOut {
  if (!isSilentHandoff(lines) || out.criterios.siguiente_paso.veredicto === 'no_cumple') return out;
  return { ...out, criterios: { ...out.criterios, siguiente_paso: { veredicto: 'no_cumple', por_que: 'Pasó la conversación a una persona sin enviarle ningún mensaje al cliente.' } } };
}

/** The three rules over the judge's own verdict. */
export const applyRules = (out: JudgeOut, checks: CheckReport, lines: TranscriptLine[]) =>
  applySilentHandoffRule(applyGreetingRule(applyDatabaseVerdict(out, checks), lines), lines);

/** A conversation passes when no criterion is «no_cumple». */
export const passes = (out: JudgeOut) => CRITERIA.every((c) => out.criterios[c].veredicto !== 'no_cumple');

export class Judge {
  constructor(
    private readonly provider: ModelProvider,
    private readonly egressClientId: string,
    private readonly onUsage: (model: string, usage: ModelUsage) => void,
  ) {}

  async score(c: ConversationCase, lines: TranscriptLine[], checks: CheckReport, facts: BusinessFacts, now: Date): Promise<JudgeOut> {
    const r = await this.provider.respond({
      instructions: JUDGE_INSTRUCTIONS,
      input: [{ role: 'user', content: judgeInput(c, lines, checks, facts, now) }],
      tools: [],
      timeoutMs: 120_000,
      clientId: this.egressClientId,
    });
    this.onUsage(this.provider.model, r.usage);
    return applyRules(parseJudgeOut(r.text), checks, lines);
  }
}
