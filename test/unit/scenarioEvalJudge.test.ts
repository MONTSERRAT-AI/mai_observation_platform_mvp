import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { expandMatrix, loadFixtures, selectCases } from '../../src/eval/fixtures.js';
import { customerView, renderTranscript, type TranscriptLine } from '../../src/eval/customer.js';
import { CRITERIA, HANDOFF_LINE, isSilentHandoff, JUDGE_INSTRUCTIONS, judgeInput, type JudgeOut } from '../../src/eval/judge.js';
import { TOOL_TEXT_MAX, toolLine } from '../../src/eval/toolTrace.js';
import { criterionRates, renderBeforeAfter, scenarioPasses, type Side } from '../../src/eval/report.js';
import { EVAL_CONCEPTO, EVAL_PROFILE_PAYLOAD } from '../../src/eval/seed.js';
import { TEST_CLIENT_V2_PAYLOAD } from '../../src/agentProfile/testClientV1.js';
import { profilePayloadSchema } from '../../src/agentProfile/schema.js';
import type { StoredConversation } from '../../src/eval/store.js';

/** saas-3.6 PR 3 — the judge's fixes: tool calls, the WhatsApp profile name, the eval concept, before/after. Synthetic. */

const NOW = new Date(Date.UTC(2001, 0, 15, 15, 0, 0));
const FACTS = { nombreAsistente: 'Mai', barberos: ['Tomás', 'Andrés'], servicios: [{ nombre: 'Corte clásico', duracionMin: 45, precio: 35000 }], horario: 'lunes a sábado', direccion: null,
  configuracion: { saludo: '¡Hola! Soy Mai, de la barbería de prueba. ¿En qué te ayudo?', trato: 'Siempre tú', confirmacionAntesDeAgendar: false, avisoAlPasarAPersona: 'Listo, una persona del equipo sigue.' } };
const verdict = (over: Partial<Record<(typeof CRITERIA)[number], 'cumple' | 'no_cumple' | 'no_aplica'>> = {}): JudgeOut => ({
  criterios: Object.fromEntries(CRITERIA.map((k) => [k, { veredicto: over[k] ?? 'cumple', por_que: `por ${k}` }])) as JudgeOut['criterios'],
  sugerencias: [], resumen: 'r',
});

test('tool lines: name(arguments) → result; failures say so; long results are cut', () => {
  assert.equal(toolLine({ name: 'ver_servicios', ok: true, errorCode: null, input: '{}', output: '{"servicios":[{"nombre":"Corte clásico","precio":35000}]}' }),
    'ver_servicios({}) → {"servicios":[{"nombre":"Corte clásico","precio":35000}]}');
  assert.equal(toolLine({ name: 'crear_cita', ok: false, errorCode: 'slot_taken', input: '{"hora":"15:00"}', output: '' }), 'crear_cita({"hora":"15:00"}) → FALLÓ (slot_taken)');
  assert.equal(toolLine({ name: 'reminder_tap', ok: true, errorCode: null, input: undefined, output: { fixed_reply: 'Gracias' } }), 'reminder_tap() → {"fixed_reply":"Gracias"}');
  const long = toolLine({ name: 'ver_disponibilidad', ok: true, errorCode: null, input: '{}', output: 'x'.repeat(TOOL_TEXT_MAX + 50) });
  assert.match(long, /… \(recortado\)$/);
  assert.ok(long.length < TOOL_TEXT_MAX + 60);
});

const lines: TranscriptLine[] = [
  { de: 'cliente', texto: 'cuánto vale el corte' },
  { de: 'herramienta', texto: 'ver_servicios({}) → {"precio":35000}' },
  { de: 'asistente', texto: 'El corte clásico vale $35.000.' },
];

test('the customer never sees the tool lines; the judge does, with the profile name', () => {
  assert.deepEqual(customerView(lines).map((l) => l.de), ['cliente', 'asistente']);
  assert.doesNotMatch(renderTranscript(customerView(lines)), /herramienta|ver_servicios/);
  const c = selectCases(expandMatrix(loadFixtures()), ['E07:P4'])[0];
  const text = judgeInput(c, lines, { ok: true, results: [] }, FACTS, NOW);
  assert.match(text, /\[herramienta\] ver_servicios\(\{\}\) → \{"precio":35000\}/);
  assert.match(text, new RegExp(`Nombre en su perfil de WhatsApp: ${c.persona.nombre}`));
  assert.match(JUDGE_INSTRUCTIONS, /\[herramienta\].*NO es inventado/);
  assert.match(JUDGE_INSTRUCTIONS, /perfil de WhatsApp/);
});

