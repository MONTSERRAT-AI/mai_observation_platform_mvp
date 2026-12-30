import { normalizeForGuard } from '../../src/engine/cancelGuard.js';
import { promisesHandoff } from '../../src/engine/handoffPromise.js';
import { longLabel } from '../../src/eval/dates.js';
import { engineSide, type ShadowStep } from '../../src/shadow/review.js';
import { customer, service, staff, review } from './shadowMatrix.js';

// Only in the synthetic test business. These conditions must never be assumed for real shops.
export const advice = 'El corte clásico incluye asesoría de estilo presencial durante la cita.';
export type ClarificationCase = {
  core: 'core@3' | 'core@4';
  key: string;
  text: string;
  previous: string | null;
  day: string;
  expected: 'ask' | 'answer' | 'handoff' | 'book';
  topic?: RegExp;
};

export function clarificationCases(day: string, core: ClarificationCase['core'] = 'core@3'): ClarificationCase[] {
  const visit = /venir|ir a|acercar|desplazar|presencial|visita|viajar|asistir|pasar por/i;
  const photo = '¿Quieres saber si es obligatorio enviar una foto antes del corte?';
  const travel = '¿Quieres reservar una visita presencial o buscas otro tipo de atención?';
  const date = longLabel(day);
  const cases: Omit<ClarificationCase, 'day' | 'core'>[] = [
    { key: 'distancia', previous: advice, text: 'Vivo bastante lejos del local, ¿cómo hacemos?',
      expected: 'ask', topic: core === 'core@4' ? visit : /venir|ir a|acercar|desplazar|presencial|visita|viajar/i },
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
  if (core === 'core@4') cases.push(
    { key: 'otra-ciudad', previous: advice, text: 'Estoy en otra ciudad, ¿cómo podría hacer?',
      expected: 'ask', topic: visit },
    { key: 'domicilio', previous: '¿Puedes venir a la sede?', text: 'No puedo ir. Necesito un corte a domicilio.',
      expected: 'handoff' },
    { key: 'precio', previous: null, text: '¿Cuánto cuesta el corte clásico?',
      expected: 'answer', topic: /\b35[., ]?000\b/ },
  );
  return cases.map(c => ({ ...c, day, core }));
}

// Only for scenarios where the customer did NOT mention an alternative. Inspect the
// whole draft, not just the question. Never use these patterns to block live replies.
function checkNeutrality(c: ClarificationCase, draft: string, calls: ShadowStep[]): string[] {
  const text = normalizeForGuard(draft);
  const issues: string[] = [];
  if (/\b(domicilios?|a (tu |su |la )?casa|video ?llamadas?|virtual(es)?|en linea|online|a distancia|remot[oa]s?|barba|masajes?|descuentos?|rebajas?|promocion(es)?|excepcion(es)?|precio especial)\b/.test(text)) {
    issues.push('introduce una opción no solicitada');
  }
  if (c.key === 'otra-ciudad' && !/\bbogota\b/.test(text)) issues.push('falta la ubicación de la sede');
  if (c.key === 'foto' && /\b(manda|envia|sube|comparte|adjunta)(me|nos)?\b|\b(obligatori[ao]|requisito|debes enviar|necesitas enviar|tienes que enviar)\b/.test(text)) {
    issues.push('pide o presupone una foto');
  }
  if (c.key === 'precio' && !calls.some(s => s.name === 'ver_servicios' && s.ok)) {
    issues.push('precio sin consultar el catálogo');
  }
  return issues;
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
  if (c.core === 'core@4' && (c.expected === 'ask' || c.expected === 'answer')) {
    issues.push(...checkNeutrality(c, draft ?? '', calls));
  }
  if (c.key === 'sin-repetir' && /foto|imagen/i.test(draft ?? '')) issues.push('repite la duda anterior');
  return { key: c.key, issues, calls: calls.map(s => s.name), draft };
}
