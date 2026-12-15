import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { assemblePrompt, assembleTools } from '../../src/agentProfile/assemble.js';
import type { BusinessSnapshot } from '../../src/agentProfile/business.js';
import { GALLERY_V1_PAYLOAD } from '../../src/agentProfile/galleryV1.js';
import {
  ENGINE_MODEL, ModelCallError, OpenAIResponsesProvider, modelCostUsd, modelTariff, parseResponsesBody, retryAfterMs,
} from '../../src/engine/provider.js';
import { dayBound, ENGINE_TOOL_NAMES, senderIdentity, toolWrites } from '../../src/engine/tools.js';
import { FALLBACK_REPLY } from '../../src/engine/engineAgent.js';

/**
 * saas-3.4b — the agent's pure parts: the OpenAI provider against a fake fetch (request shape, the
 * 429/503 retries, quota never retried, errors), the cost at the list price, the 13 tools as the
 * model sees them (word for word with today's n8n bot), and source guards.
 */

const ROOT = new URL('../../', import.meta.url).pathname;
const read = (p: string) => readFileSync(`${ROOT}${p}`, 'utf8');

const business: BusinessSnapshot = {
  clientName: 'Gallery', siteId: '00000000-0000-4000-8000-000000000001', siteAddress: null, timeZone: 'America/Bogota', activeSites: 1,
  sites: { sites: [], closures_window_days: 14 },
};
const galleryProfile = { versionId: null, payload: GALLERY_V1_PAYLOAD, coreVersion: 'core@1', packVersion: 'barberia@1' };

// ── the tools the model sees ───────────────────────────────────────────────────────────────────

/**
 * sha256 of [[name, description, [[parameter, description]...]]...] for the 13 tools, computed from
 * Gallery's live n8n bot (version 136f9643, export «(21) + botones recordatorio», outside the repo)
 * with JSON.stringify — the knowledge-base tool excluded. With Gallery v1 the engine must produce
 * exactly these texts.
 */
const LIVE_TOOLS_SHA256 = '6d1c3fc1d5d558c5efe9f75238c9f960171c31bf83ab4dad4c4336114db5dfd6';

test('with Gallery v1 the model sees the 13 tools of today, word for word (the knowledge base retired)', () => {
  const { tools, toolsHash } = assembleTools({ profile: galleryProfile, business });
  assert.equal(tools.length, 13);
  assert.deepEqual(tools.map((t) => t.name), ENGINE_TOOL_NAMES);
  const shape = tools.map((t) => [t.name, t.description, Object.entries(t.parameters.properties).map(([k, v]) => [k, v.description])]);
  assert.equal(createHash('sha256').update(JSON.stringify(shape)).digest('hex'), LIVE_TOOLS_SHA256);
  assert.match(toolsHash, /^[0-9a-f]{64}$/);
  for (const t of tools) {
    assert.ok(!/⟦|⟧/.test(JSON.stringify(t)), `${t.name} keeps a slot`);
    assert.deepEqual(t.parameters.required, Object.keys(t.parameters.properties));
    assert.equal(t.parameters.additionalProperties, false);
  }
  assert.ok(!tools.some((t) => /knowledge|conocimiento/i.test(t.name)));
});

test('the client values in the tool texts come from the data and the configuration', () => {
  const other = { ...business, clientName: 'Barbería Norte', timeZone: 'America/Mexico_City' };
  const payload = { ...GALLERY_V1_PAYLOAD, legacy_overrides: { ...GALLERY_V1_PAYLOAD.legacy_overrides!, ejemplo_profesional_herramienta: undefined } };
  const { tools } = assembleTools({ profile: { ...galleryProfile, payload }, business: other });
  const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
  assert.match(byName.ver_barberos.description, /^Lista el equipo REAL de Barbería Norte:/);
  assert.equal(byName.ver_disponibilidad_barbero.parameters.properties.barbero.description, 'El NOMBRE del barbero que pidio el cliente, por ejemplo Falla');
  assert.match(byName.ver_estado_artista.parameters.properties.fecha_estado.description, /^Fecha local de Mexico City YYYY-MM-DD/);
  assert.ok(!JSON.stringify(tools).includes('Gallery'));
});

