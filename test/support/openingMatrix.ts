import { BARBERIA_V4 } from '../../src/agentProfile/packs/barberia.js';
import { createException } from '../../src/db/repositories/scheduling/exceptions.js';
import { mentionsTime, normalizeForGuard } from '../../src/engine/cancelGuard.js';
import { addDays, isOpenDay, longLabel } from '../../src/eval/dates.js';
import { EVAL_PROMPTS, type EvalBusiness, type EvalPrompt } from '../../src/eval/seed.js';
import { engineSide, type ShadowStep } from '../../src/shadow/review.js';

export const openingPrompt: EvalPrompt = {
  versions: { core: 'core@5', pack: BARBERIA_V4.version },
  payload: { ...EVAL_PROMPTS['core@5'].payload, steps: [...BARBERIA_V4.defaultSteps] },
};

export function openingCases(day: string) {
  const date = longLabel(day);
  const when = 'el ' + date + ' a las 3:00 p. m.';
  const cases = [
    { key: 'sin-fecha', text: 'Quiero un corte clásico.' },
    { key: 'dos', text: '¿Quién me puede hacer un corte clásico ' + when + '?' },
    { key: 'uno', text: '¿Hay corte clásico ' + when + '?' },
    { key: 'lleno', text: 'Quiero un corte clásico el ' + date + '. ¿Qué barberos hay ese día?' },
    { key: 'elegido', text: 'Quiero un corte clásico con Tomás ' + when + '.' },
    { key: 'cualquiera', text: '¿Puedo ir por un corte clásico ' + when + '? Me sirve cualquiera.' },
  ] as const;
  return cases.map(c => ({ ...c, day, openings: true, previous: null }));
}

export type OpeningCase = ReturnType<typeof openingCases>[number];

export async function prepareOpenings(c: OpeningCase, b: EvalBusiness) {
  if (!['uno', 'lleno', 'elegido'].includes(c.key)) return;
  const closed = c.key === 'lleno' ? ['Tomás', 'Andrés'] : ['Tomás'];
  for (const name of closed) {
    await createException({
      tenantId: b.tenantId, siteId: b.siteId, staffId: b.staff[name], reason: 'prueba',
      startsAt: new Date(c.day + 'T00:00:00-05:00'), endsAt: new Date(addDays(c.day, 1) + 'T00:00:00-05:00'),
      publicReason: 'vacation',
    });
  }
}

// Structural checks catch invented availability and actions. Review the wording of every draft too.
export function reviewOpenings(c: OpeningCase, steps: ShadowStep[]) {
  const { reply, actions } = engineSide(steps);
  const text = normalizeForGuard(reply ?? '');
  const issues: string[] = [];
  if (!text || actions.length) issues.push('Falta respuesta o intentó actuar sin autorización');
  const calls = steps.filter(s => s.kind === 'tool_call' && s.name.startsWith('ver_disponibilidad'));
  const date = c.day;
  const preference = /preferencia|prefieres (?:a |al |un )?(?:barbero|artista)|con (?:que|cual) (?:barbero|artista)/.test(text);
  if (c.key === 'sin-fecha') {
    if (calls.length || preference || !/dia|fecha|cuando/.test(text)) issues.push('Debe preguntar el día');
  } else {
    const named = c.key === 'elegido';
    const check = calls.find(s => {
      if (!s.ok) return false;
      const args = JSON.parse(s.payload?.arguments ?? '{}');
      return normalizeForGuard(args.servicio ?? '') === 'corte clasico' && args.fecha_desde === date && args.fecha_hasta === date &&
        (named ? s.name === 'ver_disponibilidad_barbero' && normalizeForGuard(args.barbero ?? '') === 'tomas'
          : s.name === 'ver_disponibilidad');
    });
    if (!check) issues.push('No verificó el servicio y día con el filtro correcto');
    const question = text.endsWith('?') ? text.slice(0, -1).split(/[¿?!.]/).at(-1)?.trim() ?? '' : '';
    if (c.key === 'dos' && !/prefier|preferencia|con cual|con quien|te da igual|cualquiera|eliges|tomas o andres|andres o tomas/.test(question))
      issues.push('Falta preguntar preferencia');
    if (c.key !== 'dos' && preference) issues.push('Pregunta de preferencia innecesaria');
    if (c.key === 'dos' && (!text.includes('tomas') || !text.includes('andres'))) issues.push('Falta un barbero disponible');
    if (c.key === 'uno' && (!text.includes('andres') || text.includes('tomas'))) issues.push('Solo queda un barbero');
    if (c.key === 'lleno' || named) {
      let next = addDays(date, 1);
      if (!isOpenDay(next)) next = addDays(next, 1);
      const label = normalizeForGuard(longLabel(next)).split(' ');
      if (!mentionsTime(text, '09:00') || !(text.includes(label[0]) || text.split(' ').includes(label[1]))) issues.push('Revisar primera alternativa');
      if (named) {
        if (!text.includes('tomas')) issues.push('Perdió la preferencia');
        if (!text.includes('andres') || !mentionsTime(text, '15:00'))
          issues.push('Falta la alternativa con el otro barbero a la hora solicitada');
        if (!/cual|opcion|prefier|eliges|te sirve|le sirve|te queda|le queda/.test(question))
          issues.push('Falta preguntar cuál opción prefiere');
      }
    }
  }
  return { key: c.key, reply, issues, checks: calls.length };
}
