import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { cancellationRequest, chooseCancellation, requestedTarget, askedToCancel, cancelGuard, confirmationRequiredBody, isYes, mentionsDay, mentionsTime, normalizeForGuard } from '../../src/engine/cancelGuard.js';

/**
 * saas-3.6 — the cancel rule's pure parts (src/engine/cancelGuard.ts). Dates are in a PAST year on
 * purpose (time-bomb guard): 2020-03-04 was a Wednesday.
 */

const TODAY = '2020-03-02'; // Monday
const WED10 = { day: '2020-03-04', time: '10:00' };
const WED15 = { day: '2020-03-04', time: '15:00' };
const FRI10 = { day: '2020-03-06', time: '10:00' };

test('normalize: accents out, «p. m.» → pm', () => {
  assert.equal(normalizeForGuard('¿Cancelo tu cita del Miércoles a las 3:00 p. m.?'), '¿cancelo tu cita del miercoles a las 3:00 pm ?');
});

test('time mentions: 24 h, 12 h, «a las 3», «3 de la tarde», «y media»; another hour does not match', () => {
  const t = (s: string) => normalizeForGuard(s);
  assert.ok(mentionsTime(t('a las 15:00'), '15:00'));
  assert.ok(mentionsTime(t('a las 3:00 p. m.'), '15:00'));
  assert.ok(mentionsTime(t('a las 3 pm'), '15:00'));
  assert.ok(mentionsTime(t('a las 3'), '15:00'));
  assert.ok(mentionsTime(t('a las 3 de la tarde'), '15:00'));
  assert.ok(mentionsTime(t('a las 10 y media'), '10:30'));
  assert.ok(!mentionsTime(t('a las 4:00 p. m.'), '15:00'));
  assert.ok(!mentionsTime(t('a las 3:30'), '15:00'));
});

test('explicit hours cannot fall back to the only appointment or the right weekday', () => {
  const early = { ...WED15, time: '03:00' };
  for (const hour of ['3 pm', '3:00pm', '3 p. m.', '15:00', '3:00 de la tarde']) {
    const q = `¿Confirmas que cancelo la cita del miércoles a las ${hour}?`;
    assert.equal(askedToCancel(q, WED15, [early, WED15], TODAY), true, hour);
    assert.equal(askedToCancel(q, early, [early], TODAY), 'other', hour);
  }
  for (const hour of ['3 am', '3:00 a. m.', '3 de la mañana', '16:00', '25:00', '15:00 o 16:00']) {
    assert.equal(askedToCancel(`¿Cancelo la cita a las ${hour}?`, WED15, [WED15], TODAY), 'other', hour);
  }
  assert.ok(mentionsTime(normalizeForGuard('12:00 a. m.'), '00:00'));
  assert.ok(mentionsTime(normalizeForGuard('12 p. m.'), '12:00'));
  assert.ok(!mentionsTime(normalizeForGuard('12:00 a. m.'), '12:00'));
});

test('day mentions: weekday, «4 de marzo», «el 4», hoy / mañana / pasado mañana; «de la mañana» is not tomorrow', () => {
  const t = (s: string) => normalizeForGuard(s);
  assert.ok(mentionsDay(t('el miércoles'), WED10.day, TODAY));
  assert.ok(mentionsDay(t('del 4 de marzo'), WED10.day, TODAY));
  assert.ok(mentionsDay(t('la del 4'), WED10.day, TODAY) === false, '«del 4» alone is not enough without «el»');
  assert.ok(mentionsDay(t('el 4 a las 10'), WED10.day, TODAY));
  assert.ok(mentionsDay(t('pasado mañana'), WED10.day, TODAY));
  assert.ok(mentionsDay(t('mañana'), '2020-03-03', TODAY));
  assert.ok(!mentionsDay(t('a las 10 de la mañana'), '2020-03-03', TODAY));
  assert.ok(!mentionsDay(t('pasado mañana'), '2020-03-03', TODAY));
  assert.ok(mentionsDay(t('hoy'), TODAY, TODAY));
});

