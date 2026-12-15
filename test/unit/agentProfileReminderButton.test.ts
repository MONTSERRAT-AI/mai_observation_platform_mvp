import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import {
  buttonAgentTurn, CONFIRM_REFUSAL_REASON, confirmationReply, reminderTapAction, reminderTapAppointmentId,
} from '../../src/agentProfile/reminderButton.js';

/**
 * saas-3.4-0 — the reminder buttons, ported verbatim from Gallery's n8n workflow («Texto de
 * confirmación», «Contexto del botón»). The golden test proves them against production runs; these
 * pin every branch and fallback so a careless edit fails here first.
 */

const ID = '3f1c2b7e-0000-4000-8000-000000000001';

test('the entry switch: only a confirm:/change: payload is a reminder tap', () => {
  assert.equal(reminderTapAction({ payload: `confirm:${ID}`, text: 'Confirmo' }), 'confirm');
  assert.equal(reminderTapAction({ payload: `change:${ID}` }), 'change');
  for (const tap of [{ payload: 'Confirm:x' }, { payload: ' confirm:x' }, { payload: '' }, {}, null, undefined]) assert.equal(reminderTapAction(tap), null);
  assert.equal(reminderTapAppointmentId({ payload: `confirm: ${ID} ` }), ID, 'cut after the first colon, trimmed');
  assert.equal(reminderTapAppointmentId({ payload: 'change:a:b' }), 'a:b');
});

test('the fixed «Confirmo» reply', () => {
  assert.equal(confirmationReply({ contact: { name: '  Ana María López ' }, start_label: '3:00 p. m.' }), '¡Gracias, Ana! Te esperamos a las 3:00 p. m.');
  assert.equal(confirmationReply({ contact: { name: 'Beto' }, start_label: '15:00' }), '¡Gracias, Beto! Te esperamos a las 15:00.', 'a period is added only when missing');
  assert.equal(confirmationReply({ contact: { name: '' }, start_label: '10:00 a. m.' }), '¡Gracias! Te esperamos a las 10:00 a. m.');
  assert.equal(confirmationReply({ contact: null, start_label: '' }), '¡Gracias! Te esperamos.');
  assert.equal(confirmationReply(undefined), '¡Gracias! Te esperamos.');
});

const APPT = { id: ID, service_name: 'Corte', staff_name: 'Ana', date_label: 'sábado 9 de enero', start_label: '11:00 a. m.', day: '<day>', time: '11:00' };

test('«Necesito cambiarla»: the agent gets the appointment it came from', () => {
  const t = buttonAgentTurn({ tap: { payload: `change:${ID}`, text: ' Necesito cambiarla ' }, appointments: [{ id: 'other' }, APPT] });
  assert.equal(t.textoInbox, 'Necesito cambiarla');
  assert.equal(t.textoAgente,
    'El cliente tocó "Necesito cambiarla" en el recordatorio de su cita de Corte con Ana del sábado 9 de enero a las 11:00 a. m. (dia_actual <day>, hora_actual 11:00). Quiere cambiarla: consulta la disponibilidad para el mismo servicio y artista y ofrécele horarios nuevos; muévela con reprogramar_cita solo cuando elija uno. Si lo que quiere es cancelarla, ayúdalo con eso.');
  const noStaff = buttonAgentTurn({ tap: { payload: `change:${ID}` }, appointments: [{ ...APPT, staff_name: null, service_name: '' }] });
  assert.equal(noStaff.textoInbox, 'Necesito cambiarla', 'the label falls back');
  assert.ok(noStaff.textoAgente.includes('recordatorio de su cita del sábado'), 'no service, no artist');
  assert.ok(noStaff.textoAgente.includes('para el mismo servicio y ofrécele'), 'no «y artista» without an artist');
});

test('«Necesito cambiarla» for an appointment no longer active', () => {
  const expected = 'El cliente tocó "Cambiar" en el recordatorio de una cita, pero esa cita ya no aparece entre sus citas activas. Revisa ver_mis_citas antes de responder y ayúdalo.';
  for (const appointments of [[{ ...APPT, id: 'other' }], [], undefined, { appointments: [APPT] }, null])
    assert.equal(buttonAgentTurn({ tap: { payload: `change:${ID}`, text: 'Cambiar' }, appointments }).textoAgente, expected);
});

test('«Confirmo» refused: the reason in the client’s words, or a technical problem', () => {
  const sentence = (reason: string, label = 'Confirmo') =>
    `El cliente tocó "${label}" en el recordatorio de su cita, pero no se pudo confirmar: ${reason}. Díselo en una frase, con honestidad, y ofrécele ayuda (por ejemplo, agendar otra cita).`;
  for (const [code, reason] of Object.entries(CONFIRM_REFUSAL_REASON))
    assert.equal(buttonAgentTurn({ tap: { payload: `confirm:${ID}`, text: 'Confirmo' }, confirmErrorCode: code }).textoAgente, sentence(reason));
  assert.equal(Object.keys(CONFIRM_REFUSAL_REASON).length, 5);
  for (const code of [null, undefined, 'internal_error', 'toString'])
    assert.equal(buttonAgentTurn({ tap: { payload: `confirm:${ID}` }, confirmErrorCode: code }).textoAgente, sentence('hubo un problema técnico al confirmarla'));
  assert.equal(buttonAgentTurn({ tap: { payload: `confirm:${ID}`, text: '' } }).textoInbox, 'Confirmo');
});
