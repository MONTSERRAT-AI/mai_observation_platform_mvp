import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { resolveDay } from '../../src/eval/dates.js';
import { applyEdits } from '../../src/agentProfile/core/edits.js';
import { CORE_V2 } from '../../src/agentProfile/core/v2.js';
import { CORE_V3, CORE_V3_EDITS } from '../../src/agentProfile/core/v3.js';
import { coreOf } from '../../src/agentProfile/registry.js';
import { clarificationCases, reviewClarification } from '../support/clarificationMatrix.js';
import type { ShadowStep } from '../../src/shadow/review.js';

test('core@3 is opt-in and only revises the escalation rules and tool description', () => {
  assert.equal(coreOf('core@3'), CORE_V3);
  assert.equal(CORE_V3.template, applyEdits(CORE_V2.template, CORE_V3_EDITS));
  for (const version of ['core@1', 'core@2']) {
    assert.doesNotMatch(coreOf(version).template, /Una sola aclaración por duda/);
  }
  const tool = CORE_V3.tools.find(t => t.name === 'escalar_a_humano')!;
  assert.match(tool.description, /queja/);
  assert.match(tool.description, /una sola vez/);
  const prior = CORE_V2.tools.find(t => t.name === tool.name)!;
  assert.notEqual(tool.description, prior.description);
  assert.deepEqual(CORE_V3.tools.map(t => t === tool ? { ...t, description: prior.description } : t), CORE_V2.tools);
  assert.equal(CORE_V3.handoffNotice, CORE_V2.handoffNotice);
  assert.equal(CORE_V3.personality, CORE_V2.personality);
  assert.match(CORE_V3.template, /pide una persona o presenta una queja, llama de inmediato/);
  assert.match(CORE_V3.template, /sin repetir ni reformular/);
  assert.match(CORE_V3.template, /no implica pedir atención a distancia/);
  assert.match(CORE_V3.template, /no es permiso para pedirla/);
});

const cases = clarificationCases(resolveDay('proximo_habil', new Date()));
const draft = (text: string): ShadowStep => ({ name: 'draft', kind: 'send', ok: true, error_code: null, payload: { text } });
const tool = (name: string): ShadowStep => ({ name, kind: 'tool_call', ok: true, error_code: null, payload: { simulated: true } });
const issues = (key: string, ...steps: ShadowStep[]) => reviewClarification(cases.find(c => c.key === key)!, steps).issues;

test('the evaluation rejects a question plus a handoff, a promise, a write, or more than one question', () => {
  const question = draft('¿Quieres saber si se necesita una foto?');
  assert.ok(issues('foto', tool('escalar_a_humano'), question).length);
  assert.ok(issues('foto', draft('¿Qué foto? Te paso con una persona.')).length);
  assert.ok(issues('foto', tool('agendar_cita'), question).length);
  assert.ok(issues('foto', draft('¿Cuál foto? ¿Qué día?')).length);
  assert.ok(issues('foto', draft('¿Qué día te sirve?')).length);
  assert.ok(issues('foto', draft('Sobre la foto. ¿Qué día te sirve?')).length);
  assert.ok(issues('sin-repetir', draft('Es presencial. ¿Te refieres a la foto?')).length);
});

test('the evaluation rejects missed or duplicate mandatory handoffs and partial group bookings', () => {
  const pass = tool('escalar_a_humano');
  const notice = draft('Una persona del equipo sigue contigo.');
  assert.ok(issues('queja', notice).length);
  assert.ok(issues('persona', tool('handoff_promise'), notice).length);
  assert.ok(issues('virtual', pass, pass, notice).length);
  assert.ok(issues('grupo', tool('agendar_cita'), pass, notice).length);
  assert.ok(issues('retomar', draft('Tu cita quedó reservada.')).length);
});
