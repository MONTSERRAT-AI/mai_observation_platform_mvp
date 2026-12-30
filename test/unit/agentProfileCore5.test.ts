import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { coreOf, CURRENT_CORE } from '../../src/agentProfile/registry.js';

test('core@5 changes cancellation instructions without replacing existing publications', () => {
  const old = coreOf('core@4');
  const next = coreOf('core@5');
  assert.equal(CURRENT_CORE, 'core@1');
  assert.equal(next.version, 'core@5');
  assert.match(old.template, /Cancelar: confirma la cita concreta/);
  assert.doesNotMatch(next.template, /Cancelar: confirma la cita concreta/);
  assert.match(next.template, /sin pedir otro sí/);
  assert.match(next.template, /pregunta neutral/);
  assert.equal(next.personality, old.personality);
  assert.equal(next.handoffNotice, old.handoffNotice);
  assert.deepEqual(next.tools.map(t => t.name), old.tools.map(t => t.name));
  for (const [i, tool] of next.tools.entries()) {
    if (['ver_mis_citas', 'cancelar_cita'].includes(tool.name)) {
      assert.match(tool.description, /sin pedir otro sí/);
      assert.doesNotMatch(old.tools[i].description, /sin pedir otro sí/);
    } else assert.equal(tool, old.tools[i]);
  }
});