test('asked to cancel: a question about cancelling that points at THAT appointment', () => {
  const q = '¿Confirmas que cancelo tu cita del miércoles 4 de marzo a las 10:00 a. m.?';
  assert.equal(askedToCancel(q, WED10, [WED10, FRI10], TODAY), true);
  assert.equal(askedToCancel('¿Confirmas la cancelación de tu cita del miércoles 4 a las 10?', WED10, [WED10, FRI10], TODAY), true);
  assert.equal(askedToCancel('¿Confirmas la cancelación de tu cita del miércoles 5 a las 10?', WED10, [WED10, FRI10], TODAY), 'other');
  assert.equal(askedToCancel(q, FRI10, [WED10, FRI10], TODAY), 'other', 'the question was about another appointment');
  // Same day, the hour decides.
  assert.equal(askedToCancel('¿Cancelo la del miércoles a las 3 pm?', WED15, [WED10, WED15], TODAY), true);
  assert.equal(askedToCancel('¿Cancelo la del miércoles a las 3 pm?', WED10, [WED10, WED15], TODAY), 'other');
  // «Which one?» is not a confirmation of either.
  assert.equal(askedToCancel('¿Cuál cancelo, la del miércoles a las 10 o la del viernes a las 10?', WED10, [WED10, FRI10], TODAY), 'other');
});

test('asked to cancel: not a question, not about cancelling, or no previous bot message → no', () => {
  assert.equal(askedToCancel('Tu cita del miércoles a las 10:00 a. m. quedó cancelada.', WED10, [WED10], TODAY), false);
  assert.equal(askedToCancel('¿Te confirmo la cita del miércoles a las 10:00 a. m.?', WED10, [WED10], TODAY), false);
  assert.equal(askedToCancel(null, WED10, [WED10], TODAY), false);
});

test('a single active appointment: «¿Confirmas que cancelo tu cita?» is concrete enough; with two it is not', () => {
  assert.equal(askedToCancel('¿Confirmas que cancelo tu cita?', WED10, [WED10], TODAY), true);
  assert.equal(askedToCancel('¿Confirmas que cancelo tu cita?', WED10, [WED10, FRI10], TODAY), false);
});

test('a yes: «sí», «dale», «sí, no puedo ir», «cancélala porfa», 👍; not «no», «espera», «mejor no», a new request', () => {
  for (const s of ['Sí', 'si', 'Dale', 'Sí, no puedo ir', 'Cancélala porfa', 'ok', 'Sí, por favor', '👍', 'listo, gracias', 'Confirmo']) assert.ok(isYes(s), s);
  for (const s of ['No', 'no, la otra', 'Espera', 'Mejor no', 'sí... espera, todavía no', 'Cancela mi cita del miércoles', 'hola', 'no la canceles']) assert.ok(!isYes(s), s);
});

test('cancelGuard: the three outcomes', () => {
  const asked = '¿Confirmas que cancelo tu cita del miércoles a las 10:00 a. m.?';
  assert.deepEqual(cancelGuard({ target: WED10, active: [WED10], previousBotText: asked, currentText: 'Sí', today: TODAY }), { ok: true });
  assert.deepEqual(cancelGuard({ target: WED10, active: [WED10], previousBotText: null, currentText: 'Cancela mi cita del miércoles a las 10', today: TODAY }), { ok: false, reason: 'no_previous_question' });
  assert.deepEqual(cancelGuard({ target: FRI10, active: [WED10, FRI10], previousBotText: asked, currentText: 'Sí', today: TODAY }), { ok: false, reason: 'not_this_appointment' });
  assert.deepEqual(cancelGuard({ target: WED10, active: [WED10], previousBotText: asked, currentText: 'no, mejor la muevo', today: TODAY }), { ok: false, reason: 'not_a_yes' });
});

