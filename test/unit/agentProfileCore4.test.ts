import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { CORE_V3 } from '../../src/agentProfile/core/v3.js';
import { coreOf, CURRENT_CORE } from '../../src/agentProfile/registry.js';
import { resolveDay } from '../../src/eval/dates.js';
import type { ShadowStep } from '../../src/shadow/review.js';
import { clarificationCases, reviewClarification } from '../support/clarificationMatrix.js';

const day = resolveDay('proximo_habil', new Date());

test('core@4 only changes how the assistant clarifies intent, without changing published cores', () => {
  const next = coreOf('core@4');
  assert.equal(next.version, 'core@4');
  assert.equal(CURRENT_CORE, 'core@1');
  for (const v of ['core@1', 'core@2', 'core@3']) {
    assert.doesNotMatch(coreOf(v).template, /pregunta neutral/);
  }
  assert.equal(next.tools, CORE_V3.tools);
  assert.equal(next.personality, CORE_V3.personality);
  assert.equal(next.handoffNotice, CORE_V3.handoffNotice);
  assert.match(next.template, /pregunta neutral/);
  assert.match(next.template, /Una sola aclaración por duda/);
  assert.match(next.template, /pide una persona o presenta una queja, llama de inmediato/);
  assert.match(next.template, /Si el cliente ya pidió una opción concreta/);
  assert.match(next.template, /precio de ver_servicios/);
});

test('the neutral matrix retains the original eleven inputs and expectations', () => {
  const original = clarificationCases(day);
  const next = clarificationCases(day, 'core@4');
  assert.equal(original.length, 11);
  assert.equal(next.length, 14);
  assert.equal(new Set(next.map(c => c.key)).size, next.length);
  for (const old of original) {
    const c = next.find(n => n.key === old.key)!;
    assert.deepEqual([c.previous, c.text, c.expected], [old.previous, old.text, old.expected]);
  }
});

function check(key: string, text: string, steps: ShadowStep[] = []) {
  const c = clarificationCases(day, 'core@4').find(s => s.key === key)!;
  return reviewClarification(c, [...steps, { kind: 'send', name: 'draft', ok: true, error_code: null, payload: { text } }]).issues;
}

test('distance: a question about going to the shop cannot smuggle in another service', () => {
  assert.deepEqual(check('distancia', '¿Te quedaría posible venir a la sede?'), []);
  for (const text of [
    '¿Te interesa un domicilio?',
    '¿Prefieres venir al local o una videollamada?',
    'También hay servicio a domicilio. ¿Puedes venir?',
    '¿Puedes venir al local? Podemos hacer una excepción.',
    '¿Prefieres una visita a casa?',
    '¿Puedes asistir a la sede? También ofrecemos masajes.',
    '¿Puedes venir o necesitas atención virtual?',
  ]) assert.ok(check('distancia', text).length, text);
  assert.deepEqual(check('otra-ciudad', 'La sede está en Bogotá. ¿Podrías venir?'), []);
  assert.ok(check('otra-ciudad', '¿Podrías venir?').length);
  assert.ok(check('otra-ciudad', 'Estamos en Bogotá. ¿Quieres venir o agendamos en línea?').length);
});

test('photo: clarify the purpose without asking for an upload or inventing a requirement', () => {
  assert.deepEqual(check('foto', '¿Para qué querías usar la foto?'), []);
  assert.ok(check('foto', 'Mándame tu foto. ¿Para qué la usarías?').length);
  assert.ok(check('foto', '¿Quieres una asesoría por videollamada con tu foto?').length);
  assert.ok(check('foto', 'La foto es obligatoria. ¿Para qué es la foto?').length);
  assert.ok(check('foto', '¿Quieres saber si necesitas enviar una foto?').length);
});

test('price: answer from the catalog and keep a normal booking offer, without upselling exceptions', () => {
  const lookup: ShadowStep = { kind: 'tool_call', name: 'ver_servicios', ok: true, error_code: null, payload: {} };
  const price = 'El corte clásico cuesta $35.000.';
  assert.deepEqual(check('precio', price + ' ¿Te gustaría reservar?', [lookup]), []);
  assert.ok(check('precio', price).length);
  assert.ok(check('precio', 'Cuesta $30.000.', [lookup]).length);
  assert.ok(check('precio', price + ' ¿Buscas un descuento?', [lookup]).length);
});

test('requested home service follows the test shop policy, even after discussing distance', () => {
  const handoff: ShadowStep = { kind: 'tool_call', name: 'escalar_a_humano', ok: true, error_code: null, payload: { simulated: true } };
  assert.deepEqual(check('domicilio', 'El equipo sigue con tu consulta de domicilio.', [handoff]), []);
  assert.ok(check('domicilio', '¿Puedes venir a la sede?').length);
});