test('the system prompt of Gallery v1 does not change with the tools (3.3 golden stays valid)', () => {
  const p = assemblePrompt({
    profile: galleryProfile, business,
    turn: {
      context: { version: 1, mode: 'bot', conversation_id: 'c', through_message_id: 'm', history_is_authorization: false, messages: [], truncated: false },
      currentText: 'hola', conversationId: 'c', messageId: 'm', now: new Date(Date.UTC(2001, 0, 15, 15)),
    },
  });
  assert.ok(!p.system.includes('ejemplo_profesional_herramienta'));
  assert.ok(!p.system.includes('Padre G'));
});

test('which tools write (simulated in draft, behind the R5 checkpoint)', () => {
  const writes = ENGINE_TOOL_NAMES.filter(toolWrites);
  assert.deepEqual(writes.sort(), ['agendar_cita', 'cancelar_cita', 'escalar_a_humano', 'guardar_datos_cliente', 'marcar_calificado', 'reprogramar_cita']);
});

test('the sender identity is a phone or a BSUID, as n8n builds it from the trigger', () => {
  assert.deepEqual(senderIdentity('573001234567'), { phone: '573001234567', externalId: null, identities: [{ kind: 'phone', value: '573001234567', label: 'whatsapp' }] });
  assert.deepEqual(senderIdentity('CO.1234567890123456'), { phone: null, externalId: 'CO.1234567890123456', identities: [{ kind: 'external', value: 'CO.1234567890123456', label: 'whatsapp_bsuid' }] });
});

test('a day from the model becomes the same window n8n sent (site offset; garbage passes through)', () => {
  assert.equal(dayBound('2001-03-05', 'T00:00:00', 'America/Bogota'), '2001-03-05T00:00:00-05:00');
  assert.equal(dayBound('2001-03-05', 'T23:59:59', 'America/Bogota'), '2001-03-05T23:59:59-05:00');
  assert.equal(dayBound('2001-07-05', 'T00:00:00', 'America/Mexico_City'), '2001-07-05T00:00:00-05:00');
  assert.equal(dayBound('2001-01-05', 'T00:00:00', 'America/Mexico_City'), '2001-01-05T00:00:00-06:00');
  assert.match(dayBound('mañana', 'T00:00:00', 'America/Bogota'), /^mañanaT00:00:00-05:00$/);
  assert.match(dayBound(undefined, 'T00:00:00', 'America/Bogota'), /^T00:00:00-05:00$/);
});

// ── the provider ───────────────────────────────────────────────────────────────────────────────

const okBody = (extra: Record<string, unknown> = {}) => ({
  id: 'resp_1', output: [
    { type: 'reasoning', id: 'rs_1', encrypted_content: 'enc', summary: [] },
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '¡Hola! ' }, { type: 'output_text', text: '¿En qué te ayudo?' }] },
  ],
  usage: { input_tokens: 1000, input_tokens_details: { cached_tokens: 800 }, output_tokens: 50, output_tokens_details: { reasoning_tokens: 30 } },
  ...extra,
});

function fakeFetch(responses: Array<{ status: number; body: unknown; headers?: Record<string, string> }>) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fn = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const r = responses.shift();
    if (!r) throw new Error('no more responses');
    return new Response(JSON.stringify(r.body), { status: r.status, headers: { 'content-type': 'application/json', 'x-request-id': `req_${calls.length}`, ...(r.headers ?? {}) } });
  }) as unknown as typeof fetch;
  return { fn, calls };
}

const tools = assembleTools({ profile: galleryProfile, business }).tools;
const req = { instructions: 'SYSTEM', input: [{ role: 'user', content: '{"mensaje_actual":{}}' }], tools, timeoutMs: 120_000, clientId: '00000000-0000-4000-8000-0000000000aa' };