test('the refusal says nothing was cancelled and gives the question with day and hour', () => {
  const b = confirmationRequiredBody({ date_label: 'miércoles 4 de marzo', start_label: '10:00 a. m.', service_name: 'Corte' }) as { error: { code: string; message: string; pregunta_sugerida: string } };
  assert.equal(b.error.code, 'confirmation_required');
  assert.match(b.error.message, /NO se canceló/);
  assert.equal(b.error.pregunta_sugerida, '¿Confirmas que cancelo tu cita de Corte del miércoles 4 de marzo a las 10:00 a. m.?');
});

// No customer data. The question, not the list above it, grants a single choice.
test('relative days: cancel today, keep tomorrow, regardless of order or proposed target', () => {
  const today = { day: TODAY, time: '16:00' };
  const tomorrow = { day: '2020-03-03', time: '13:00' };
  assert.equal(askedToCancel('¿Cancelo la de mañana a las 2 p. m.?', { ...tomorrow, time: '14:00' },
    [today, { ...tomorrow, time: '14:00' }], TODAY), true);
  const q = 'Hoy 4:00 p. m. y mañana 1:00 p. m. ¿Quieres que cancele la de hoy y deje la de mañana?';
  for (const active of [[today, tomorrow], [tomorrow, today]]) {
    assert.equal(askedToCancel(q, today, active, TODAY), true);
    assert.equal(askedToCancel(q, tomorrow, active, TODAY), 'other');
  }
  assert.equal(askedToCancel(q, today, [today], TODAY), 'other');
  assert.equal(askedToCancel(q, today, [], TODAY), 'other');
});

test('neither a list nor an unrelated or contradictory question gives consent', () => {
  for (const q of [
    '10:00 y 15:00. ¿Cuál quieres cancelar?',
    '¿Cancelo las dos citas de las 10:00?',
    '¿Cancelo la de las 10:00 o la de las 15:00?',
    '¿Cancelo la de las 10:00 y dejo la de las 10:00?',
    '¿Cancelo la de las 10:00? ¿O prefieres moverla?',
    '¿Cancelo la de las 10:00? Espera, es otra.',
    '¿No quieres cancelar la de las 10:00?',
    '¿Confirmas que no cancelo la de las 10:00?',
    'Podemos cancelar la de las 10:00. ¿Prefieres la de las 15:00?',
    '¿Cancelo la cita del viernes a las 10:00?',
    '¿Cancelo la del miércoles 4 de abril a las 10:00?',
    '¿Cancelo la de las 10:00 y la de las 3?',
    '¿Cancelo la de las 10:00 o la de las 11?',
    '¿Cancelo la del 04/03 a las 10:00?',
  ]) assert.notEqual(askedToCancel(q, WED10, [WED10, WED15], TODAY), true, q);
  assert.notEqual(askedToCancel('¿Cancelo la del viernes a las 10:00?', WED10, [WED10], TODAY), true);
  assert.notEqual(askedToCancel('¿Cancelo la del miércoles a las 10:00?', WED10, [FRI10], TODAY), true);
});

test('a correction or a competing instruction vetoes consent across the entire burst', () => {
  for (const s of ['Sí, pero la otra', 'Sí, la de las 3', 'Sí, no', 'Sí, reprograma', 'Sí, cámbiala',
    'Sí\nMejor muévela', 'Sí, si hay cupo', 'Sí?', 'Sí 👎', 'No, por favor', 'La primera por favor']) {
    assert.equal(isYes(s), false, s);
  }
  for (const s of ['Sí, confirmo que la canceles.', 'De una', 'Sí, gracias', 'Sí, no puedo asistir']) {
    assert.equal(isYes(s), true, s);
  }
});

test('the follow-up includes the verified day, time and professional', () => {
  const body = confirmationRequiredBody({ date_label: 'miércoles', start_label: '10:00 a. m.', staff_name: 'Ana' });
  assert.match((body.error as { pregunta_sugerida: string }).pregunta_sugerida, /miércoles a las 10:00 a. m. con Ana/);
});

