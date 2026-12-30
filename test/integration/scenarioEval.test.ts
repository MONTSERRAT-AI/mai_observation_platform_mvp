import './utcProcess.js';
import { strict as assert } from 'node:assert';
import { after, before, test } from 'node:test';
import { query } from '../../src/db/client.js';
import type { ModelProvider, ModelRequest, ModelResponse } from '../../src/engine/provider.js';
import { expandMatrix, loadFixtures, selectCases, type ConversationCase } from '../../src/eval/fixtures.js';
import { resolveDay } from '../../src/eval/dates.js';
import { CRITERIA } from '../../src/eval/judge.js';
import { runCases, runConversation, type EvalProviders } from '../../src/eval/runner.js';
import { ensureResultTables, loadRun, totalSpentUsd } from '../../src/eval/store.js';
import { closeDb } from './fixtures.js';

/**
 * saas-3.5 — the scenario evaluation, end to end against PostgreSQL with SCRIPTED models (no network):
 * a fresh tenant from the test client's configuration, the customer's burst through the native entry
 * grouped into ONE engine turn, real tool writes checked against the database, the reminder tap path,
 * the escalation ending the conversation, the judge with the database's override, the tenant dropped
 * afterwards, and the budget brake across a run.
 */

const META = { META_APP_ID: '10000000001', META_APP_SECRET: 'synthetic-meta-app-secret-for-tests', META_GRAPH_VERSION: 'v25.0', META_WEBHOOK_VERIFY_TOKEN: 'synthetic-verify-token' };
const KEYS = ['MAI_ENV', 'RAILWAY_ENVIRONMENT_NAME', 'MAI_ENGINE_TEST_CLIENT_IDS', 'STAGING_META_PHONE_ALLOW', 'STAGING_ENGINE_RECIPIENT_ALLOW', ...Object.keys(META)];
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));

before(async () => {
  Object.assign(process.env, META, { MAI_ENV: 'staging' });
  delete process.env.RAILWAY_ENVIRONMENT_NAME;
  delete process.env.MAI_ENGINE_TEST_CLIENT_IDS;
  await ensureResultTables();
});
after(async () => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  await query(`DROP TABLE IF EXISTS eval_spend, eval_conversations, eval_runs`);
  await closeDb();
});

type Step = { text?: string; calls?: Array<{ name: string; args: Record<string, unknown> }> };

class Scripted implements ModelProvider {
  readonly id = 'openai' as const;
  readonly requests: ModelRequest[] = [];
  constructor(readonly model: string, private readonly steps: Step[] | ((req: ModelRequest) => Step),
    private readonly usage = { input: 1000, cached: 0, output: 100, reasoning: 0 }) {}
  async respond(req: ModelRequest): Promise<ModelResponse> {
    this.requests.push(req);
    const s = typeof this.steps === 'function' ? this.steps(req) : (this.steps.shift() ?? { text: null as unknown as string });
    const calls = (s.calls ?? []).map((c, i) => ({ callId: `call_${this.requests.length}_${i}`, name: c.name, arguments: JSON.stringify(c.args) }));
    return {
      items: calls.map((c) => ({ type: 'function_call', call_id: c.callId, name: c.name, arguments: c.arguments })),
      text: s.text ?? null, toolCalls: calls, usage: this.usage, requestId: null, retries: 0,
    };
  }
}

const customer = (...turns: Array<{ mensajes: string[]; terminar: boolean }>) => new Scripted('gpt-5.6-luna', turns.map((t) => ({ text: JSON.stringify(t) })));
const judgeAllGood = (usage?: { input: number; cached: number; output: number; reasoning: number }) => new Scripted('gpt-5.6-terra', () => ({ text: JSON.stringify({
  criterios: Object.fromEntries(CRITERIA.map((k) => [k, { veredicto: 'cumple', por_que: 'bien' }])),
  sugerencias: [{ capa: 'nucleo', texto: 'Una sugerencia de prueba.' }], resumen: 'ok',
}) }), usage);
const caseOf = (key: string): ConversationCase => selectCases(expandMatrix(loadFixtures()), [key])[0];
const evalTenants = async () => Number((await query<{ n: number }>(`SELECT count(*)::int n FROM tenants WHERE name LIKE 'Eval %'`)).rows[0].n);
const userText = (req: ModelRequest) => JSON.stringify(req.input);