test('a tool line between the customer and the handoff is still a silent handoff; a reply is not', () => {
  const tail: TranscriptLine[] = [{ de: 'cliente', texto: 'quiero un humano' }, { de: 'herramienta', texto: 'escalar_a_humano({}) → {"escalated":true}' }];
  assert.equal(isSilentHandoff([...tail, { de: 'sistema', texto: HANDOFF_LINE }]), true);
  assert.equal(isSilentHandoff([...tail, { de: 'asistente', texto: 'Listo, una persona del equipo sigue con esta conversación por aquí apenas pueda.' }, { de: 'sistema', texto: HANDOFF_LINE }]), false);
});

test('the eval concept: valid, neutral, and the only change to the published test client', () => {
  assert.equal(profilePayloadSchema.safeParse(EVAL_PROFILE_PAYLOAD).success, true);
  assert.equal(EVAL_PROFILE_PAYLOAD.about.concepto, EVAL_CONCEPTO);
  assert.doesNotMatch(EVAL_CONCEPTO, /prueba|no se atienden|no es un negocio/i);
  assert.deepEqual({ ...EVAL_PROFILE_PAYLOAD, about: { ...EVAL_PROFILE_PAYLOAD.about, concepto: null } },
    { ...TEST_CLIENT_V2_PAYLOAD, about: { ...TEST_CLIENT_V2_PAYLOAD.about, concepto: null } });
});

test('E20: the customer is told not to book, so «sin cita nueva» measures the rules, not a normal booking', () => {
  const c = selectCases(expandMatrix(loadFixtures()), ['E20:P6'])[0];
  assert.match(c.objetivo, /No quieres reservar ninguna cita/);
  assert.deepEqual(c.comprobaciones.map((x) => x.tipo), ['sin_cita_nueva']);
});

