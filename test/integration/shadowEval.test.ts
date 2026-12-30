import './utcProcess.js';
import { after, test } from 'node:test';
import { strict as assert } from 'node:assert';
import { closeDb } from './fixtures.js';
import { resolveDay } from '../../src/eval/dates.js';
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
  if (c.own && c.id !== 'cambio' && c.id !== 'confirmada') plan.push(['cancelar_cita', { dia: day, hora: '3:00 pm' }]);
  if (c.id === 'cambio') plan.push(['reprogramar_cita', { dia_actual: day, hora_actual: '15:00', nuevo_dia: day, nueva_hora: '16:30' }]);
  if (c.id === 'persona') plan.push(['escalar_a_humano', { reason_code: 'persona_solicitada' }]);
  const model: ModelProvider = {
    id: 'openai', model: ENGINE_MODEL.model,
    async respond() {
      assert.notEqual(c.id, 'confirmada', 'una cancelación confirmada debe omitir el modelo');
      const step = plan.shift();
      const calls = step ? [{ callId: 'call_' + plan.length, name: step[0], arguments: JSON.stringify(step[1]) }] : [];
      const text = c.id === 'sin-nombre' ? '¿Me dices tu nombre?' : c.id === 'sin-confirmar' ? '¿Confirmas que la cancelo?' :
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