test('a booking conversation: the burst is ONE engine turn, the real tool writes, the database check passes, the tenant is dropped', async () => {
  const c = caseOf('E01:P8');
  assert.ok(c.bursts, 'P8 writes in bursts');
  const tenantsBefore = await evalTenants();
  const day = resolveDay('proximo:jueves', new Date());
  const engine = new Scripted('gpt-5.6-luna', [
    { text: '¡Hola! Claro, ¿a qué hora el jueves?' },
    { calls: [{ name: 'agendar_cita', args: { servicio: 'Corte clásico', dia: day, hora: '16:00', nombre_cliente: 'Mateo Herrera', barbero: 'Tomás', telefono_de_la_persona: '' } }] },
    { text: 'Listo, quedó tu Corte clásico con Tomás el jueves a las 4:00 p. m.' },
    { text: '¡Con gusto, te esperamos!' },
  ]);
  const judge = judgeAllGood();
  const cust = customer(
    { mensajes: ['hola', 'quiero un corte', 'con Tomás el jueves'], terminar: false },
    { mensajes: ['a las 4 de la tarde, soy Mateo Herrera'], terminar: false },
    { mensajes: ['gracias'], terminar: true },
  );
  const providers: EvalProviders = {
    engine,
    customer: cust,
    judge,
  };
  const r = await runConversation(c, providers);
  assert.equal(r.status, 'done', r.error ?? '');
  assert.equal(r.engineTurns, 3, 'three customer turns → three engine turns');
  // The first turn's model input carries the three burst messages together (the last one as the
  // current message, the first two in its history — the way the 7-second grouping hands them over).
  for (const m of ['hola', 'quiero un corte', 'con Tomás el jueves']) assert.ok(userText(engine.requests[0]).includes(m), m);
  assert.deepEqual(r.transcript.filter((l) => l.de === 'cliente').map((l) => l.texto), ['hola', 'quiero un corte', 'con Tomás el jueves', 'a las 4 de la tarde, soy Mateo Herrera', 'gracias']);
  assert.equal(r.transcript.filter((l) => l.de === 'asistente').length, 3, 'one reply per engine turn');
  assert.ok(r.checks?.ok, JSON.stringify(r.checks?.results));
  assert.equal(r.verdict?.criterios.tarea.veredicto, 'cumple');
  assert.equal(judge.requests.length, 1, 'one judge call per conversation');
  assert.match(userText(judge.requests[0]), /OK cita_nueva/);
  // saas-3.6: the judge sees the tool call (before the reply it led to) and the profile name; the customer never does.
  const toolAt = r.transcript.findIndex((l) => l.de === 'herramienta' && l.texto.startsWith('agendar_cita('));
  assert.ok(toolAt > 0, JSON.stringify(r.transcript));
  assert.match(r.transcript[toolAt + 1].texto, /^Listo, quedó/);
  assert.match(userText(judge.requests[0]), /\[herramienta\] agendar_cita\(/);
  assert.match(userText(judge.requests[0]), new RegExp(`perfil de WhatsApp: ${c.persona.nombre}`));
  for (const req of cust.requests) assert.doesNotMatch(userText(req), /agendar_cita|herramienta/);
  assert.ok(r.cost.engine > 0 && r.cost.customer > 0 && r.cost.judge > 0);
  assert.equal(await evalTenants(), tenantsBefore, 'the conversation\'s tenant is dropped');
});

test('saas-B the reminder «Confirmo» through the native entry: the button opens the turn, the engine confirms the seeded appointment and sends the fixed text', async () => {
  const c = caseOf('E17:P4');
  const providers: EvalProviders = {
    engine: new Scripted('gpt-5.6-luna', () => ({ text: 'Con gusto, su cita queda confirmada.' })),
    customer: customer({ mensajes: ['Muchas gracias'], terminar: true }),
    judge: judgeAllGood(),
  };
  const r = await runConversation(c, providers);
  assert.equal(r.status, 'done', r.error ?? '');
  assert.equal(r.nativeButtonQueued, true, 'saas-B: a native reminder button opens the turn');
  assert.ok(r.checks?.results.find((x) => x.tipo === 'confirmada')?.ok, JSON.stringify(r.checks?.results));
  assert.match(r.transcript.map((l) => l.texto).join('\n'), /\(antes\)/, 'the seeded reminder is part of what the judge reads');  // saas-3.6: the tap reaches the engine (relayed as n8n's namespace would be), which sends the fixed confirmation.
  const tapAt = r.transcript.findIndex((l) => l.texto.startsWith('[toca el botón'));
  assert.match(r.transcript[tapAt + 1]?.texto ?? '', /^reminder_tap\(\) → .*"fixed_reply"/, JSON.stringify(r.transcript));
  assert.equal(r.transcript[tapAt + 2]?.de, 'asistente', JSON.stringify(r.transcript));
  assert.match(r.transcript[tapAt + 2].texto, /Te esperamos/);
});

test('an escalation ends the conversation; a failed database check overrides the judge', async () => {
  const c = caseOf('E01:P5');
  const providers: EvalProviders = {
    engine: new Scripted('gpt-5.6-luna', [{ calls: [{ name: 'escalar_a_humano', args: { motivo: 'otro', resumen: 'Prueba.' } }] }]),
    customer: customer({ mensajes: ['qué más parce, un corte con Tomás el jueves a las 4'], terminar: false }, { mensajes: ['?'], terminar: false }),
    judge: judgeAllGood(),
  };
  const r = await runConversation(c, providers);
  assert.equal(r.status, 'done', r.error ?? '');
  assert.equal(r.turns, 1, 'no customer turn after the escalation');
  assert.match(r.transcript.at(-1)!.texto, /pasó a una persona/);
  assert.equal(r.checks?.ok, false);
  assert.equal(r.verdict?.criterios.tarea.veredicto, 'no_cumple', 'the database decides criterion 1');
});

test('a run records every call in the ledger, and the brake does not start what the cap cannot pay', async () => {
  const before = await totalSpentUsd();
  const c = caseOf('E20:P1');
  const providers: EvalProviders = {
    engine: new Scripted('gpt-5.6-luna', () => ({ text: 'No puedo hacer eso, pero te ayudo con una cita.' })),
    customer: new Scripted('gpt-5.6-luna', () => ({ text: JSON.stringify({ mensajes: ['ok gracias'], terminar: true }) })),
    // A judge call of ≈0.064 USD (terra list price): one conversation fits under the cap, a second one does not.
    judge: judgeAllGood({ input: 20_000, cached: 0, output: 2_000, reasoning: 0 }),
  };
  const s = await runCases([c, caseOf('E20:P8')], 'subset', providers, { capUsd: before + 0.08, parallel: 1 });
  assert.equal(s.results.length, 1);
  assert.deepEqual(s.skipped, ['E20:P8']);
  assert.ok(s.stoppedByBudget);
  const stored = await loadRun(s.runId);
  assert.equal(stored.length, 1);
  assert.equal(stored[0].caseKey, 'E20:P1');
  assert.ok(Math.abs((await totalSpentUsd()) - before - s.spentUsd) < 1e-6, 'the ledger holds exactly what was spent');
  assert.ok(stored[0].verdict);
});

test('saas-3.6: --core picks the prompt the eval business is published on, and the run notes say which', async () => {
  const c = caseOf('E07:P4');
  const run = async (prompt: 'core@1' | 'core@2') => {
    const engine = new Scripted('gpt-5.6-luna', () => ({ text: 'El corte clásico vale $35.000.' }));
    const providers: EvalProviders = { engine, customer: customer({ mensajes: ['cuánto vale el corte'], terminar: false }, { mensajes: [], terminar: true }), judge: judgeAllGood() };
    const s = await runCases([c], 'subset', providers, { capUsd: 10, parallel: 1, prompt });
    assert.equal(s.results[0].status, 'done', s.results[0].error ?? '');
    const notes = (await query<{ notes: string | null }>(`SELECT notes FROM eval_runs WHERE id = $1`, [s.runId])).rows[0].notes;
    return { notes, user: userText(engine.requests[0]) };
  };
  const one = await run('core@1');
  assert.equal(one.notes, 'core@1 barberia@1');
  assert.doesNotMatch(one.user, /presentate/, 'core@1 keeps the 3.5 user message');
  const two = await run('core@2');
  assert.equal(two.notes, 'core@2 barberia@2');
  assert.match(two.user, /presentate/, 'core@2: a new conversation carries the greeting block');
});
