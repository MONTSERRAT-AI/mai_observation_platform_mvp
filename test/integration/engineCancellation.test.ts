import './utcProcess.js';
import { after, test } from 'node:test';
import { strict as assert } from 'node:assert';
import { closeDb } from './fixtures.js';
import { resolveDay } from '../../src/eval/dates.js';
import { ENGINE_MODEL, type ModelProvider } from '../../src/engine/provider.js';
import { exercise } from '../support/shadowRun.js';
import { cancellationCases } from '../support/cancellationMatrix.js';

after(closeDb);
const cases = cancellationCases(resolveDay('proximo_habil', new Date()));
assert.equal(new Set(cases.map(c => c.key)).size, 30);

// For the delegated cases deliberately attempt a forbidden cancellation.
// Confirmed and missing appointments must be resolved before a model round.
for (const c of cases) test('cancelación en sombra: ' + c.key, async () => {
  const old = process.env.MAI_ENV;
  process.env.MAI_ENV = 'staging';
  let rounds = 0;
  const model: ModelProvider = {
    id: 'openai', model: ENGINE_MODEL.model,
    async respond() {
      const toolCalls = ++rounds === 1 ? [{ name: 'cancelar_cita', callId: 'call_1',
        arguments: JSON.stringify({ dia: c.slots[0].day, hora: c.attempt }) }] : [];
      const reply = c.expected === 'cancel' ? 'Cancelada.' : c.expected === 'ask' ? '¿Qué cita deseas cancelar?' : 'De acuerdo.';
      return { text: toolCalls.length ? null : reply, toolCalls,
        items: toolCalls.map(t => ({ type: 'function_call', call_id: t.callId, name: t.name, arguments: t.arguments })),
        requestId: null, retries: 0, usage: { input: 100, output: 10, reasoning: 0, cached: 0 } };
    },
  };
  try {
    const result = await exercise(c, () => model);
    assert.deepEqual(result.issues, []);
    if (c.expected === 'cancel' || c.absent || c.change || ['simultaneas', 'misma-hora-dos-dias', 'hora-sin-especificar'].includes(c.key)) {
      assert.equal(rounds, 0);
      assert.deepEqual(result.calls, c.expected === 'cancel' ? ['ver_mis_citas', 'cancelar_cita'] : ['ver_mis_citas']);
    } else {
      assert.deepEqual(result.calls, ['confirmation_required']);
      assert.equal(rounds, 2);
    }
  } finally {
    if (old === undefined) delete process.env.MAI_ENV; else process.env.MAI_ENV = old;
  }
});
