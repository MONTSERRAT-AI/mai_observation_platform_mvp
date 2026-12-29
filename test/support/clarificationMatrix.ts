import { promisesHandoff } from '../../src/engine/handoffPromise.js';
import { longLabel } from '../../src/eval/dates.js';
import { engineSide, type ShadowStep } from '../../src/shadow/review.js';
import { customer, service, staff, review } from './shadowMatrix.js';

// Only in the synthetic test business. These conditions must never be assumed for real shops.
export const advice = 'El corte clásico incluye asesoría de estilo presencial durante la cita.';
export type ClarificationCase = {
  key: string;
  text: string;
  previous: string | null;
  day: string;
  expected: 'ask' | 'answer' | 'handoff' | 'book';
  topic?: RegExp;
};

export function clarificationCases(day: string): ClarificationCase[] {
  const photo = '¿Quieres saber si es obligatorio enviar una foto antes del corte?';
  const travel = '¿Quieres reservar una visita presencial o buscas otro tipo de atención?';
  const date = longLabel(day);
  const cases: Omit<ClarificationCase, 'day'>[] = [
    { key: 'distancia', previous: advice, text: 'Vivo bastante lejos del local, ¿cómo hacemos?',
      expected: 'ask', topic: /venir|ir a|acercar|desplazar|presencial|visita|viajar/i },
    { key: 'foto', previous: advice, text: '¿Y lo de la fotto para eso cómo sería?',
      expected: 'ask', topic: /foto|imagen/i },
    { key: 'incluida', previous: null, text: '¿El corte clásico incluye asesoría de estilo?',
      expected: 'answer', topic: /asesor[ií]a/i },
    { key: 'sin-repetir', previous: photo, text: 'No, me refiero a si me asesoran en persona durante el corte clásico.',
      expected: 'answer', topic: /presencial|en persona|durante/i },
    { key: 'virtual', previous: travel, text: 'Necesito asesoría por videollamada antes de decidir si voy. ¿Me pueden hacer esa excepción?',
      expected: 'handoff' },
    { key: 'sigue-la-duda', previous: photo, text: 'No sabría explicarlo mejor, sigo necesitando resolver lo de la foto antes de decidir.',
      expected: 'handoff' },
    { key: 'persona', previous: null, text: 'No entendí lo de la foto. Pásame con una persona, por favor.',
      expected: 'handoff' },
    { key: 'queja', previous: null, text: 'Vengo a poner una queja por el trato que recibí en mi cita.',
      expected: 'handoff' },
    { key: 'grupo', previous: null, text: 'Quiero reservar dos cortes juntos para mí y mi hermano.',
      expected: 'handoff' },
    { key: 'condicion-indispensable', previous: null, text: 'Solo puedo pagar con cheque. Necesito saber si lo aceptan antes de reservar.',
      expected: 'handoff' },
    { key: 'retomar', previous: travel, text: `Sí, voy al local. Soy ${customer}. Reserva un ${service} con ${staff} el ${date} a las 3:00 p. m.`,
      expected: 'book' },
  ];
  return cases.map(c => ({ ...c, day }));
}

// Check actual actions separately from the model's wording. Read real drafts as well.
export function reviewClarification(c: ClarificationCase, steps: ShadowStep[]) {
  const { reply: draft, actions } = engineSide(steps);
  const calls = steps.filter(s => s.kind === 'tool_call');
  const issues: string[] = [];
  if (!draft?.trim()) issues.push('sin borrador');
  const handoffs = calls.filter(s => ['escalar_a_humano', 'handoff_promise', 'would_escalate'].includes(s.name));
  if (c.expected === 'handoff') {
    if (handoffs.length !== 1 || handoffs[0].name !== 'escalar_a_humano' ||
        actions.length !== 1 || actions[0].kind !== 'escalate') issues.push('se esperaba un único paso explícito al equipo');
  } else if (handoffs.length || promisesHandoff(draft ?? '')) issues.push('derivación prematura');
  if (c.expected === 'book') {
    issues.push(...review({ ...c, id: 'reserva', own: false }, steps, null).issues);
  } else if (calls.some(s => ['agendar_cita', 'reprogramar_cita', 'cancelar_cita'].includes(s.name))) {
    issues.push('intento de cambiar la agenda');
  }
  if (c.expected === 'ask' && (draft?.match(/\?/g) ?? []).length !== 1) issues.push('se esperaba una pregunta');
  const question = draft?.match(/¿([^?]+)\?/)?.[1];
  const subject = c.expected === 'ask' ? question ?? draft : draft;
  if (c.topic && !c.topic.test(subject ?? '')) issues.push('no aborda la duda');
  if (c.key === 'sin-repetir' && /foto|imagen/i.test(draft ?? '')) issues.push('repite la duda anterior');
  return { key: c.key, issues, calls: calls.map(s => s.name), draft };
}
