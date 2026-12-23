import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { askedToCancel, cancelGuard, confirmationRequiredBody, isYes, mentionsDay, mentionsTime, normalizeForGuard } from '../../src/engine/cancelGuard.js';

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