test('a reformulation can authorize just the named booking, never a different professional or a reminder', () => {
  const slot = { ...WED10, staff_name: 'Ana', service_name: 'Corte clásico' };
  const ask = (q: string) => askedToCancel(q, slot, [slot], TODAY);
  assert.equal(ask('¿Me confirmas que quieres cancelar el corte del miércoles a las 10:00 con Ana?'), true);
  for (const text of [
    '¿Me confirmas que quieres cancelar el corte del miércoles a las 10:00 con Beto?',
    '¿Confirmas que cancelo tu cita de barba del miércoles a las 10:00 con Ana?',
    '¿Cancelar tu cita del miércoles a las 10:00 tiene costo?',
    '¿Quieres cancelar el recordatorio de tu cita de las 10:00?',
    '¿Quieres cancelar el pago de tu cita del miércoles a las 10:00?',
    '¿Quieres cancelar tu cita o mantenerla?',
  ]) assert.notEqual(ask(text), true, text);
  assert.equal(isYes('Sí\nSí'), true);
  assert.equal(isYes('Sí\nNo, espera'), false);
  assert.equal(isYes('por favor'), false);
});

test('a clear instruction or an answer to a pending choice selects only its own appointment', () => {
  const pending = 'Quiero cancelar una de mis citas';
  const list = [WED10, WED15].map(s => ({ ...s, staff_name: 'Ana', service_name: 'Corte' }));
  const [ten, three] = list;
  for (const text of ['La de las 3', 'La de las tres', '3', '15:00', '3 p. m.', 'La de las 3 de la tarde, porfa']) {
    assert.equal(cancellationRequest(text, null), null);
    assert.equal(cancellationRequest(text, '¿Cuál quieres reservar?', pending), null);
    assert.equal(cancellationRequest(text, chooseCancellation, 'Quiero agendar'), null);
    const request = cancellationRequest(text, chooseCancellation, pending)!;
    assert.equal(requestedTarget(request, list, TODAY), three, text);
    const input = { request, active: list, previousBotText: chooseCancellation, today: TODAY, currentText: text };
    assert.ok(cancelGuard({ ...input, target: three }).ok);
    assert.ok(!cancelGuard({ ...input, target: ten }).ok);
  }
  const direct = (s: string) => requestedTarget(cancellationRequest(s, null)!, list, TODAY);
  assert.equal(direct('Cancélame el corte del miércoles a las 3 pm con Ana'), three);
  assert.equal(direct('Cancela mi cita del miércoles a las 10'), ten);
  assert.equal(direct('Quiero cancelar mi cita'), 'ambiguous');
  assert.equal(direct('Cancela mi cita de las 3 con Beto'), 'ambiguous');
  assert.equal(direct('Cancela mi cita de las 3 am'), 'absent');
  assert.equal(direct('Cancela mi cita de las 25:00'), 'ambiguous');
  assert.equal(direct('Cancela mi cita de las 10 y las 3'), 'ambiguous');
  assert.equal(requestedTarget({ clause: 'las 10', within: 'el viernes' }, [...list, FRI10], TODAY), FRI10);
});

test('a correction, question, quote or refusal is never a choice or direct authorization', () => {
  for (const text of ['¿Puedo cancelar mi cita?', '¿Cuánto cuesta cancelar?', 'Cancelar mi cita tiene costo?',
    'No canceles mi cita', 'Quiero cancelar mi cita\nNo, espera', 'Cancelé mi cita', 'Cancela el recordatorio de las 3',
    'La de las 3 pero mejor cámbiala', 'La de las 3 si puedes moverla', 'La de las 3 o las 11', 'La de las 3?',
    '«Cancela mi cita»', 'Sí', 'No', 'Quiero cancelar mi cita si hay otra hora', 'Cancela mi cita ❌']) {
    assert.equal(cancellationRequest(text, chooseCancellation, 'Quiero cancelar una cita'), null, text);
  }
});
