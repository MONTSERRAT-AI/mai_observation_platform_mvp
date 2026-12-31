import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { CURRENT_PACK, packOf } from '../../src/agentProfile/registry.js';
import { TEST_CLIENT_V2_PAYLOAD } from '../../src/agentProfile/testClientV1.js';
import { validateProfile } from '../../src/agentProfile/validate.js';
import { firstNextOpening } from '../../src/tools/scheduling/availability.js';

test('barberia@3 accepts dates before preference only for the new version', () => {
  const current = packOf('barberia@2');
  const next = packOf('barberia@3');
  const validate = (packVersion: string, steps = next.defaultSteps) =>
    validateProfile({ ...TEST_CLIENT_V2_PAYLOAD, steps }, { packVersion, coreVersion: 'core@5', activeSites: 1 });
  assert.equal(CURRENT_PACK.barberia, 'barberia@1');
  assert.equal(validate(current.version, current.defaultSteps).ok, true);
  assert.equal(validate(next.version).ok, true);
  assert.equal(validate(current.version).ok, false);
  assert.equal(validate(next.version, current.defaultSteps).ok, false);
  assert.equal(validate(next.version, next.defaultSteps.filter(s => s.key !== 'nombre')).ok, false);
  assert.match(current.sections.eleccion_profesional, /ANTES de que busques horarios/);
  assert.match(next.sections.eleccion_profesional, /Nunca cambies de barbero/);
  assert.match(next.sections.eleccion_profesional, /Si falla la consulta/);
  assert.match(next.sections.eleccion_profesional, /Antes de agendar vuelve a verificar/);
});

test('empty search without a verified later opening has no suggested time', () => {
  assert.equal(firstNextOpening([]), null);
});

test('barberia@4 preserves profile compatibility and leaves v3 rules untouched', () => {
  const prev = packOf('barberia@3');
  const next = packOf('barberia@4');
  assert.equal(next.defaultSteps, prev.defaultSteps);
  assert.equal(next.availabilityFirst, true);
  assert.equal(next.concreteAlternatives, true);
  assert.equal(prev.concreteAlternatives, undefined);
  assert.doesNotMatch(prev.sections.eleccion_profesional, /verified_times/);
  assert.match(next.sections.eleccion_profesional, /Si ya acepta cualquiera/);
  assert.match(next.sections.eleccion_profesional, /exclusivamente a su barbero/);
  assert.match(next.sections.eleccion_profesional, /Nunca cambies de barbero, día u hora sin aceptación/);
});
