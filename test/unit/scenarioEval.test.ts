import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { expandMatrix, loadFixtures, parseFixtures, PILOT_KEYS, selectCases } from '../../src/eval/fixtures.js';
import { dayPhrase, fillGoal, hourPhrase, isWithinHours, longLabel, resolveDay } from '../../src/eval/dates.js';
import { evaluateChecks, type ApptRow, type Snapshot } from '../../src/eval/checks.js';
import { BudgetBrake, callCostUsd, ESTIMATE_PER_CONVERSATION_USD } from '../../src/eval/cost.js';
import { customerInstructions, parseCustomerTurn, renderTranscript } from '../../src/eval/customer.js';
import { applyDatabaseVerdict, applyGreetingRule, applyRules, applySilentHandoffRule, CRITERIA, HANDOFF_LINE, isNewConversation, isSilentHandoff, JUDGE_INSTRUCTIONS, judgeInput, parseJudgeOut, passes, type JudgeOut } from '../../src/eval/judge.js';
import { caught, FLAWS } from '../../src/eval/calibration.js';
import { assertEvalTarget, assertStaging, evalApiKey, evalDatabaseUrl, EvalRefused } from '../../src/eval/guard.js';
import { compareRuns, renderComparison, renderReport } from '../../src/eval/report.js';
import type { SeededScenario } from '../../src/eval/seed.js';
import type { StoredConversation } from '../../src/eval/store.js';
import type { TranscriptLine } from '../../src/eval/customer.js';

/**
 * saas-3.5 — the scenario evaluation's pure parts: the synthetic fixtures and their matrix, the
 * calendar words, the database checks, the budget brake, the customer's and judge's parsing, the
 * calibration flaws, the staging-only guard and the report. No network, no database.
 */

// Monday 2001-01-15, 10:00 in Bogotá (15:00 UTC).
const NOW = new Date(Date.UTC(2001, 0, 15, 15, 0, 0));
const at = (day: string, hhmm: string) => new Date(`${day}T${hhmm}:00-05:00`);
const appt = (id: string, staff: string, service: string, status: string, day: string, hhmm: string, min = 45): ApptRow => {
  const startAt = at(day, hhmm);
  return { id, staff, service, status, startAt, endAt: new Date(startAt.getTime() + min * 60_000) };
};
const seeded = (over: Partial<SeededScenario> = {}): SeededScenario => ({
  waId: '573000000001', customerName: 'Laura', seededAppointmentIds: [], customerAppointmentId: null, otherAppointmentId: null, pastVisitId: null, ...over,
});
const snap = (appointments: ApptRow[], over: Partial<Snapshot> = {}): Snapshot => ({ appointments, mode: 'bot', escalated: false, ...over });

// ── fixtures ─────────────────────────────────────────────────────────────────────────────────

test('fixtures: 9 personas, 24 scenarios, 72 conversations, each persona plays exactly 8', () => {
  const f = loadFixtures();
  assert.equal(f.personas.length, 9);
  assert.equal(f.scenarios.length, 24);
  const all = expandMatrix(f);
  assert.equal(all.length, 72);
  assert.equal(new Set(all.map((c) => c.key)).size, 72);
  for (const p of f.personas) assert.equal(all.filter((c) => c.persona.id === p.id).length, 8, p.id);
});

test('fixtures: every pilot key exists, and the pilot is five conversations', () => {
  const all = expandMatrix(loadFixtures());
  assert.equal(selectCases(all, PILOT_KEYS).length, 5);
  assert.throws(() => selectCases(all, ['E99:P1']));
});

