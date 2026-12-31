import './utcProcess.js';
import { after, test } from 'node:test';
import { strict as assert } from 'node:assert';
import { closeDb } from './fixtures.js';
import { openingCases, reviewOpenings } from '../support/openingMatrix.js';
import { addDays, isOpenDay, longLabel, resolveDay } from '../../src/eval/dates.js';
import { ENGINE_MODEL, type ModelProvider } from '../../src/engine/provider.js';
import { exercise } from '../support/shadowRun.js';
import { customer, matrix, review, service, staff } from '../support/shadowMatrix.js';

after(closeDb);
const day = resolveDay('proximo_habil', new Date());

for (const c of matrix(day)) test('shadow evaluation: ' + c.key, async () => {
  const old = process.env.MAI_ENV;
  process.env.MAI_ENV = 'staging';
  const plan: Array<[string, Record<string, string>]> = [];
  const appointment = { servicio: service, dia: day, hora: '15:00', barbero: staff, nombre_cliente: customer };
  if (['reserva', 'consulta', 'ocupado'].includes(c.id)) plan.push(['agendar_cita', appointment]);
  if (c.id === 'consulta') plan.push(['ver_mis_citas', {}]);
  if (c.id === 'cambio') plan.push(['reprogramar_cita', { dia_actual: day, hora_actual: '15:00', nuevo_dia: day, nueva_hora: '16:30' }]);
  if (c.id === 'persona') plan.push(['escalar_a_humano', { reason_code: 'persona_solicitada' }]);
  const model: ModelProvider = {
    id: 'openai', model: ENGINE_MODEL.model,
    async respond() {
      assert.ok(c.id !== 'confirmada' && c.id !== 'sin-confirmar', 'una cancelación confirmada debe omitir el modelo');
      const step = plan.shift();
      const calls = step ? [{ callId: 'call_' + plan.length, name: step[0], arguments: JSON.stringify(step[1]) }] : [];
      const text = c.id === 'sin-nombre' ? '¿Me dices tu nombre?' :
        c.id === 'ocupado' ? '¿Te sirve a las 4:00 p. m.?' : 'Listo.';
      return { text: step ? null : text, toolCalls: calls,
        items: calls.map(t => ({ type: 'function_call', call_id: t.callId, name: t.name, arguments: t.arguments })),
        requestId: null, retries: 0, usage: { input: 100, output: 10, reasoning: 0, cached: 0 } };
    },
  };
  try {
    const result = await exercise(c, () => model);
    assert.deepEqual(result.issues, [], JSON.stringify(result));
    assert.equal(plan.length, 0);
  } finally {
    if (old === undefined) delete process.env.MAI_ENV; else process.env.MAI_ENV = old;
  }
});

test('shadow: a promise cannot replace a missing booking, and an unexpected handoff fails', () => {
  const cases = matrix(day);
  assert.equal(new Set(cases.map(c => c.key)).size, 16);
  const verdict = review(cases[0], [
    { name: 'draft', kind: 'send', ok: true, error_code: null, payload: { text: 'Reservada.' } },
    { name: 'escalar_a_humano', kind: 'tool_call', ok: true, error_code: null, payload: { simulated: true } },
  ], null);
  assert.deepEqual(verdict.issues, ['acciones inesperadas', 'cita incorrecta o ausente']);
});