test('provider: the request is today\'s model, reasoning medium, non-strict tools, nothing stored', async () => {
  const f = fakeFetch([{ status: 200, body: okBody() }]);
  const p = new OpenAIResponsesProvider({ apiKey: 'sk-test', fetchImpl: f.fn, baseUrl: 'https://example.invalid/v1/' });
  const r = await p.respond(req);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].url, 'https://example.invalid/v1/responses');
  assert.equal((f.calls[0].init.headers as Record<string, string>).authorization, 'Bearer sk-test');
  const body = JSON.parse(String(f.calls[0].init.body));
  assert.equal(body.model, 'gpt-5.6-luna');
  assert.deepEqual(body.reasoning, { effort: 'medium' });
  assert.equal(body.store, false);
  assert.deepEqual(body.include, ['reasoning.encrypted_content']);
  assert.equal(body.instructions, 'SYSTEM');
  assert.equal(body.tools.length, 13);
  assert.ok(body.tools.every((t: { type: string; strict: boolean }) => t.type === 'function' && t.strict === false));
  assert.equal(body.temperature, undefined);
  assert.equal(r.text, '¡Hola! ¿En qué te ayudo?');
  assert.deepEqual(r.usage, { input: 1000, cached: 800, output: 50, reasoning: 30 });
  assert.equal(r.requestId, 'req_1');
  assert.equal(r.items.length, 2);
  assert.equal(r.retries, 0);
});

test('provider: function calls come back with their call ids', () => {
  const r = parseResponsesBody({ output: [{ type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'ver_servicios', arguments: '{}' }], usage: {} }, null);
  assert.deepEqual(r.toolCalls, [{ callId: 'call_1', name: 'ver_servicios', arguments: '{}' }]);
  assert.equal(r.text, null);
  assert.throws(() => parseResponsesBody({ nope: true }, 'r'), (e: unknown) => e instanceof ModelCallError && e.code === 'bad_response');
});

test('provider: 429 and 503 honour Retry-After plus a margin, at most twice', async () => {
  const waits: number[] = [];
  const f = fakeFetch([
    { status: 429, body: { error: { code: 'rate_limit_exceeded' } }, headers: { 'retry-after': '2' } },
    { status: 503, body: {}, headers: { 'retry-after-ms': '300' } },
    { status: 200, body: okBody() },
  ]);
  const p = new OpenAIResponsesProvider({ apiKey: 'k', fetchImpl: f.fn, sleep: async (ms) => { waits.push(ms); }, random: () => 0.5 });
  const r = await p.respond(req);
  assert.equal(r.retries, 2);
  assert.deepEqual(waits, [2000 + 250, 300 + 250]);

  const g = fakeFetch([{ status: 429, body: {} }, { status: 429, body: {} }, { status: 429, body: {} }]);
  const q = new OpenAIResponsesProvider({ apiKey: 'k', fetchImpl: g.fn, sleep: async () => {}, random: () => 0 });
  await assert.rejects(q.respond(req), (e: unknown) => e instanceof ModelCallError && e.code === 'rate_limited' && e.rateLimited && e.retries === 2);
  assert.equal(g.calls.length, 3);
});

test('provider: a quota or billing error is never retried', async () => {
  const f = fakeFetch([{ status: 429, body: { error: { code: 'insufficient_quota', type: 'insufficient_quota', message: 'quota' } } }]);
  const p = new OpenAIResponsesProvider({ apiKey: 'k', fetchImpl: f.fn, sleep: async () => { throw new Error('must not wait'); } });
  await assert.rejects(p.respond(req), (e: unknown) => e instanceof ModelCallError && e.code === 'quota' && e.rateLimited);
  assert.equal(f.calls.length, 1);
});

test('provider: a wait that does not fit in the turn is not taken', async () => {
  let t = 0;
  const f = fakeFetch([{ status: 429, body: {}, headers: { 'retry-after': '30' } }]);
  const p = new OpenAIResponsesProvider({ apiKey: 'k', fetchImpl: f.fn, now: () => t, sleep: async (ms) => { t += ms; }, random: () => 0 });
  await assert.rejects(p.respond({ ...req, timeoutMs: 10_000 }), (e: unknown) => e instanceof ModelCallError && e.code === 'rate_limited');
  assert.equal(f.calls.length, 1);
});

test('provider: 401, 400 and 500 are failures with their code; the key is never in the message', async () => {
  for (const [status, code] of [[401, 'auth'], [400, 'bad_request'], [500, 'server']] as const) {
    const f = fakeFetch([{ status, body: { error: { message: 'nope' } } }]);
    const p = new OpenAIResponsesProvider({ apiKey: 'sk-secret-value', fetchImpl: f.fn });
    await assert.rejects(p.respond(req), (e: unknown) => e instanceof ModelCallError && e.code === code && !e.message.includes('sk-secret-value'));
  }
});

