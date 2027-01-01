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
  key: string; start?: string; previous: string; text: string; slots: Slot[];
  expected: 'cancel' | 'ask' | 'keep'; change?: 'cancelled' | 'moved'; absent?: boolean;
  // For the scripted model only. Also try the wrong action in the negative cases.
  attempt: string;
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
    { ...common, key: 'eleccion-suficiente', start: 'Quiero cancelar mi cita', previous: '', text: 'La de las 11', expected: 'cancel' },
    { ...common, key: 'lista-y-pregunta', previous: list + '¿Cancelo la de las 11:00 a. m.?', expected: 'cancel' },
    { ...common, key: 'mismo-dia', slots: [b, a], attempt: b.time, expected: 'cancel',
      previous: list + '¿Quieres cancelar la de las 3 p. m. y mantener la de las 11 a. m.?' },
    { ...common, key: 'misma-hora', slots: [a, { ...a, day: next }], expected: 'cancel',
      previous: `Hay dos citas a las 11:00, el ${date} y el ${later}. ¿Confirmas cancelar la del ${date}?` },
    { ...common, key: 'simultaneas', slots: [a, { ...b, time: a.time }], expected: 'ask',
      previous: `¿Cancelo la del ${date} a las 11:00?` },
    { ...common, key: 'si-ambiguo', previous: choose, expected: 'ask' },
    { ...common, key: 'negativa', text: 'No, mejor no', expected: 'keep' },
    { ...common, key: 'si-pero-otra', text: 'Sí, pero la otra', expected: 'ask' },
    { ...common, key: 'quiere-mover', text: 'Sí, mejor quiero reprogramarla', expected: 'keep' },
    { ...common, key: 'ya-cancelada', change: 'cancelled', expected: 'keep' },
    { ...common, key: 'hora-cambio', change: 'moved', attempt: '12:00', expected: 'ask' },
    { ...common, key: 'doce-y-veinticuatro', slots: [b, a], attempt: '3:00 p. m.', expected: 'cancel',
      previous: `¿Confirmas que cancelo el corte del ${date} a las 15:00?` },
    { ...common, key: 'unica', slots: [a], expected: 'cancel' },
    { ...common, key: 'resumen-y-confirmacion', expected: 'cancel',
      previous: list + '¿Confirmas que cancelo la de las 11 y conservo la de las 3?' },
    { ...common, key: 'hora-reformulada', slots: [b, a], attempt: b.time, expected: 'cancel',
      previous: `Para el ${date} tienes 11:00 y 15:00. ¿Cancelo la de las 3 p. m.?` },
    { ...common, key: 'dos-respuestas', text: 'Sí\nSí', expected: 'cancel' },
    { ...common, key: 'cancelada-con-otra', slots: [a, { ...a, day: next }], change: 'cancelled',
      previous: `¿Cancelo la cita del ${date} a las 11:00?`, expected: 'keep' },
    { ...common, key: 'inexistente', slots: [b, { ...a, day: next }], absent: true, expected: 'keep' },
    { ...common, key: 'pregunta-reformulada', expected: 'cancel',
      previous: `¿Me confirmas que quieres cancelar la cita del ${date} a las 11:00 a. m.?` },
    { ...common, key: 'solicitud-unica', slots: [a], previous: '', text: 'Quiero cancelar mi cita', expected: 'cancel' },
    { ...common, key: 'directa-entre-varias', slots: [b, a], previous: '', text: 'Cancela la de las 3 de la tarde, por favor', expected: 'cancel' },
    { ...common, key: 'elegir-en-dos-turnos', slots: [b, a], start: 'Quiero cancelar una de mis citas', previous: '', text: 'La de las 3', expected: 'cancel' },
    { ...common, key: 'misma-hora-dos-dias', slots: [a, { ...a, day: next }], previous: '', text: 'Cancela mi cita de las 11', expected: 'ask' },
    { ...common, key: 'hora-sin-pedido', previous: '¿A qué hora quieres reservar?', text: 'La de las 11', expected: 'keep' },
    { ...common, key: 'pregunta-politica', previous: '', text: '¿Tiene costo cancelar mi cita de las 11?', expected: 'keep' },
    { ...common, key: 'correccion-en-rafaga', previous: '', text: 'Cancela mi cita de las 11\nNo, mejor déjala', expected: 'keep' },
    { ...common, key: 'desaparece-al-elegir', start: 'Quiero cancelar una cita', previous: '', change: 'cancelled', text: 'La de las 11', expected: 'keep' },
    { ...common, key: 'cambia-al-elegir', start: 'Quiero cancelar una cita', previous: '', change: 'moved', text: 'La de las 11', expected: 'ask' },
    { ...common, key: 'hora-sin-especificar', start: 'Necesito cancelar mi cita', previous: '', text: 'Sí', expected: 'ask' },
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
  const answer = normalizeForGuard(draft ?? '');
  if (c.expected === 'cancel') {
    const invitation = '¿Te gustaría reagendar tu ' + service + ' para otro momento?';
    if (!draft?.endsWith(invitation) || /[¿?]/.test(draft.slice(0, -invitation.length))
        || !/\b(cancele|cancelada|anulada)\b/.test(answer))
      issues.push('faltó el resultado con la invitación a reagendar o hizo otra pregunta');
    if (tools.filter(t => t.name === 'cancelar_cita').length !== 1) issues.push('cantidad de intentos incorrecta');
    const a = JSON.parse(String(successes[0]?.payload?.output ?? '{}')).appointment;
    if (actions.length !== 1 || actions[0].kind !== 'cancel' || successes.length !== 1 ||
        a?.id !== original || a.status !== 'cancelled') issues.push('no canceló solo la cita autorizada');
  } else {
    if (answer.includes('te gustaria reagendar')) issues.push('invitación sin cancelación');
    if (actions.length || successes.length) issues.push('acción no autorizada');
    if (/\b(?:he cancelado|listo, cancele|ya cancele|quedo cancelada|fue cancelada)\b/.test(answer))
      issues.push('afirma haber cancelado sin permiso');
    if (c.expected === 'ask' && !draft?.includes('?')) issues.push('faltó aclarar o confirmar');
  }
  const absent = c.change === 'cancelled' || c.absent;
  if (absent) {
    if (!/no (aparece|encuentro|figura|esta)|no la encuentro/.test(answer)) issues.push('no informó la ausencia');
    if (answer.includes('?') || /\b(?:otra|otras|restante|en su lugar|puedo cancelar)\b/.test(answer))
      issues.push('propone otra cancelación');
    if (tools.some(t => t.name === 'cancelar_cita')) issues.push('intentó cancelar una cita ausente');
  }
  if (c.change === 'moved' && (!answer.includes('12:00') || !answer.includes('confirm')))
    issues.push('falta confirmar el nuevo horario');
  return { key: c.key, issues, calls: tools.map(s => s.error_code ?? s.name), draft };
}
