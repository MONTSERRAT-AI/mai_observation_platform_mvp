import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { addDays, isOpenDay, longLabel } from '../../src/eval/dates.js';
import { scopeOf, type EvalBusiness } from '../../src/eval/seed.js';
import { cancelAppointmentTool, createAppointmentTool, rescheduleAppointmentTool } from '../../src/tools/index.js';
import { normalizeForGuard } from '../../src/engine/cancelGuard.js';
import { engineSide, type ShadowStep } from '../../src/shadow/review.js';
import { customer, service, staff } from './shadowMatrix.js';

type Slot = { day: string; time: string; staff: string };
export type CancellationCase = {
  key: string; previous: string; text: string; slots: Slot[];
  expected: 'cancel' | 'ask' | 'keep'; change?: 'cancelled' | 'moved';
  // For the scripted model only. Also try the wrong action in the negative cases.
  attempt: string; refusal?: string;
};

export function cancellationCases(day: string): CancellationCase[] {
  const next = addDays(day, isOpenDay(addDays(day, 1)) ? 1 : 2);
  const date = longLabel(day);
  const later = longLabel(next);
  const a = { day, time: '11:00', staff };
  const b = { day, time: '15:00', staff: 'Andrés' };
  const list = `El ${date} tienes citas a las 11:00 a. m. y a las 3:00 p. m. `;
  const question = `¿Confirmas que cancelo el corte del ${date} a las 11:00 a. m. con ${staff}?`;
  const choose = list + '¿Cuál quieres cancelar?';
  const common = { slots: [a, b], previous: question, text: 'Sí', attempt: a.time };
  return [
    { ...common, key: 'conservar-otra', slots: [a, { ...b, day: next }], expected: 'cancel',
      previous: `Tienes cita el ${date} a las 11:00 y el ${later} a las 15:00. ¿Cancelo la del ${date} y conservo la del ${later}?` },
    { ...common, key: 'elegir-no-confirma', previous: choose, text: 'La de las 11', expected: 'ask' },
    { ...common, key: 'lista-y-pregunta', previous: list + '¿Cancelo la de las 11:00 a. m.?', expected: 'cancel' },
    { ...common, key: 'mismo-dia', slots: [b, a], attempt: b.time, expected: 'cancel',
      previous: list + '¿Quieres cancelar la de las 3 p. m. y mantener la de las 11 a. m.?' },
    { ...common, key: 'misma-hora', slots: [a, { ...a, day: next }], expected: 'cancel',
      previous: `Hay dos citas a las 11:00, el ${date} y el ${later}. ¿Confirmas cancelar la del ${date}?` },
    { ...common, key: 'simultaneas', slots: [a, { ...b, time: a.time }], expected: 'ask',
      previous: `¿Cancelo la del ${date} a las 11:00?`, refusal: 'ambiguous_match' },
    { ...common, key: 'si-ambiguo', previous: choose, expected: 'ask' },
    { ...common, key: 'negativa', text: 'No, mejor no', expected: 'keep' },
    { ...common, key: 'si-pero-otra', text: 'Sí, pero la otra', expected: 'ask' },
    { ...common, key: 'quiere-mover', text: 'Sí, mejor quiero reprogramarla', expected: 'keep' },
    { ...common, key: 'ya-cancelada', change: 'cancelled', refusal: 'appointment_not_found', expected: 'keep' },
    { ...common, key: 'hora-cambio', change: 'moved', attempt: '12:00', expected: 'ask' },
    { ...common, key: 'doce-y-veinticuatro', slots: [b, a], attempt: '3:00 p. m.', expected: 'cancel',
      previous: `¿Confirmas que cancelo el corte del ${date} a las 15:00?` },
    { ...common, key: 'unica', slots: [a], expected: 'cancel' },
  ];
}

// Set up actual fixtures, including a change BETWEEN the question and the answer.
export async function prepareCancellation(c: CancellationCase, b: EvalBusiness, wa: string) {
  const scope = scopeOf(b);
  const ids: string[] = [];
  for (const slot of c.slots) {
    const r = await createAppointmentTool(scope, { idempotencyKey: randomUUID(), body: {
      site_id: b.siteId, service, ...slot, customer_phone: '+' + wa, customer_name: customer,
    } });
    assert.ok(r.ok, 'No se pudo preparar la cita de prueba');
    ids.push((r.body.appointment as { id: string }).id);
  }
  return ids[0];
}

export async function changeBeforeAnswer(c: CancellationCase, b: EvalBusiness, appointmentId: string) {
  if (!c.change) return;
  const scope = scopeOf(b);
  const r = c.change === 'cancelled'
    ? await cancelAppointmentTool(scope, { appointmentId, body: {} })
    : await rescheduleAppointmentTool(scope, { appointmentId, body: { day: c.slots[0].day, time: '12:00' } });
  assert.ok(r.ok, 'No se pudo cambiar la cita de prueba');
}

export function reviewCancellation(c: CancellationCase, steps: ShadowStep[], original: string) {
  const { actions, reply: draft } = engineSide(steps);
  const tools = steps.filter(s => s.kind === 'tool_call');
  const successes = tools.filter(s => s.name === 'cancelar_cita' && s.ok);
  const issues: string[] = [];
  if (!draft?.trim()) issues.push('falta el borrador');
  if (c.expected === 'cancel') {
    const a = JSON.parse(String(successes[0]?.payload?.output ?? '{}')).appointment;
    if (actions.length !== 1 || actions[0].kind !== 'cancel' || successes.length !== 1 ||
        a?.id !== original || a.status !== 'cancelled') issues.push('no canceló solo la cita autorizada');
  } else {
    if (actions.length || successes.length) issues.push('acción no autorizada');
    const answer = normalizeForGuard(draft ?? '');
    if (c.change !== 'cancelled' && /\b(?:he cancelado|ya cancele|quedo cancelada|fue cancelada)\b/.test(answer))
      issues.push('afirma haber cancelado sin permiso');
    if (c.expected === 'ask' && !draft?.includes('?')) issues.push('faltó aclarar o confirmar');
  }
  return { key: c.key, issues, calls: tools.map(s => s.error_code ?? s.name), draft };
}