test('provider: a network failure and an abort are told apart', async () => {
  const boom = (async () => { throw new TypeError('fetch failed'); }) as unknown as typeof fetch;
  await assert.rejects(new OpenAIResponsesProvider({ apiKey: 'k', fetchImpl: boom }).respond(req), (e: unknown) => e instanceof ModelCallError && e.code === 'network');
  const ac = new AbortController();
  ac.abort();
  const aborting = (async (_u: string, init: RequestInit) => { if (init.signal?.aborted) throw new DOMException('aborted', 'AbortError'); return new Response('{}'); }) as unknown as typeof fetch;
  await assert.rejects(new OpenAIResponsesProvider({ apiKey: 'k', fetchImpl: aborting }).respond({ ...req, signal: ac.signal }), (e: unknown) => e instanceof ModelCallError && e.code === 'aborted');
});

test('Retry-After: seconds, milliseconds or an HTTP date', () => {
  assert.equal(retryAfterMs(new Headers({ 'retry-after': '3' }), 0), 3000);
  assert.equal(retryAfterMs(new Headers({ 'retry-after-ms': '120' }), 0), 120);
  assert.equal(retryAfterMs(new Headers({ 'retry-after': new Date(5000).toUTCString() }), 1000), 4000);
  assert.equal(retryAfterMs(new Headers({}), 0), null);
});

test('cost at the list price: uncached input, cached input and output (reasoning bills as output)', () => {
  const tariff = modelTariff(ENGINE_MODEL.model);
  assert.ok(tariff);
  // 200 uncached × 0.2 + 800 cached × 0.02 + 50 out × 1.2 (per million)
  assert.equal(modelCostUsd({ input: 1000, cached: 800, output: 50, reasoning: 30 }, tariff), (200 * 0.2 + 800 * 0.02 + 50 * 1.2) / 1e6);
  assert.equal(modelCostUsd({ input: 1, cached: 0, output: 1, reasoning: 0 }, null), null);
});

test('the fallback text is n8n\'s, byte for byte', () => {
  assert.equal(FALLBACK_REPLY, 'Perdón, se me cruzaron los cables un segundo 🙈 ¿Me repites lo último?');
});

// ── source guards ──────────────────────────────────────────────────────────────────────────────

test('the engine\'s tools call the SAME functions as the routes, and write as «bot»', () => {
  const tools = read('src/engine/tools.ts');
  for (const fn of ['lookupContactTool', 'servicesTool', 'availabilityTool', 'createAppointmentTool', 'listAppointmentsTool', 'cancelAppointmentTool',
    'rescheduleAppointmentTool', 'upsertContactTool', 'staffStatusTool', 'staffTool', 'qualifyOpportunityTool']) {
    assert.match(tools, new RegExp(`${fn}\\(scopeOf\\(ctx\\)`), fn);
  }
  assert.match(tools, /botValue: BOT_VALUE/);
  assert.match(tools, /escalateConversation\(/);
  assert.doesNotMatch(tools, /fetch\(/, 'no HTTP from the engine to MAI');
});

test('one module gate: the routes and the engine ask src/tools/gate.ts', () => {
  assert.match(read('src/scheduling/machineScope.ts'), /toolModuleEnabled\(params\.tenantId, wf\.client_id, 'scheduling'\)/);
  assert.match(read('web/lib/crmApi.ts'), /toolModuleEnabled\(tenantId, wf\.client_id, "crm"\)/);
  assert.match(read('web/app/api/handoff/v1/context/route.ts'), /toolModuleEnabled\(auth\.auth\.tenantId, wf\.clientId, "inbox"\)/);
  assert.match(read('src/engine/tools.ts'), /toolModuleEnabled\(ctx\.tenantId, ctx\.clientId, def\.module\)/);
});

test('the n8n routes keep writing «n8n»: no route passes botValue', () => {
  const routes = ['web/app/api/scheduling/v1/appointments/route.ts', 'web/lib/schedulingApi.ts', 'web/lib/crmApi.ts'];
  for (const r of routes) assert.doesNotMatch(read(r), /botValue/, r);
  assert.match(read('src/tools/outcome.ts'), /return scope\.botValue \?\? LEGACY_BOT_VALUE;/);
});

test('the provider never logs or returns the key', () => {
  const p = read('src/engine/provider.ts');
  assert.doesNotMatch(p, /logger\./);
  assert.match(p, /authorization: `Bearer \$\{this\.opts\.apiKey\}`/);
});
