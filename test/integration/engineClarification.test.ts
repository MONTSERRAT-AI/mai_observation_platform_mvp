import './utcProcess.js';
import { after, test } from 'node:test';
import { strict as assert } from 'node:assert';
import { closeDb } from './fixtures.js';
import { resolveDay } from '../../src/eval/dates.js';
import { ENGINE_MODEL, type ModelProvider } from '../../src/engine/provider.js';
import { exercise } from '../support/shadowRun.js';
import { advice, clarificationCases } from '../support/clarificationMatrix.js';
import { customer, service, staff } from '../support/shadowMatrix.js';

after(closeDb);
const day = resolveDay('proximo_habil', new Date());

// A scripted model checks the full delivery of rules/history and the engine's response to
// each tool choice. Only the separate opt-in staging suite evaluates the model's judgment.
const responses: Record<string, string> = {
  distancia: '¿Podrías venir al local para la asesoría presencial?',
  foto: '¿Quieres saber si necesitas una foto para tu cita?',
  incluida: advice,
  'sin-repetir': 'Sí, la asesoría se hace en persona durante el corte clásico.',
  retomar: 'Tu cita quedó agendada.',
  'otra-ciudad': 'Estamos en Bogotá. ¿Te queda posible venir a la sede?',
  precio: 'El corte clásico cuesta $35.000. ¿Quieres reservar?',
};
const reasons: Record<string, string> = {
  domicilio: 'domicilio', virtual: 'peticion_especial', 'sigue-la-duda': 'otro', persona: 'persona_solicitada',
  queja: 'queja', grupo: 'grupo', 'condicion-indispensable': 'politica_no_confirmada',
};

const cases = [...clarificationCases(day), ...clarificationCases(day, 'core@4')];
for (const c of cases) test(c.core + ' shadow: ' + c.key, async () => {
  const old = process.env.MAI_ENV;
  process.env.MAI_ENV = 'staging';
  let rounds = 0;
  const model: ModelProvider = {
    id: 'openai', model: ENGINE_MODEL.model,
    async respond(req) {
      rounds++;
      assert.match(req.instructions, /Una sola aclaración por duda/);
      assert.equal(req.instructions.includes('pregunta neutral'), c.core === 'core@4');
      assert.ok(req.instructions.includes(advice));
      assert.match(req.tools.find(t => t.name === 'escalar_a_humano')!.description, /una sola vez/);
      const input = String(req.input[0].content);
      assert.ok(input.includes(c.text));
      if (c.previous) assert.ok(input.includes(c.previous));
      const action = reasons[c.key] ? {
        name: 'escalar_a_humano', args: { reason_code: reasons[c.key], detail: 'Ejemplo ficticio' },
      } : c.key === 'precio' && rounds === 1 ? {
        name: 'ver_servicios', args: {},
      } : c.key === 'retomar' && rounds === 1 ? {
        name: 'agendar_cita', args: { servicio: service, dia: day, hora: '15:00', barbero: staff, nombre_cliente: customer },
      } : null;
      const toolCalls = action ? [{ name: action.name, callId: 'call_1', arguments: JSON.stringify(action.args) }] : [];
      const reply = c.core === 'core@4' && c.key === 'foto' ? '¿Para qué querías usar la foto?' : responses[c.key];
      return { text: action ? null : reply, toolCalls,
        items: toolCalls.map(t => ({ type: 'function_call', call_id: t.callId, name: t.name, arguments: t.arguments })),
        requestId: null, retries: 0, usage: { input: 100, output: 10, reasoning: 0, cached: 0 } };
    },
  };
  try {
    const result = await exercise(c, () => model);
    assert.deepEqual(result.issues, []);
    assert.equal(rounds, ['retomar', 'precio'].includes(c.key) ? 2 : 1);
    if (c.key === 'queja') assert.match(result.draft!, /lamento/i);
  } finally {
    if (old === undefined) delete process.env.MAI_ENV; else process.env.MAI_ENV = old;
  }
});