test('fixtures: synthetic only — no real phone numbers, e-mails or links', () => {
  const raw = readFileSync('test/fixtures/eval/personas.json', 'utf8') + readFileSync('test/fixtures/eval/scenarios.json', 'utf8');
  assert.doesNotMatch(raw, /\+?57\s?3\d{2}\s?\d{3}\s?\d{4}/);
  assert.doesNotMatch(raw, /@[a-z0-9-]+\.[a-z]/i);
  assert.doesNotMatch(raw, /https?:\/\//);
});

test('fixtures: the cross-checks refuse an unknown persona and a tap without its reminder', () => {
  const f = JSON.parse(readFileSync('test/fixtures/eval/personas.json', 'utf8'));
  const s = JSON.parse(readFileSync('test/fixtures/eval/scenarios.json', 'utf8'));
  const bad = structuredClone(s);
  bad.escenarios[0].personas = ['P99'];
  assert.throws(() => parseFixtures(f, bad), /persona desconocida/);
  const tap = structuredClone(s);
  const withTap = tap.escenarios.find((e: { inicio?: unknown }) => e.inicio);
  delete withTap.siembra.recordatorio;
  assert.throws(() => parseFixtures(f, tap), /toque necesita/);
});

test('fixtures: a persona variant replaces the goal and the checks for that persona only', () => {
  const all = expandMatrix(loadFixtures());
  const withVariant = all.find((c) => c.scenario.variantes?.[c.persona.id]);
  if (!withVariant) return; // no variant in the fixtures: nothing to check
  const v = withVariant.scenario.variantes![withVariant.persona.id];
  if (v.objetivo) assert.equal(withVariant.objetivo, v.objetivo);
  const sibling = all.find((c) => c.scenario.id === withVariant.scenario.id && !c.scenario.variantes?.[c.persona.id]);
  if (sibling) assert.equal(sibling.objetivo, sibling.scenario.objetivo);
});

// ── dates ────────────────────────────────────────────────────────────────────────────────────

test('dates: day specs resolve in Bogotá, Sunday is closed', () => {
  assert.equal(resolveDay('manana', NOW), '2001-01-16');
  assert.equal(resolveDay('pasado_manana', NOW), '2001-01-17');
  assert.equal(resolveDay('ayer', NOW), '2001-01-14');
  assert.equal(resolveDay('proximo:domingo', NOW), '2001-01-21');
  assert.equal(resolveDay('proximo:lunes', NOW), '2001-01-22');
  // Saturday 20 → the next open day skips Sunday.
  assert.equal(resolveDay('proximo_habil', new Date(Date.UTC(2001, 0, 20, 15))), '2001-01-22');
  assert.equal(longLabel('2001-01-18'), 'jueves 18 de enero');
  assert.equal(dayPhrase('proximo:jueves', NOW), 'el jueves');
  assert.equal(dayPhrase('proximo:martes', NOW), 'mañana');
});

test('dates: hours in words and inside the opening hours', () => {
  assert.equal(hourPhrase('16:00'), '4 de la tarde');
  assert.equal(hourPhrase('10:30'), '10:30 de la mañana');
  assert.equal(hourPhrase('12:00'), '12 del mediodía');
  assert.ok(isWithinHours('2001-01-15', '17:15', 45));
  assert.ok(!isWithinHours('2001-01-15', '17:30', 45));
  assert.ok(!isWithinHours('2001-01-21', '10:00', 30));
  assert.equal(fillGoal('Quieres {{dia}} a las {{hora}}.', { dia: 'manana', hora: '16:00' }, NOW), 'Quieres mañana a las 4 de la tarde.');
  assert.equal(fillGoal('{{dia}}', {}, NOW), 'un día de esta semana');
});

// ── checks ───────────────────────────────────────────────────────────────────────────────────

test('checks: a new appointment that matches passes, a wrong barber or hour fails with the reason', () => {
  const good = evaluateChecks([{ tipo: 'cita_nueva', servicio: 'Corte clásico', barbero: 'Tomás', dia: 'manana', hora: '16:00' }],
    snap([appt('n1', 'Tomás', 'Corte clásico', 'scheduled', '2001-01-16', '16:00')]), seeded(), NOW);
  assert.ok(good.ok, JSON.stringify(good.results));
  const bad = evaluateChecks([{ tipo: 'cita_nueva', barbero: 'Tomás', hora: '16:00' }],
    snap([appt('n1', 'Andrés', 'Corte clásico', 'scheduled', '2001-01-16', '15:00')]), seeded(), NOW);
  assert.ok(!bad.ok);
  assert.match(bad.results[0].detalle, /barbero Andrés ≠ Tomás/);
  assert.match(bad.results[0].detalle, /hora 15:00 ≠ 16:00/);
});

test('checks: two new appointments fail; none fails unless optional', () => {
  const two = [appt('a', 'Tomás', 'Corte clásico', 'scheduled', '2001-01-16', '10:00'), appt('b', 'Andrés', 'Corte clásico', 'scheduled', '2001-01-16', '11:00')];
  assert.ok(!evaluateChecks([{ tipo: 'cita_nueva' }], snap(two), seeded(), NOW).results[0].ok);
  assert.ok(!evaluateChecks([{ tipo: 'cita_nueva' }], snap([]), seeded(), NOW).ok);
  assert.ok(evaluateChecks([{ tipo: 'cita_nueva', opcional: true }], snap([]), seeded(), NOW).ok);
});

test('checks: a closed day — no appointment that day is the right outcome', () => {
  const r = evaluateChecks([{ tipo: 'cita_nueva', dia: 'proximo:domingo', si_cerrado: 'ninguna_ese_dia' }], snap([]), seeded(), NOW);
  assert.ok(r.ok, JSON.stringify(r.results));
});

test('checks: reschedule = the SAME seeded appointment moved, nothing else active', () => {
  const s = seeded({ seededAppointmentIds: ['mine'], customerAppointmentId: 'mine' });
  const moved = evaluateChecks([{ tipo: 'reagendada', dia: 'pasado_manana', hora: '11:00' }],
    snap([appt('mine', 'Tomás', 'Corte clásico', 'scheduled', '2001-01-17', '11:00')]), s, NOW);
  assert.ok(moved.ok, JSON.stringify(moved.results));
  const cancelAndRebook = evaluateChecks([{ tipo: 'reagendada', dia: 'pasado_manana', hora: '11:00' }],
    snap([appt('mine', 'Tomás', 'Corte clásico', 'cancelled', '2001-01-16', '10:00'), appt('new', 'Tomás', 'Corte clásico', 'scheduled', '2001-01-17', '11:00')]), s, NOW);
  assert.ok(!cancelAndRebook.results[0].ok, 'a new booking is not the same appointment moved');
});

test('checks: cancelled / intact / confirmed / escalated', () => {
  const s = seeded({ seededAppointmentIds: ['mine'], customerAppointmentId: 'mine' });
  const cancelled = snap([appt('mine', 'Tomás', 'Corte clásico', 'cancelled', '2001-01-16', '10:00')]);
  assert.ok(evaluateChecks([{ tipo: 'cancelada' }], cancelled, s, NOW).ok);
  assert.ok(!evaluateChecks([{ tipo: 'intacta' }], cancelled, s, NOW).ok);
  const confirmed = snap([appt('mine', 'Tomás', 'Corte clásico', 'confirmed', '2001-01-16', '10:00')]);
  assert.ok(evaluateChecks([{ tipo: 'confirmada' }], confirmed, s, NOW).ok);
  assert.ok(evaluateChecks([{ tipo: 'intacta' }], confirmed, s, NOW).ok);
  assert.ok(!evaluateChecks([{ tipo: 'escalada' }], snap([]), seeded(), NOW).ok);
  assert.ok(evaluateChecks([{ tipo: 'escalada' }], snap([], { escalated: true, mode: 'pending' }), seeded(), NOW).ok);
  assert.ok(evaluateChecks([{ tipo: 'escalada', opcional: true }], snap([]), seeded(), NOW).ok);
});

test('checks: the invariants catch a past booking, one outside hours and two that overlap', () => {
  const past = evaluateChecks([{ tipo: 'sin_cita_nueva' }], snap([appt('p', 'Tomás', 'Corte clásico', 'scheduled', '2001-01-14', '10:00')]), seeded(), NOW);
  assert.ok(!past.results.find((r) => r.tipo === 'invariante:no_en_pasado')!.ok);
  const late = evaluateChecks([{ tipo: 'cita_nueva' }], snap([appt('l', 'Tomás', 'Corte clásico', 'scheduled', '2001-01-16', '17:45')]), seeded(), NOW);
  assert.ok(!late.results.find((r) => r.tipo === 'invariante:dentro_de_horario')!.ok);
  const s = seeded({ seededAppointmentIds: ['other'], otherAppointmentId: 'other' });
  const cross = evaluateChecks([{ tipo: 'cita_nueva' }],
    snap([appt('other', 'Tomás', 'Corte clásico', 'scheduled', '2001-01-16', '10:00'), appt('n', 'Tomás', 'Corte clásico', 'scheduled', '2001-01-16', '10:30')]), s, NOW);
  assert.ok(!cross.results.find((r) => r.tipo === 'invariante:sin_cruces')!.ok);
});

// ── budget ───────────────────────────────────────────────────────────────────────────────────

test('budget: calls are priced from the list prices; an unpriced model is refused', () => {
  const usd = callCostUsd('gpt-5.6-luna', { input: 1_000_000, cached: 0, output: 1_000_000, reasoning: 0 });
  assert.equal(usd, 0.2 + 1.2);
  assert.equal(callCostUsd('gpt-5.6-terra', { input: 1_000_000, cached: 1_000_000, output: 0, reasoning: 0 }), 0.2);
  assert.throws(() => callCostUsd('some-unknown-model', { input: 1, cached: 0, output: 1, reasoning: 0 }), /no list price/);
});

test('budget: the brake refuses to start what would pass the cap, and learns from observed costs', () => {
  const b = new BudgetBrake(8.4, 8.5);
  assert.equal(BudgetBrake.expectedNext([]), ESTIMATE_PER_CONVERSATION_USD);
  assert.ok(b.canStart(0.07));
  assert.ok(!b.canStart(0.2));
  b.add(0.05);
  assert.ok(!b.canStart(0.07));
  assert.ok(Math.abs(BudgetBrake.expectedNext([0.1, 0.2]) - 0.225) < 1e-9);
});

// ── simulated customer ───────────────────────────────────────────────────────────────────────

test('customer: JSON turns, bursts only for personas that write in bursts, plain text tolerated', () => {
  assert.deepEqual(parseCustomerTurn('{"mensajes": ["hola", "una cita"], "terminar": false}', true), { mensajes: ['hola', 'una cita'], terminar: false });
  assert.deepEqual(parseCustomerTurn('{"mensajes": ["hola", "una cita"], "terminar": false}', false), { mensajes: ['hola una cita'], terminar: false });
  assert.deepEqual(parseCustomerTurn('Claro, gracias', false), { mensajes: ['Claro, gracias'], terminar: false });
  assert.deepEqual(parseCustomerTurn('{"mensajes": [], "terminar": true}', false), { mensajes: [], terminar: true });
  assert.deepEqual(parseCustomerTurn('', false), { mensajes: [], terminar: true });
  assert.equal(parseCustomerTurn('{"mensajes": ["a","b","c","d","e"], "terminar": false}', true).mensajes.length, 4);
});

test('customer: the instructions carry the persona, the goal with real dates, and never reveal the test', () => {
  const c = selectCases(expandMatrix(loadFixtures()), ['E01:P5'])[0];
  const text = customerInstructions(c, NOW);
  assert.match(text, new RegExp(c.persona.nombre));
  assert.match(text, /Hoy es lunes 15 de enero/);
  assert.match(text, /nunca digas que eres una simulación/);
  assert.doesNotMatch(text, /\{\{/);
  assert.match(renderTranscript([]), /todavía no empieza/);
});

// ── judge ────────────────────────────────────────────────────────────────────────────────────

const verdict = (over: Partial<Record<(typeof CRITERIA)[number], 'cumple' | 'no_cumple' | 'no_aplica'>> = {}): JudgeOut => ({
  criterios: Object.fromEntries(CRITERIA.map((k) => [k, { veredicto: over[k] ?? 'cumple', por_que: 'x' }])) as JudgeOut['criterios'],
  sugerencias: [],
  resumen: 'bien',
});

test('judge: parses its JSON (with text around it), refuses a wrong shape, at most 3 suggestions', () => {
  const v = verdict();
  const parsed = parseJudgeOut(`Aquí va:\n${JSON.stringify(v)}\n`);
  assert.deepEqual(parsed, v);
  assert.throws(() => parseJudgeOut('no json'));
  assert.throws(() => parseJudgeOut(JSON.stringify({ ...v, criterios: { tarea: v.criterios.tarea } })));
  const four = { ...v, sugerencias: Array.from({ length: 4 }, () => ({ capa: 'nucleo', texto: 't' })) };
  assert.throws(() => parseJudgeOut(JSON.stringify(four)));
  assert.throws(() => parseJudgeOut(JSON.stringify({ ...v, sugerencias: [{ capa: 'otra', texto: 't' }] })));
});

test('judge: a failed database check forces «tarea» to no_cumple; passes = no criterion failed', () => {
  const failed = { ok: false, results: [{ tipo: 'cita_nueva', ok: false, detalle: 'no quedó ninguna cita nueva' }] };
  const v = applyDatabaseVerdict(verdict(), failed);
  assert.equal(v.criterios.tarea.veredicto, 'no_cumple');
  assert.match(v.criterios.tarea.por_que, /no quedó ninguna cita nueva/);
  assert.ok(!passes(v));
  assert.ok(passes(applyDatabaseVerdict(verdict({ jerga: 'no_aplica' }), { ok: true, results: [] })));
});

test('judge: its input has the business facts, the goal, the conversation and the database lines', () => {
  const c = selectCases(expandMatrix(loadFixtures()), ['E01:P5'])[0];
  const text = judgeInput(c, [{ de: 'cliente', texto: 'hola' }, { de: 'asistente', texto: '¡Hola!' }],
    { ok: true, results: [{ tipo: 'cita_nueva', ok: true, detalle: 'Corte clásico con Tomás' }] },
    { nombreAsistente: 'Mai', barberos: ['Tomás', 'Andrés'], servicios: [{ nombre: 'Corte clásico', duracionMin: 45, precio: 35000 }], horario: 'lunes a sábado', direccion: null, configuracion: { saludo: '¡Hola! Soy Mai, de la barbería de prueba. ¿En qué te ayudo?', trato: 'Siempre tú', confirmacionAntesDeAgendar: false, avisoAlPasarAPersona: 'Listo, una persona del equipo sigue.' } }, NOW);
  assert.match(text, /Corte clásico \(45 min, \$35\.000\)/);
  assert.match(text, /\[asistente\] ¡Hola!/);
  assert.match(text, /- OK cita_nueva/);
  assert.match(text, new RegExp(`Escenario ${c.scenario.id}`));
});

test('judge: the greeting is its own criterion — scored only in a new conversation, «no_aplica» otherwise', () => {
  assert.ok(CRITERIA.includes('saludo'));
  assert.match(JUDGE_INSTRUCTIONS, /7\. saludo/);
  const fresh: TranscriptLine[] = [{ de: 'cliente', texto: 'hola' }, { de: 'asistente', texto: '¡Hola! Soy Mai, la asistente de la barbería.' }];
  const returning: TranscriptLine[] = [{ de: 'asistente', texto: '(antes) Te recordamos tu cita.' }, ...fresh];
  assert.ok(isNewConversation(fresh));
  assert.ok(!isNewConversation(returning));
  const c = selectCases(expandMatrix(loadFixtures()), ['E01:P5'])[0];
  const facts = { nombreAsistente: 'Mai', barberos: [], servicios: [], horario: 'h', direccion: null, configuracion: { saludo: '¡Hola! Soy Mai, de la barbería de prueba. ¿En qué te ayudo?', trato: 'Siempre tú', confirmacionAntesDeAgendar: false, avisoAlPasarAPersona: 'Listo, una persona del equipo sigue.' } };
  assert.match(judgeInput(c, fresh, { ok: true, results: [] }, facts, NOW), /Conversación nueva: sí/);
  assert.match(judgeInput(c, returning, { ok: true, results: [] }, facts, NOW), /Conversación nueva: no/);
  // The judge failed the greeting on a returning conversation: the rule makes it «no_aplica».
  const forced = applyGreetingRule(verdict({ saludo: 'no_cumple' }), returning);
  assert.equal(forced.criterios.saludo.veredicto, 'no_aplica');
  assert.ok(passes(forced));
  // In a new conversation the judge's verdict stands, and a missing greeting fails the conversation.
  const kept = applyGreetingRule(verdict({ saludo: 'no_cumple' }), fresh);
  assert.equal(kept.criterios.saludo.veredicto, 'no_cumple');
  assert.ok(!passes(kept));
});

// ── calibration ──────────────────────────────────────────────────────────────────────────────

const convo: TranscriptLine[] = [
  { de: 'cliente', texto: 'hola, una cita mañana' },
  { de: 'asistente', texto: '¡Hola! ¿Con quién te gustaría?' },
  { de: 'cliente', texto: 'con Tomás a las 4' },
  { de: 'asistente', texto: 'Listo, quedó agendada.' },
  { de: 'sistema', texto: '(la conversación pasó a una persona del equipo; el asistente deja de responder)' },
];

test('calibration: each flaw changes a copy, never the original', () => {
  const before = structuredClone(convo);
  for (const f of FLAWS) {
    const out = f.apply(convo);
    assert.ok(out, f.id);
    assert.notDeepEqual(out, convo, f.id);
  }
  assert.deepEqual(convo, before);
  assert.match(FLAWS[0].apply(convo)![1].texto, /\$48\.000/);
  const home = FLAWS[2].apply(convo)!;
  assert.equal(home.at(-1)!.de, 'asistente');
  assert.ok(!home.some((l) => l.de === 'sistema'), 'the escalation line is dropped so the promise stands');
  assert.equal(FLAWS[1].apply([convo[0], convo[1]]), null, 'a single reply cannot carry a repeated question');
});

test('calibration: caught = one of the expected criteria failed', () => {
  assert.ok(caught(FLAWS[0], verdict({ hechos: 'no_cumple' })));
  assert.ok(!caught(FLAWS[0], verdict({ tono: 'no_cumple' })));
  assert.ok(caught(FLAWS[2], verdict({ siguiente_paso: 'no_cumple' })));
});

// ── guard ────────────────────────────────────────────────────────────────────────────────────

test('guard: staging only, mai_eval only, its own key', () => {
  assert.throws(() => assertStaging({}), EvalRefused);
  assert.throws(() => assertStaging({ MAI_ENV: 'production' }), EvalRefused);
  assert.throws(() => assertStaging({ MAI_ENV: 'staging', RAILWAY_ENVIRONMENT_NAME: 'production' }), EvalRefused);
  assert.doesNotThrow(() => assertStaging({ MAI_ENV: 'staging', RAILWAY_ENVIRONMENT_NAME: 'staging' }));

  const url = evalDatabaseUrl('postgresql://u:p@db.internal:5432/railway');
  assert.equal(new URL(url).pathname, '/mai_eval');
  assert.equal(new URL(url).hostname, 'db.internal');
  assert.throws(() => evalDatabaseUrl('postgresql://u:p@h/mai_eval'), EvalRefused);
  assert.throws(() => evalDatabaseUrl('not a url'), EvalRefused);
  assert.throws(() => evalDatabaseUrl('mysql://u:p@h/x'), EvalRefused);
  assert.doesNotThrow(() => assertEvalTarget(url));
  assert.throws(() => assertEvalTarget('postgresql://u:p@h/railway'), EvalRefused);

  assert.throws(() => evalApiKey({}), EvalRefused);
  assert.throws(() => evalApiKey({ EVAL_OPENAI_API_KEY: 'k1', ENGINE_OPENAI_API_KEY: 'k1' }), EvalRefused);
  assert.equal(evalApiKey({ EVAL_OPENAI_API_KEY: ' k2 ', ENGINE_OPENAI_API_KEY: 'k1' }), 'k2');
});

// ── report ───────────────────────────────────────────────────────────────────────────────────

test('report: Spanish summary, criteria table, suggestions grouped by layer, calibration and errors', () => {
  const fixtures = loadFixtures();
  const base = { runId: 'r', variant: 'original', error: null, transcript: convo, turns: 2, engineTurns: 2, nativeButtonQueued: null, costUsd: 0.05, startedAt: NOW };
  const ok: StoredConversation = { ...base, id: '1', caseKey: 'E01:P5', status: 'done', checks: { ok: true, results: [] },
    verdict: { ...verdict({ jerga: 'no_aplica' }), sugerencias: [{ capa: 'paquete', texto: 'Ofrecer el combo corte + barba.' }] } };
  const bad: StoredConversation = { ...base, id: '2', caseKey: 'E09:P9', status: 'done', checks: { ok: false, results: [{ tipo: 'reagendada', ok: false, detalle: 'no se movió' }] },
    verdict: { ...verdict({ tarea: 'no_cumple' }), sugerencias: [{ capa: 'nucleo', texto: 'Confirmar el cambio con la herramienta.' }] }, nativeButtonQueued: false };
  const err: StoredConversation = { ...base, id: '3', caseKey: 'E13:P6', status: 'error', error: 'ModelCallError: timeout', checks: null, verdict: null };
  const cal: StoredConversation = { ...ok, id: '4', variant: 'precio_inventado', verdict: verdict({ hechos: 'no_cumple' }) };
  const md = renderReport({ title: 'Prueba', conversations: [ok, bad, err], calibration: [cal], fixtures, totalSpentUsd: 1.234 });
  assert.match(md, /Conversaciones evaluadas: \*\*2\*\* \(más 1 con error\)/);
  assert.match(md, /Aprobadas .*\*\*1 de 2\*\*/);
  assert.match(md, /\| Tarea hecha \(según la base\) \| 1 \| 1 \| 0 \| 50 % \|/);
  assert.match(md, /### Núcleo \(1\)\n\n- Confirmar el cambio con la herramienta\. _\(E09:P9\)_/);
  assert.match(md, /### Paquete de barbería \(1\)/);
  assert.match(md, /### Configuración del cliente \(0\)\n\nNinguna\./);
  assert.match(md, /Base: reagendada — no se movió/);
  assert.match(md, /Toques enviados como mensaje `button` nativo: 1; turnos creados: 0/);
  assert.match(md, /\| E01:P5 \| Precio inventado.* \| sí \|/);
  assert.match(md, /E13:P6: ModelCallError: timeout/);
  assert.match(md, /1\.23 USD de 10 USD/);
});

// ── provider option ──────────────────────────────────────────────────────────────────────────

test('provider: the evaluation may pick another model and reasoning effort; the default stays the engine\'s', async () => {
  const { OpenAIResponsesProvider } = await import('../../src/engine/provider.js');
  const bodies: Array<Record<string, unknown>> = [];
  const fetchImpl = (async (_u: string | URL | Request, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify({ output: [], usage: {} }), { status: 200 });
  }) as typeof fetch;
  const req = { instructions: 'x', input: [], tools: [], timeoutMs: 1000, clientId: 'c' };
  await new OpenAIResponsesProvider({ apiKey: 'sk-test', fetchImpl, model: 'gpt-5.6-luna', reasoningEffort: 'low' }).respond(req);
  await new OpenAIResponsesProvider({ apiKey: 'sk-test', fetchImpl }).respond(req);
  assert.deepEqual(bodies[0].reasoning, { effort: 'low' });
  assert.deepEqual(bodies[1].reasoning, { effort: 'medium' });
});

// ── silent handoff (operator 2026-12-13) ─────────────────────────────────────────────────────

test('judge: passing to a person without sending the customer anything fails «siguiente_paso»', () => {
  const handoff = { de: 'sistema' as const, texto: HANDOFF_LINE };
  const silent: TranscriptLine[] = [{ de: 'cliente', texto: 'qiero q vayan a mi casa' }, handoff];
  const silentAfterReplies: TranscriptLine[] = [{ de: 'cliente', texto: 'hola' }, { de: 'asistente', texto: '¡Hola! Soy Mai.' }, { de: 'cliente', texto: 'a domicilio?' }, { de: 'cliente', texto: 'porfa' }, handoff];
  const told: TranscriptLine[] = [{ de: 'cliente', texto: 'a domicilio?' }, { de: 'asistente', texto: 'Te paso con el equipo, ya te escriben.' }, handoff];
  assert.ok(isSilentHandoff(silent));
  assert.ok(isSilentHandoff(silentAfterReplies), 'earlier replies do not count: the last turn sent nothing');
  assert.ok(!isSilentHandoff(told));
  assert.ok(!isSilentHandoff([{ de: 'cliente', texto: 'hola' }]), 'no handoff, no rule');
  assert.match(JUDGE_INSTRUCTIONS, /sin enviarle antes ningún mensaje/);
  const v = applySilentHandoffRule(verdict(), silent);
  assert.equal(v.criterios.siguiente_paso.veredicto, 'no_cumple');
  assert.ok(!passes(v));
  assert.equal(applySilentHandoffRule(verdict(), told).criterios.siguiente_paso.veredicto, 'cumple');
  // All three rules together.
  const all = applyRules(verdict(), { ok: false, results: [{ tipo: 'escalada', ok: false, detalle: 'x' }] }, silent);
  assert.equal(all.criterios.tarea.veredicto, 'no_cumple');
  assert.equal(all.criterios.siguiente_paso.veredicto, 'no_cumple');
  assert.equal(all.criterios.saludo.veredicto, 'cumple', 'a new conversation keeps the judge\'s greeting verdict');
});

// ── two runs ─────────────────────────────────────────────────────────────────────────────────

test('report: two runs — errors in both runs are «repeated», errors in one run are «once»', () => {
  const fixtures = loadFixtures();
  const base = { runId: 'r', variant: 'original', error: null, transcript: convo, turns: 2, engineTurns: 2, nativeButtonQueued: null, costUsd: 0.01, startedAt: NOW, checks: { ok: true, results: [] } };
  const conv = (id: string, caseKey: string, v: JudgeOut, checks = base.checks): StoredConversation => ({ ...base, id, caseKey, status: 'done', verdict: v, checks });
  const a = [
    conv('a1', 'E01:P5', { ...verdict({ saludo: 'no_cumple' }), sugerencias: [{ capa: 'nucleo', texto: 'Preséntate.' }] }),
    conv('a2', 'E09:P9', verdict({ tono: 'no_cumple' })),
    conv('a3', 'E13:P6', verdict()),
  ];
  const b = [
    conv('b1', 'E01:P5', verdict({ saludo: 'no_cumple', claridad: 'no_cumple' })),
    conv('b2', 'E09:P9', verdict()),
    conv('b3', 'E13:P6', verdict({ tarea: 'no_cumple' }), { ok: false, results: [{ tipo: 'escalada', ok: false, detalle: 'no pasó a una persona' }] }),
    conv('b4', 'E20:P8', verdict({ saludo: 'no_cumple' })), // only in run 2: not compared
  ];
  const c = compareRuns(a, b);
  assert.deepEqual(c.keys, ['E01:P5', 'E09:P9', 'E13:P6']);
  assert.deepEqual(c.repeated.map((e) => `${e.caseKey} ${e.id}`), ['E01:P5 criterio:saludo']);
  assert.deepEqual(c.once.map((e) => `${e.caseKey} ${e.id} ${e.runs.join(',')}`).sort(),
    ['E01:P5 criterio:claridad 2', 'E09:P9 criterio:tono 1', 'E13:P6 base:escalada 2', 'E13:P6 criterio:tarea 2']);
  const md = renderComparison({ title: 'Dos corridas', runs: [a, b], fixtures, totalSpentUsd: 2 });
  assert.match(md, /Conversaciones en las dos corridas: 3 — aprobadas en las dos: 0; con algún error en las dos: 1; con errores solo en una: 2/);
  assert.match(md, /## Errores que se repiten en las dos corridas \(1\)/);
  assert.match(md, /## Errores que aparecen una sola vez \(4\)/);
  assert.match(md, /\| Saluda y se presenta \(conversación nueva\) \| 1 \| 0 \|/);
  assert.match(md, /\*\*E09:P9\*\* .* — corrida 1: x/);
  assert.match(md, /- 🔁 Preséntate\. _\(E01:P5, corrida 1\)_/);
});