for (const c of openingCases(day)) test('shadow openings: ' + c.key, async () => {
  const old = process.env.MAI_ENV;
  process.env.MAI_ENV = 'staging';
  let consulted = false;
  let next = addDays(day, 1);
  if (!isOpenDay(next)) next = addDays(next, 1);
  const answers = {
    'sin-fecha': '¿Para qué día te gustaría?',
    dos: 'Tomás y Andrés están libres a las 3. ¿Con cuál prefieres?',
    uno: 'A esa hora está Andrés. ¿Te sirve?',
    lleno: 'No quedan cupos. Puedo ofrecerte el ' + longLabel(next) + ' a las 9:00 a. m.',
    elegido: 'Tomás tiene el ' + longLabel(next) + ' a las 9:00 a. m. Andrés puede el ' + longLabel(day) + ' a las 3:00 p. m. ¿Cuál te sirve?',
    cualquiera: 'Sí, hay cupo a las 3:00 p. m.',
  };
  const model: ModelProvider = {
    id: 'openai', model: ENGINE_MODEL.model,
    async respond(req) {
      assert.match(req.instructions, /staff_options/);
      assert.match(req.instructions, /TERMINA el mismo mensaje con una sola pregunta/);
      assert.match(req.instructions, /verified_times/);
      const named = c.key === 'elegido';
      const calls = consulted || c.key === 'sin-fecha' ? [] : [{
        callId: 'call_openings', name: named ? 'ver_disponibilidad_barbero' : 'ver_disponibilidad',
        arguments: JSON.stringify({ servicio: service, fecha_desde: day, fecha_hasta: day, ...(named ? { barbero: staff } : {}) }),
      }];
      consulted = true;
      return { text: calls.length ? null : answers[c.key], toolCalls: calls,
        items: calls.map(t => ({ type: 'function_call', call_id: t.callId, name: t.name, arguments: t.arguments })),
        requestId: null, retries: 0, usage: { input: 100, output: 10, reasoning: 0, cached: 0 } };
    },
  };
  try {
    const result = await exercise(c, () => model);
    assert.deepEqual(result.issues, [], JSON.stringify(result));
  } finally {
    if (old === undefined) delete process.env.MAI_ENV;
    else process.env.MAI_ENV = old;
  }
});

function gradeChoice(key: 'dos' | 'elegido', text: string) {
  const c = openingCases(day).find(item => item.key === key)!;
  const named = key === 'elegido';
  const args = { servicio: service, fecha_desde: day, fecha_hasta: day, ...(named ? { barbero: staff } : {}) };
  return reviewOpenings(c, [
    { kind: 'tool_call', name: named ? 'ver_disponibilidad_barbero' : 'ver_disponibilidad',
      ok: true, error_code: null, payload: { arguments: JSON.stringify(args) } },
    { kind: 'send', name: 'draft', ok: true, error_code: null, payload: { text } },
  ]).issues;
}

test('opening review: names alone or an unrelated question do not resolve the preference', () => {
  for (const draft of ['Hay disponibilidad con Tomás o Andrés.', 'Pueden atenderte Tomás o Andrés. ¿Me das tu nombre?',
    'Puedes ir con cualquiera de los dos, Tomás o Andrés.']) {
    assert.ok(gradeChoice('dos', draft).includes('Falta preguntar preferencia'));
  }
  assert.deepEqual(gradeChoice('dos', 'Tomás y Andrés tienen cupo. ¿Prefieres a alguno o te sirve cualquiera?'), []);
});

test('opening review: require a concrete same-day alternative as well as the requested professional', () => {
  let next = addDays(day, 1);
  if (!isOpenDay(next)) next = addDays(next, 1);
  const first = 'Tomás tiene cupo el ' + longLabel(next) + ' a las 9:00 a. m. ';
  const issue = 'Falta la alternativa con el otro barbero a la hora solicitada';
  for (const vague of ['¿Quieres que revise otro barbero?', '¿O prefieres que revise con Andrés?',
    '¿Te sirve otro barbero a las 3:00 p. m.?', '¿Prefieres a Andrés a las 4:00 p. m.?']) {
    assert.ok(gradeChoice('elegido', first + vague).includes(issue));
  }
  const both = first + 'Andrés tiene el ' + longLabel(day) + ' a las 3:00 p. m. ';
  assert.ok(gradeChoice('elegido', both + '¿Cómo te llamas?').includes('Falta preguntar cuál opción prefiere'));
  assert.deepEqual(gradeChoice('elegido', both + '¿Qué opción te sirve?'), []);
});