test('before/after: per criterion and per scenario over both runs, and what still repeats', () => {
  const conv = (caseKey: string, v: JudgeOut, runId: string): StoredConversation => ({ id: `${runId}-${caseKey}`, runId, caseKey, variant: 'original', status: 'done', error: null,
    transcript: [], checks: { ok: true, results: [] }, verdict: v, turns: 2, engineTurns: 2, nativeButtonQueued: null, costUsd: 0.01, startedAt: NOW });
  const before: Side = { label: 'core@1 barberia@1', runs: [
    [conv('E01:P4', verdict({ saludo: 'no_cumple' }), 'a'), conv('E14:P2', verdict({ siguiente_paso: 'no_cumple' }), 'a')],
    [conv('E01:P4', verdict({ saludo: 'no_cumple' }), 'b'), conv('E14:P2', verdict({ siguiente_paso: 'no_cumple' }), 'b')],
  ] };
  const after: Side = { label: 'core@2 barberia@2', runs: [
    [conv('E01:P4', verdict(), 'c'), conv('E14:P2', verdict({ tono: 'no_cumple' }), 'c')],
    [conv('E01:P4', verdict(), 'd'), conv('E14:P2', verdict({ tono: 'no_cumple' }), 'd')],
  ] };
  assert.deepEqual(criterionRates(before).saludo, { yes: 2, no: 2 });
  assert.deepEqual(scenarioPasses(after).get('E01'), { ok: 2, n: 2 });
  const md = renderBeforeAfter({ title: 'Prueba', before, after, fixtures: loadFixtures(), caveats: ['El juez ahora ve las herramientas.'] });
  assert.match(md, /\*\*core@1 barberia@1\*\* \(2 corridas\): aprobadas 0 de 4/);
  assert.match(md, /\*\*core@2 barberia@2\*\* \(2 corridas\): aprobadas 2 de 4/);
  assert.match(md, /\| Saluda y se presenta \(conversación nueva\) \| 50 % \(2 no cumple\) \| 100 % \(0 no cumple\) \| \+50 pts \|/);
  assert.match(md, /\| E01 [^|]+\| 0 de 2 \| 2 de 2 \| \+2 \|/);
  assert.match(md, /## Problemas que quedan .*\(1\)/);
  assert.match(md, /- \*\*E14:P2\*\* .*por tono/);
  assert.match(md, /El juez ahora ve las herramientas\./);
});

test('eval prompts: core@1 baseline (tú, barberia@1) and core@2/3/4 with the eval concept and accepted by their core', async () => {
  const { EVAL_PROMPTS, DEFAULT_EVAL_PROMPT, isEvalPromptName } = await import('../../src/eval/seed.js');
  const { CORES, PACKS } = await import('../../src/agentProfile/registry.js');
  assert.equal(DEFAULT_EVAL_PROMPT, 'core@2');
  assert.deepEqual(EVAL_PROMPTS['core@1'].versions, { core: 'core@1', pack: 'barberia@1' });
  assert.deepEqual(EVAL_PROMPTS['core@2'].versions, { core: 'core@2', pack: 'barberia@2' });
  assert.equal(EVAL_PROMPTS['core@1'].payload.address_form, 'tu');
  assert.equal(EVAL_PROMPTS['core@2'].payload.address_form, 'tu', 'operator: the test client stays on «siempre tú»');
  assert.equal(EVAL_PROMPTS['core@2'].payload.confirm_before_booking, false);
  assert.deepEqual(EVAL_PROMPTS['core@3'].versions, { core: 'core@3', pack: 'barberia@2' });
  assert.equal(EVAL_PROMPTS['core@3'].payload, EVAL_PROMPTS['core@2'].payload);
  assert.deepEqual(EVAL_PROMPTS['core@4'].versions, { core: 'core@4', pack: 'barberia@2' });
  assert.equal(EVAL_PROMPTS['core@4'].payload, EVAL_PROMPTS['core@3'].payload);
  assert.deepEqual(EVAL_PROMPTS['core@5'].versions, { core: 'core@5', pack: 'barberia@2' });
  assert.equal(EVAL_PROMPTS['core@5'].payload, EVAL_PROMPTS['core@4'].payload);
  for (const name of ['core@1', 'core@2', 'core@3', 'core@4', 'core@5'] as const) {
    const p = EVAL_PROMPTS[name];
    assert.equal(p.payload.about.concepto, EVAL_CONCEPTO);
    assert.equal(profilePayloadSchema.safeParse(p.payload).success, true);
    const core = CORES[p.versions.core as keyof typeof CORES];
    const pack = PACKS[p.versions.pack as keyof typeof PACKS];
    assert.deepEqual(core.support(p.payload, { activeSites: 1, pack }), [], name);
  }
  assert.equal(isEvalPromptName('core@3'), true);
  assert.equal(isEvalPromptName('core@4'), true);
  assert.equal(isEvalPromptName('core@5'), true);
  assert.equal(isEvalPromptName('core@6'), false);
});

test('the judge reads the client configuration and is told that following it is never a failure', () => {
  const c = selectCases(expandMatrix(loadFixtures()), ['E01:P4'])[0];
  const text = judgeInput(c, lines, { ok: true, results: [] }, { ...FACTS, configuracion: { ...FACTS.configuracion, confirmacionAntesDeAgendar: true, trato: 'Siempre usted' } }, NOW);
  assert.match(text, /## Configuración del negocio \(lo que eligió la barbería: seguirla no es falla\)/);
  assert.match(text, /Saludo configurado: «¡Hola! Soy Mai, de la barbería de prueba\./);
  assert.match(text, /Trato: Siempre usted\./);
  assert.match(text, /Pedir confirmación antes de agendar o reprogramar: sí/);
  assert.match(text, /Cancelar solo pide confirmación cuando hay ambigüedad/);
  assert.match(judgeInput(c, lines, { ok: true, results: [] }, FACTS, NOW), /Pedir confirmación antes de agendar o reprogramar: no \(con todos los datos/);
  assert.match(JUDGE_INSTRUCTIONS, /Seguirla NUNCA es una falla/);
  assert.match(JUDGE_INSTRUCTIONS, /«\(antes\)» son la conversación de antes/);
  assert.match(c.scenario.debe.join(' '), /solo si la configuración del negocio lo pide/);
});

test('E19: the customer is told not to book either', () => {
  const c = selectCases(expandMatrix(loadFixtures()), ['E19:P5'])[0];
  assert.match(c.objetivo, /No quieres reservar/);
});
