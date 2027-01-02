import './utcProcess.js';
import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { query } from '../../src/db/client.js';
import { BARBERIA_V3 } from '../../src/agentProfile/packs/barberia.js';
import { TEST_CLIENT_V2_PAYLOAD } from '../../src/agentProfile/testClientV1.js';
import { GALLERY_V1_PAYLOAD } from '../../src/agentProfile/galleryV1.js';
import { DEFAULT_HANDOFF_NOTICE } from '../../src/agentProfile/core/v1.js';
import { publishDraft, saveDraft } from '../../src/agentProfile/versions.js';
import { readConversationContext, readEngineConversationContext } from '../../src/db/repositories/handoffContext.js';
import { registerInboundMessage } from '../../src/messaging/register.js';
import { ManualClock } from '../../src/engine/clock.js';
import { runEngineTool } from '../../src/engine/tools.js';
import { EngineRuntime } from '../../src/engine/runtime.js';
import { EngineAgent, FALLBACK_REPLY } from '../../src/engine/engineAgent.js';
import { engineEscalationMailer, escalateConversation } from '../../src/engine/escalate.js';
import { ModelCallError, type ModelProvider, type ModelRequest, type ModelResponse } from '../../src/engine/provider.js';
import type { ReplySender, SendResult } from '../../src/engine/agent.js';
import { cancelAppointmentTool, createAppointmentTool } from '../../src/tools/index.js';
import { cleanupTenant, closeDb } from './fixtures.js';
import { createException } from '../../src/db/repositories/scheduling/exceptions.js';
import { at, day, setupTools, WA, WF, type ToolCtx } from './toolsContractHarness.js';

/**
 * saas-3.4b — THE AGENT (src/engine/engineAgent.ts) inside the real runtime, against PostgreSQL:
 * Gallery v1 published, the harness's business (site, Ana/Beto, Haircut/Beard trim/Color), the
 * shared tools for real, and a scripted model (no network). A turn without a sender is a draft and
 * its writes are simulated; with a (test) sender it executes them. Every model and tool call is a
 * step of the turn log.
 */

const saved = { MAI_ENV: process.env.MAI_ENV, RAILWAY_ENVIRONMENT_NAME: process.env.RAILWAY_ENVIRONMENT_NAME, MAI_ENGINE_TEST_CLIENT_IDS: process.env.MAI_ENGINE_TEST_CLIENT_IDS };
const allowed = new Set<string>();
const tenants: string[] = [];
const ACTOR = { userId: null, name: 'script:test' };

function allow(clientId: string) {
  allowed.add(clientId);
  process.env.MAI_ENV = 'staging';
  delete process.env.RAILWAY_ENVIRONMENT_NAME;
  process.env.MAI_ENGINE_TEST_CLIENT_IDS = [...allowed].join(',');
}
const stagingEnv = () => ({ MAI_ENV: 'staging', MAI_ENGINE_TEST_CLIENT_IDS: [...allowed].join(',') }) as NodeJS.ProcessEnv;

before(() => { delete process.env.MAI_ENGINE_TEST_CLIENT_IDS; });
after(async () => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  for (const t of tenants) await cleanupTenant(t);
  await closeDb();
});

async function setup(opts: { crm?: boolean; profile?: boolean } = {}): Promise<ToolCtx> {
  const c = await setupTools({ crm: opts.crm });
  tenants.push(c.s.tenantId);
  if (opts.profile ?? true) {
    const d = await saveDraft({ tenantId: c.s.tenantId, clientId: c.s.clientId, payload: GALLERY_V1_PAYLOAD, actor: ACTOR });
    assert.ok(d.ok, JSON.stringify(d));
    const p = await publishDraft({ tenantId: c.s.tenantId, clientId: c.s.clientId, actor: ACTOR });
    assert.ok(p.ok, JSON.stringify(p));
  }
  await query(`INSERT INTO client_assistant_settings (tenant_id, client_id, mode) VALUES ($1, $2, 'mai')`, [c.s.tenantId, c.s.clientId]);
  allow(c.s.clientId);
  return c;
}

/** A customer text through THE registration (the engine hook queues the turn). */
async function register(c: ToolCtx, text: string, opts: { wamid?: string; profileName?: string } = {}) {
  const wamid = opts.wamid ?? `wamid.${randomUUID()}`;
  const r = await registerInboundMessage({
    tenantId: c.s.tenantId, clientId: c.s.clientId, threadNamespace: WF, conversationRef: WA, sender: 'user',
    text, contentType: 'text', contentDetail: null, externalMessageId: wamid, profileName: opts.profileName, occurredAt: new Date(), metadata: null,
  });
  assert.ok(r.ok, JSON.stringify(r));
  assert.equal(r.assistant.engine.triggered, true, JSON.stringify(r.assistant.engine));
  return { conversationId: r.conversation.id, messageId: r.message.id, turnId: (r.assistant.engine as { turnId: string }).turnId, wamid };
}

// ── the scripted model ────────────────────────────────────────────────────────────────────────

type Script = { text?: string | null; calls?: Array<{ name: string; args: Record<string, unknown> }> } | ModelCallError;

class ScriptedModel implements ModelProvider {
  readonly id = 'openai' as const;
  readonly model = 'gpt-5.6-luna';
  readonly requests: ModelRequest[] = [];
  constructor(private readonly script: Script[]) {}
  async respond(req: ModelRequest): Promise<ModelResponse> {
    this.requests.push({ ...req, input: [...req.input] });
    const next = this.script.shift();
    if (!next) throw new Error('the script ran out');
    if (next instanceof ModelCallError) throw next;
    const calls = (next.calls ?? []).map((c, i) => ({ callId: `call_${this.requests.length}_${i}`, name: c.name, arguments: JSON.stringify(c.args) }));
    return {
      items: calls.map((c) => ({ type: 'function_call', call_id: c.callId, name: c.name, arguments: c.arguments })),
      text: next.text ?? null,
      toolCalls: calls,
      usage: { input: 1000, cached: 200, output: 50, reasoning: 20 },
      requestId: `req_${this.requests.length}`,
      retries: 0,
    };
  }
}

function recordingSender(): ReplySender & { sent: string[] } {
  const s = {
    sent: [] as string[],
    async send(input: { text: string }): Promise<SendResult> {
      s.sent.push(input.text);
      return { ok: false, code: 'test_sender', detail: 'test double: nothing leaves' };
    },
  };
  return s;
}

function runtime(c: ToolCtx, clock: ManualClock, model: ModelProvider | null, sender: ReplySender | null = null) {
  return new EngineRuntime({
    clock, agent: new EngineAgent({ provider: model, sendEmail: engineEscalationMailer }), sender, sendEmail: engineEscalationMailer,
    clientIds: () => [c.s.clientId], env: stagingEnv(), sweepMs: 0,
  });
}

/** Wait out the burst window and run every due turn once. */
async function runDue(rt: EngineRuntime, clock: ManualClock) {
  clock.advance(8_000);
  await rt.tick();
  await rt.drain();
}

const turnRow = async (id: string) => (await query<Record<string, any>>(`SELECT * FROM agent_turns WHERE id = $1`, [id])).rows[0];
const stepsOf = async (id: string) => (await query<Record<string, any>>(`SELECT * FROM agent_turn_steps WHERE turn_id = $1 ORDER BY seq`, [id])).rows;
const lastTransition = async (conversationId: string) => (await query<{ to_mode: string; source: string; reason_code: string | null }>(
  `SELECT to_mode, source, reason_code FROM conversation_mode_transitions WHERE conversation_id = $1 ORDER BY created_at DESC LIMIT 1`, [conversationId])).rows[0];
const appointmentsOf = async (c: ToolCtx) => (await query<{ id: string; origin: string | null; status: string }>(
  `SELECT id, origin, status FROM appointments WHERE tenant_id = $1 ORDER BY created_at`, [c.s.tenantId])).rows;

const statusOf = async (id: string) => (await query<{ status: string }>(`SELECT status FROM appointments WHERE id = $1`, [id])).rows[0].status;

async function book(c: ToolCtx, time = '10:00'): Promise<string> {
  const r = await createAppointmentTool({ tenantId: c.s.tenantId, clientId: c.s.clientId, workflowRef: WF }, {
    idempotencyKey: `setup-${randomUUID()}`,
    body: { site_id: c.s.siteId, service: 'Haircut', day: day(c, 0), time, staff: 'Ana', channel: 'whatsapp', channel_user_id: WA, conversation_ref: WA, customer_name: 'Ana' },
  });
  assert.ok(r.ok, JSON.stringify(r.body));
  return (r.body.appointment as { id: string }).id;
}

// ── the turn, in draft ────────────────────────────────────────────────────────────────────────

test('a text turn: the published prompt and the 13 tools go to the model; its service question uses the catalog; tokens, cost and versions are logged', async () => {
  const c = await setup();
  const clock = new ManualClock(Date.now());
  const model = new ScriptedModel([{ text: '  ¡Hola! ¿Qué servicio te gustaría?  ' }]);
  const { turnId, messageId } = await register(c, 'hola, quiero una cita');
  await runDue(runtime(c, clock, model), clock);

  const t = await turnRow(turnId);
  assert.equal(t.status, 'drafted');
  assert.equal(t.error_code, 'sender_not_available');
  assert.equal(t.core_version, 'core@1');
  assert.equal(t.pack_version, 'barberia@1');
  assert.ok(t.config_version_id);
  assert.match(t.prompt_hash, /^[0-9a-f]{64}$/);
  // «what history the bot saw»: the customer's current text is the turn's inbound, not history (as /context).
  assert.deepEqual(t.context_message_ids, []);
  assert.deepEqual(t.inbound_message_ids, [messageId]);

  assert.equal(model.requests.length, 1);
  const req = model.requests[0];
  assert.equal(req.tools.length, 13);
  assert.ok(req.tools.every((x) => !JSON.stringify(x).includes('⟦')), 'every slot is filled');
  assert.ok(req.instructions.length > 1000);
  assert.ok(String(req.input[0].content).includes('hola, quiero una cita'));
  assert.ok(req.timeoutMs > 0 && req.timeoutMs <= 120_000);

  const steps = await stepsOf(turnId);
  const call = steps.find((s) => s.kind === 'model_call');
  assert.ok(call);
  assert.equal(call.model, 'gpt-5.6-luna');
  assert.equal(call.tokens_in, 1000);
  assert.equal(call.tokens_cached, 200);
  assert.equal(call.tokens_out, 50);
  // (800 × 0.2 + 200 × 0.02 + 50 × 1.2) / 1e6 = 0.000224
  assert.equal(Number(call.cost_usd), 0.000224);
  assert.equal(call.payload.tools_hash.length, 64);
  const draft = steps.find((s) => s.name === 'draft');
  assert.equal(call.payload.text.trim(), '¡Hola! ¿Qué servicio te gustaría?');
  assert.equal(draft?.payload.text, '¡Hola!\n\nTenemos:\n* Beard trim | 30 min | $15\n* Color | 90 min | $80\n* Haircut | 60 min | $30\n\n¿Qué servicio quieres reservar?');
});

test('a tool round trip: ver_servicios runs the shared function and the model reads its body on the next round', async () => {
  const c = await setup();
  const clock = new ManualClock(Date.now());
  await query('UPDATE site_services SET price_override = 27500, duration_override_min = 40 WHERE tenant_id=$1 AND site_id=$2 AND service_id=$3',
    [c.s.tenantId, c.s.siteId, c.s.serviceBeard]);
  const model = new ScriptedModel([{ calls: [{ name: 'ver_servicios', args: {} }] }, { text: 'Tenemos Haircut, Beard trim y Color.' }]);
  const { turnId } = await register(c, '¿qué servicios tienen?');
  await runDue(runtime(c, clock, model), clock);

  assert.equal((await turnRow(turnId)).status, 'drafted');
  assert.equal(model.requests.length, 2);
  const out = model.requests[1].input.find((i) => i.type === 'function_call_output') as { call_id: string; output: string };
  assert.equal(out.call_id, 'call_1_0');
  assert.ok(out.output.includes('Haircut') && out.output.includes('Beard trim'));
  assert.ok(model.requests[1].input.some((i) => i.type === 'function_call' && i.name === 'ver_servicios'), 'the call goes back with its output');
  const tool = (await stepsOf(turnId)).find((s) => s.kind === 'tool_call');
  const draft = (await stepsOf(turnId)).find(s => s.name === 'draft');
  assert.match(draft?.payload.text, /\* Beard trim \| 40 min \| \$27\.500/);
  assert.equal(tool?.name, 'ver_servicios');
  assert.equal(tool?.ok, true);
  assert.equal(tool?.payload.simulated, false);
});

test('draft: agendar_cita is simulated — the model is told so and the agenda does not change', async () => {
  const c = await setup();
  const clock = new ManualClock(Date.now());
  const model = new ScriptedModel([
    { calls: [{ name: 'agendar_cita', args: { servicio: 'Haircut', dia: day(c, 0), hora: '11:00', nombre_cliente: 'Ana', barbero: 'Beto', telefono_de_la_persona: '' } }] },
    { text: 'Listo, te agendé.' },
  ]);
  const { turnId } = await register(c, 'Soy Ana, Haircut mañana a las 11 con Beto');
  await runDue(runtime(c, clock, model), clock);

  assert.equal((await turnRow(turnId)).status, 'drafted');
  assert.deepEqual(await appointmentsOf(c), []);
  const out = model.requests[1].input.find((i) => i.type === 'function_call_output') as { output: string };
  assert.deepEqual(JSON.parse(out.output), { simulado: true, nota: 'Modo borrador: esta acción no se ejecutó.' });
  const tool = (await stepsOf(turnId)).find((s) => s.name === 'agendar_cita');
  assert.equal(tool?.payload.simulated, true);
});

test('send (a test sender): agendar_cita books with origin bot and the turn\'s wamid; escalar_a_humano ends the turn escalated, after the handoff notice', async () => {
  const c = await setup();
  const clock = new ManualClock(Date.now());
  const sender = recordingSender();
  const model = new ScriptedModel([
    { calls: [{ name: 'agendar_cita', args: { servicio: 'Haircut', dia: day(c, 0), hora: '11:00', nombre_cliente: 'Ana', barbero: 'Beto', telefono_de_la_persona: '' } }] },
    { calls: [{ name: 'escalar_a_humano', args: { motivo: 'queja', resumen: 'Quiere hablar con alguien.' } }, { name: 'ver_servicios', args: {} }] },
  ]);
  const { turnId, conversationId, wamid } = await register(c, 'Soy Ana, agéndame Haircut y luego quiero hablar con alguien');
  await runDue(runtime(c, clock, model, sender), clock);

  const appts = await appointmentsOf(c);
  assert.equal(appts.length, 1);
  assert.equal(appts[0].origin, 'bot');
  const key = await query<{ n: number }>(`SELECT count(*)::int AS n FROM appointments WHERE tenant_id = $1 AND idempotency_key = $2`, [c.s.tenantId, wamid]);
  assert.equal(key.rows[0].n, 1, 'the idempotency key is the wamid of the turn\'s message (as n8n)');

  const t = await turnRow(turnId);
  assert.equal(t.status, 'escalated');
  // saas-3.6: no silent handoff — the core@1 default notice (Gallery v1 sets no handoff_message). The
  // test sender refuses it, so the turn records the failed notice and the send alert fires.
  assert.deepEqual(sender.sent, [DEFAULT_HANDOFF_NOTICE]);
  assert.equal(t.error_code, 'handoff_notice_failed');
  assert.equal(model.requests.length, 2, 'no model round after the escalation');
  const tr = await lastTransition(conversationId);
  assert.equal(tr.to_mode, 'pending');
  assert.equal(tr.source, 'workflow');
  const names = (await stepsOf(turnId)).filter((s) => s.kind === 'tool_call').map((s) => s.name);
  assert.deepEqual(names, ['agendar_cita', 'escalar_a_humano'], 'the tool after the escalation does not run');
});

// ── failures (D2) ─────────────────────────────────────────────────────────────────────────────

test('the model fails (server) → turn failed, error step, the conversation goes to a person (error_tecnico)', async () => {
  const c = await setup();
  const clock = new ManualClock(Date.now());
  const model = new ScriptedModel([new ModelCallError('server', 'OpenAI answered 500', 500, 'req_x', 0)]);
  const { turnId, conversationId } = await register(c, 'hola');
  await runDue(runtime(c, clock, model), clock);

  const t = await turnRow(turnId);
  assert.equal(t.status, 'failed');
  assert.equal(t.error_code, 'model_server');
  assert.ok(t.prompt_hash, 'the versions are kept on a failed turn');
  const err = (await stepsOf(turnId)).find((s) => s.kind === 'error');
  assert.equal(err?.error_code, 'server');
  assert.equal(err?.payload.request_id, 'req_x');
  const tr = await lastTransition(conversationId);
  assert.equal(tr.to_mode, 'pending');
  assert.equal(tr.reason_code, 'error_tecnico');
  const rl = await query(`SELECT 1 FROM ops_alerts WHERE tenant_id = $1 AND kind = 'openai_rate_limited'`, [c.s.tenantId]);
  assert.equal(rl.rowCount, 0);
});

test('quota → failed model_quota and the rate-limit alert', async () => {
  const c = await setup();
  const clock = new ManualClock(Date.now());
  const model = new ScriptedModel([new ModelCallError('quota', 'insufficient_quota', 429, null, 0)]);
  const { turnId } = await register(c, 'hola');
  await runDue(runtime(c, clock, model), clock);
  assert.equal((await turnRow(turnId)).error_code, 'model_quota');
  const rl = await query(`SELECT 1 FROM ops_alerts WHERE tenant_id = $1 AND kind = 'openai_rate_limited'`, [c.s.tenantId]);
  assert.equal(rl.rowCount, 1);
});

test('an empty answer becomes n8n\'s fallback text', async () => {
  const c = await setup();
  const clock = new ManualClock(Date.now());
  const { turnId } = await register(c, 'hola');
  await runDue(runtime(c, clock, new ScriptedModel([{ text: '   ' }])), clock);
  const draft = (await stepsOf(turnId)).find((s) => s.name === 'draft');
  assert.equal(draft?.payload.text, FALLBACK_REPLY);
});

test('no published configuration → failed profile_missing (D2), the model is never called', async () => {
  const c = await setup({ profile: false });
  const clock = new ManualClock(Date.now());
  const model = new ScriptedModel([{ text: 'no' }]);
  const { turnId } = await register(c, 'hola');
  await runDue(runtime(c, clock, model), clock);
  assert.equal((await turnRow(turnId)).error_code, 'profile_missing');
  assert.equal(model.requests.length, 0);
});

test('no model key → failed model_not_configured', async () => {
  const c = await setup();
  const clock = new ManualClock(Date.now());
  const { turnId } = await register(c, 'hola');
  await runDue(runtime(c, clock, null), clock);
  assert.equal((await turnRow(turnId)).error_code, 'model_not_configured');
});

test('the client\'s CRM module is off → buscar_cliente answers the route\'s module_disabled body', async () => {
  const c = await setup({ crm: false });
  const clock = new ManualClock(Date.now());
  const model = new ScriptedModel([{ calls: [{ name: 'buscar_cliente', args: {} }] }, { text: '¿Cómo te llamas?' }]);
  const { turnId } = await register(c, 'hola');
  await runDue(runtime(c, clock, model), clock);
  const out = model.requests[1].input.find((i) => i.type === 'function_call_output') as { output: string };
  assert.deepEqual(JSON.parse(out.output), { error: { code: 'module_disabled', message: 'CRM module is disabled for this client.' } });
  const tool = (await stepsOf(turnId)).find((s) => s.name === 'buscar_cliente');
  assert.equal(tool?.error_code, 'module_disabled');
});

// ── reminder taps ─────────────────────────────────────────────────────────────────────────────

async function deferredTap(c: ToolCtx, appointmentId: string, conversationId: string, messageId: string) {
  await query(
    `INSERT INTO assistant_reminder_taps (tenant_id, client_id, action, source, thread_namespace, appointment_id, conversation_id, linked_message_id, linked_at)
     VALUES ($1, $2, 'confirm', 'n8n_bridge', $3, $4, $5, $6, now())`,
    [c.s.tenantId, c.s.clientId, WF, appointmentId, conversationId, messageId]);
}

test('a deferred «Confirmo» in send mode: the appointment is confirmed and the fixed reply goes out without the model', async () => {
  const c = await setup();
  const appointmentId = await book(c);
  const clock = new ManualClock(Date.now());
  const sender = recordingSender();
  const model = new ScriptedModel([]);
  const { turnId, conversationId, messageId } = await register(c, 'Confirmo');
  await deferredTap(c, appointmentId, conversationId, messageId);
  await runDue(runtime(c, clock, model, sender), clock);

  assert.equal(model.requests.length, 0);
  assert.equal(sender.sent.length, 1);
  assert.match(sender.sent[0], /^¡Gracias, Ana! Te esperamos a las /);
  assert.equal(await statusOf(appointmentId), 'confirmed');
  const tap = (await stepsOf(turnId)).find((s) => s.name === 'reminder_tap');
  assert.equal(tap?.payload.simulated, false);
});

test('a deferred «Confirmo» in draft: simulated — the fixed reply is the draft, the appointment is untouched', async () => {
  const c = await setup();
  const appointmentId = await book(c);
  const clock = new ManualClock(Date.now());
  const { turnId, conversationId, messageId } = await register(c, 'Confirmo');
  await deferredTap(c, appointmentId, conversationId, messageId);
  await runDue(runtime(c, clock, new ScriptedModel([])), clock);

  assert.equal((await turnRow(turnId)).status, 'drafted');
  const draft = (await stepsOf(turnId)).find((s) => s.name === 'draft');
  assert.match(draft?.payload.text, /^¡Gracias! Te esperamos a las /);
  assert.equal(await statusOf(appointmentId), 'scheduled');
});

test('a «Confirmo» while a person handles the conversation: confirmed with no text, the turn is skipped_mode with the note logged', async () => {
  const c = await setup();
  const appointmentId = await book(c);
  const clock = new ManualClock(Date.now());
  const sender = recordingSender();
  const model = new ScriptedModel([]);
  const { turnId, conversationId, messageId } = await register(c, 'Confirmo');
  await deferredTap(c, appointmentId, conversationId, messageId);
  await escalateConversation({ tenantId: c.s.tenantId, clientId: c.s.clientId, conversationId, reasonCode: null, detail: null, source: 'workflow' }, { sendEmail: engineEscalationMailer });
  await runDue(runtime(c, clock, model, sender), clock);

  const t = await turnRow(turnId);
  assert.equal(t.status, 'skipped_mode');
  assert.equal(t.error_code, 'not_bot');
  assert.deepEqual(sender.sent, []);
  assert.equal(model.requests.length, 0);
  assert.equal(await statusOf(appointmentId), 'confirmed');
  const tap = (await stepsOf(turnId)).find((s) => s.name === 'reminder_tap');
  assert.match(tap?.payload.note, /No se envió respuesta automática/);
});

test('«Necesito cambiarla» (plain text through n8n): the agent gets the appointment\'s context instead of the bare label', async () => {
  const c = await setup();
  await book(c);
  const clock = new ManualClock(Date.now());
  const model = new ScriptedModel([{ text: '¿Para qué día te queda mejor?' }]);
  const { turnId } = await register(c, 'Necesito cambiarla');
  await runDue(runtime(c, clock, model), clock);

  const user = JSON.parse(String(model.requests[0].input[0].content)).mensaje_actual.text as string;
  assert.match(user, /^El cliente tocó "Necesito cambiarla" en el recordatorio de su cita de Haircut con Ana/);
  assert.ok((await stepsOf(turnId)).some((s) => s.name === 'reminder_change'));
});

// ── the context ───────────────────────────────────────────────────────────────────────────────

test('readEngineConversationContext equals what /context gives n8n for the same anchor; another client or the inbox off reads nothing', async () => {
  const c = await setup();
  const first = await register(c, 'hola');
  await query(`INSERT INTO handoff_messages (tenant_id, conversation_id, sender, text, status, occurred_at) VALUES ($1, $2, 'bot', '¡Hola! ¿En qué te ayudo?', 'sent', now())`, [c.s.tenantId, first.conversationId]);
  const second = await registerInboundMessage({
    tenantId: c.s.tenantId, clientId: c.s.clientId, threadNamespace: WF, conversationRef: WA, sender: 'user',
    text: 'quiero una cita', contentType: 'text', contentDetail: null, externalMessageId: `wamid.${randomUUID()}`, occurredAt: new Date(), metadata: null,
  });
  assert.ok(second.ok);

  const engine = await readEngineConversationContext({ tenantId: c.s.tenantId, clientId: c.s.clientId, conversationId: first.conversationId, throughMessageId: second.message.id });
  const machine = await readConversationContext({ tenantId: c.s.tenantId, connectionId: c.connectionId, clientId: c.s.clientId, workflowRef: WF, conversationRef: WA, throughMessageId: second.message.id });
  assert.ok(engine && machine);
  assert.deepEqual(engine, machine);
  assert.ok(engine.messages.length >= 2);

  assert.equal(await readEngineConversationContext({ tenantId: c.s.tenantId, clientId: c.s.otherClientId, conversationId: first.conversationId, throughMessageId: second.message.id }), null);
  await query(`UPDATE client_modules SET enabled = false WHERE tenant_id = $1 AND client_id = $2 AND module_key = 'inbox'`, [c.s.tenantId, c.s.clientId]);
  assert.equal(await readEngineConversationContext({ tenantId: c.s.tenantId, clientId: c.s.clientId, conversationId: first.conversationId, throughMessageId: second.message.id }), null);
});

// ── saas-3.6: fixes from the scenario evaluation ──────────────────────────────────────────────

/** A bot message registered as n8n/the engine would (no turn). */
async function registerBot(c: ToolCtx, text: string) {
  const r = await registerInboundMessage({
    tenantId: c.s.tenantId, clientId: c.s.clientId, threadNamespace: WF, conversationRef: WA, sender: 'bot',
    text, contentType: 'text', contentDetail: null, externalMessageId: `wamid.${randomUUID()}`, occurredAt: new Date(), metadata: null,
  });
  assert.ok(r.ok, JSON.stringify(r));
  return r.message.id;
}

const userMessageOf = (req: ModelRequest) => JSON.parse(String(req.input[0].content)) as {
  mensaje_actual: { id: string; text: string };
  historial_citado_no_autorizacion: { messages: Array<{ id: string; sender: string; text: string }> };
};

test('saas-3.6 a burst is ONE current message (3.5 E24:P3): «sí, resérvala» + two more texts all go in mensaje_actual, none in the history', async () => {
  const c = await setup();
  const clock = new ManualClock(Date.now());
  await registerBot(c, 'Para el arreglo de barba sí hay disponibilidad mañana a las 12:00 p. m. con Beto. ¿Quieres que la reserve?');
  const a = await register(c, 'Sí, resérvala porfa');
  const b = await register(c, 'Con Beto mañana a las 12, ¿cierto?');
  const last = await register(c, 'Gracias');
  assert.equal(a.turnId, last.turnId, 'one turn for the burst');
  const model = new ScriptedModel([{ text: 'Listo, quedó agendada.' }]);
  await runDue(runtime(c, clock, model), clock);

  const msg = userMessageOf(model.requests[0]);
  assert.equal(msg.mensaje_actual.id, last.messageId, 'the id is still the newest message (R6 cursor)');
  assert.equal(msg.mensaje_actual.text, 'Sí, resérvala porfa\nCon Beto mañana a las 12, ¿cierto?\nGracias');
  const historyIds = msg.historial_citado_no_autorizacion.messages.map((m) => m.id);
  for (const id of [a.messageId, b.messageId, last.messageId]) assert.ok(!historyIds.includes(id), 'a burst message is never history');
  assert.deepEqual(msg.historial_citado_no_autorizacion.messages.map((m) => m.sender), ['bot'], 'the bot\'s question stays history');
  const t = await turnRow(last.turnId);
  assert.equal(t.context_message_ids.length, 1, '«what history the bot saw» excludes the burst');
  assert.equal(t.inbound_message_ids.length, 3);
});

test('saas-3.6 a single message is unchanged: mensaje_actual is its text; earlier, answered texts stay history', async () => {
  const c = await setup();
  const clock = new ManualClock(Date.now());
  const first = await register(c, 'hola');
  const m1 = new ScriptedModel([{ text: '¡Hola! ¿En qué te ayudo?' }]);
  await runDue(runtime(c, clock, m1), clock);
  await registerBot(c, '¡Hola! ¿En qué te ayudo?');
  const second = await register(c, 'quiero una cita');
  assert.notEqual(first.turnId, second.turnId);
  const m2 = new ScriptedModel([{ text: '¿Qué servicio?' }]);
  await runDue(runtime(c, clock, m2), clock);
  const msg = userMessageOf(m2.requests[0]);
  assert.equal(msg.mensaje_actual.text, 'quiero una cita');
  assert.ok(msg.historial_citado_no_autorizacion.messages.some((m) => m.id === first.messageId), 'the previous turn\'s text is history');
});

test('core@3 live: one clarification stays with the bot, then an explicit exception reaches the team once', async () => {
  const c = await setup({ profile: false });
  const profile = { tenantId: c.s.tenantId, clientId: c.s.clientId, actor: ACTOR,
    versions: { core: 'core@3', pack: 'barberia@2' } };
  assert.ok((await saveDraft({ ...profile, payload: GALLERY_V1_PAYLOAD })).ok);
  assert.ok((await publishDraft(profile)).ok);
  const question = '¿Te interesa venir al local o buscas otra opción?';
  const model = new ScriptedModel([{ text: question }, { calls: [
    { name: 'escalar_a_humano', args: { reason_code: 'peticion_especial', detail: 'Excepción solicitada' } },
  ] }]);
  const clock = new ManualClock(Date.now());
  const first = await register(c, 'Estoy muy lejos, ¿cómo hacemos?');
  const sent: string[] = [];
  const sender: ReplySender = { async send({ text }) {
    sent.push(text);
    const r = await query<{ id: string }>(
      `INSERT INTO handoff_messages (tenant_id,conversation_id,sender,text,status,occurred_at)
       VALUES ($1,$2,'bot',$3,'sent',now()) RETURNING id`, [c.s.tenantId, first.conversationId, text]);
    return { ok: true, replyMessageId: r.rows[0].id };
  } };
  await runDue(runtime(c, clock, model, sender), clock);
  assert.equal((await turnRow(first.turnId)).status, 'sent');
  assert.deepEqual(sent, [question]);
  assert.equal(await lastTransition(first.conversationId), undefined);
  const second = await register(c, 'Quiero una excepción para recibir asesoría por videollamada antes de reservar.');
  await runDue(runtime(c, clock, model, sender), clock);
  const history = userMessageOf(model.requests[1]).historial_citado_no_autorizacion.messages;
  assert.equal(history.filter(m => m.sender === 'bot' && m.text === question).length, 1);
  assert.equal((await turnRow(second.turnId)).status, 'escalated');
  assert.equal((await lastTransition(first.conversationId)).to_mode, 'pending');
  assert.equal(sent.length, 2);
  assert.notEqual(sent[1], question);
  assert.deepEqual(await appointmentsOf(c), []);
});

test('saas-3.6 a promise must match an action (3.5 E13:P1): «Te paso el caso» with no escalation → the engine escalates and that reply is the handoff notice', async () => {
  const c = await setup();
  const clock = new ManualClock(Date.now());
  const sender = recordingSender();
  const text = '¡Hola! El servicio a domicilio lo gestiona directamente una persona del equipo. Te paso el caso para que te ayuden.';
  const model = new ScriptedModel([{ text }]);
  const { turnId, conversationId } = await register(c, 'Hola, buenas tardes. Me gustaría reservar un servicio a domicilio para cortarme el pelo, por favor.');
  await runDue(runtime(c, clock, model, sender), clock);

  const tr = await lastTransition(conversationId);
  assert.deepEqual([tr.to_mode, tr.source, tr.reason_code], ['pending', 'platform_rule', 'promesa_de_paso']);
  assert.deepEqual(sender.sent, [text], 'the bot\'s own words are the notice — sent once');
  const t = await turnRow(turnId);
  assert.equal(t.status, 'escalated');
  const step = (await stepsOf(turnId)).find((s) => s.name === 'handoff_promise');
  assert.equal(step?.ok, true);
  assert.equal(step?.payload.mode, 'pending');
});

test('saas-3.6 a promise that cannot be kept (escalation refused) raises «el bot prometió una persona»; an offer or a real escalation never triggers it', async () => {
  const c = await setup();
  const clock = new ManualClock(Date.now());
  const sender = recordingSender();
  const { turnId, conversationId } = await register(c, 'quiero hablar con alguien');
  // The escalation cannot happen (as with the Inbox module turned off between the context read and the escalation).
  const rt = new EngineRuntime({
    clock, sender, sendEmail: engineEscalationMailer, clientIds: () => [c.s.clientId], env: stagingEnv(), sweepMs: 0,
    agent: new EngineAgent({ provider: new ScriptedModel([{ text: 'Te paso con una persona del equipo.' }]), sendEmail: engineEscalationMailer,
      escalate: async () => ({ ok: false, code: 'module_disabled' }) }),
  });
  await runDue(rt, clock);
  const promised = await query(`SELECT 1 FROM conversation_mode_transitions WHERE conversation_id = $1 AND reason_code = 'promesa_de_paso'`, [conversationId]);
  assert.equal(promised.rowCount, 0, 'no escalation happened for the promise');
  const alert = await query<{ detail: any }>(`SELECT detail FROM ops_alerts WHERE tenant_id = $1 AND kind = 'handoff_promise_unfulfilled'`, [c.s.tenantId]);
  assert.equal(alert.rowCount, 1);
  assert.equal(alert.rows[0].detail.code, 'module_disabled');
  // The reply still goes out as an ordinary one (this test sender refuses it, so D2 then hands it to a person).
  assert.deepEqual(sender.sent, ['Te paso con una persona del equipo.']);
  assert.equal((await stepsOf(turnId)).find((s) => s.name === 'handoff_promise')?.ok, false);

  // An offer is not a promise: nothing happens.
  const d = await setup();
  const dClock = new ManualClock(Date.now());
  const offer = await register(d, '¿incluye perfilado?');
  await runDue(runtime(d, dClock, new ScriptedModel([{ text: 'El catálogo no lo especifica. Puedo pedirle al equipo que te lo confirme, ¿quieres?' }])), dClock);
  assert.equal((await stepsOf(offer.turnId)).find((s) => s.name === 'handoff_promise'), undefined);
  assert.equal((await turnRow(offer.turnId)).status, 'drafted');
});

test('saas-3.6 in draft a promise is only logged (simulated): no escalation, the reply is the draft', async () => {
  const c = await setup();
  const clock = new ManualClock(Date.now());
  const { turnId, conversationId } = await register(c, 'quiero hablar con alguien');
  await runDue(runtime(c, clock, new ScriptedModel([{ text: 'Te paso con una persona del equipo.' }])), clock);
  assert.equal((await query<{ mode: string }>(`SELECT mode FROM conversations WHERE id = $1`, [conversationId])).rows[0].mode, 'bot');
  assert.equal((await turnRow(turnId)).status, 'drafted');
  assert.equal((await stepsOf(turnId)).find((s) => s.name === 'handoff_promise')?.payload.simulated, true);
});

// ── saas-3.6 cancelling is an engine rule (src/engine/cancelGuard.ts) ──────────────────────────

const cancelArgs = (c: ToolCtx, time: string) => ({ dia: day(c, 0), hora: time, motivo: '' });
const toolOutput = (req: ModelRequest) => req.input.filter((i) => (i as { type?: string }).type === 'function_call_output').map((i) => JSON.parse((i as { output: string }).output));

test('a question about cancellation never grants consent even if the model tries to cancel', async () => {
  const c = await setup();
  const clock = new ManualClock(Date.now());
  const appt = await book(c, '10:00');
  const model = new ScriptedModel([
    { calls: [{ name: 'cancelar_cita', args: cancelArgs(c, '10:00') }] },
    { text: '¿Confirmas que cancelo tu cita del miércoles a las 10:00 a. m.?' },
  ]);
  const { turnId } = await register(c, '¿Cómo cancelo mi cita del miércoles a las 10?');
  await runDue(runtime(c, clock, model, recordingSender()), clock);

  assert.equal(await statusOf(appt), 'scheduled', 'nothing was cancelled (send mode: writes would execute)');
  const step = (await stepsOf(turnId)).find((s) => s.name === 'cancelar_cita');
  assert.equal(step?.ok, false);
  assert.equal(step?.error_code, 'confirmation_required');
  const [out] = toolOutput(model.requests[1]);
  assert.equal(out.error.code, 'confirmation_required');
  assert.equal(out.motivo_rechazo, 'no_previous_question');
  assert.match(out.error.pregunta_sugerida, /^¿Confirmas que cancelo tu cita de Haircut del .+ a las 10:00/);
});

test('saas-3.6 cancel after the bot asked for THAT appointment and the customer said yes: cancelled', async () => {
  const c = await setup();
  const clock = new ManualClock(Date.now());
  const appt = await book(c, '10:00');
  await registerBot(c, '¿Confirmas que cancelo tu cita de Haircut del miércoles a las 10:00 a. m.?');
  const model = new ScriptedModel([
    { calls: [{ name: 'cancelar_cita', args: cancelArgs(c, '10:00') }] },
    { text: 'Listo, tu cita quedó cancelada.' },
  ]);
  await register(c, 'Sí, porfa');
  await runDue(runtime(c, clock, model, recordingSender()), clock);
  assert.equal(await statusOf(appt), 'cancelled');
});

test('saas-3.6 cancel refused when the question was about another appointment, or the answer is not a yes (draft: the rule runs before the simulation)', async () => {
  const c = await setup();
  const clock = new ManualClock(Date.now());
  const ten = await book(c, '10:00');
  const eleven = await book(c, '11:00');
  await registerBot(c, '¿Confirmas que cancelo tu cita del miércoles a las 11:00 a. m.?');
  const m1 = new ScriptedModel([{ calls: [{ name: 'cancelar_cita', args: cancelArgs(c, '10:00') }] }, { text: '¿Cuál cita quieres cancelar?' }]);
  await register(c, 'Sí');
  await runDue(runtime(c, clock, m1), clock);
  assert.equal(toolOutput(m1.requests[1])[0].motivo_rechazo, 'not_this_appointment');
  assert.equal(await statusOf(ten), 'scheduled');

  await registerBot(c, '¿Confirmas que cancelo tu cita del miércoles a las 11:00 a. m.?');
  const m2 = new ScriptedModel([{ calls: [{ name: 'cancelar_cita', args: cancelArgs(c, '11:00') }] }, { text: 'Entendido, ¿a qué hora la movemos?' }]);
  await register(c, 'No, mejor la muevo');
  await runDue(runtime(c, clock, m2), clock);
  assert.equal(toolOutput(m2.requests[1])[0].motivo_rechazo, 'not_a_yes');
  assert.equal(await statusOf(eleven), 'scheduled');
});

for (const scenario of ['confirmed', 'other', 'redirect', 'replaced'] as const) {
  test('multiple appointments in send mode: ' + scenario, async () => {
    const c = await setup();
    const ten = await book(c, '10:00');
    const eleven = await book(c, '11:00');
    await registerBot(c, 'El miércoles tienes 10:00 y 11:00. ¿Confirmas que cancelo la de las 10:00?');
    let protectedId = ten;
    if (scenario === 'replaced') {
      const cancelled = await cancelAppointmentTool({ tenantId: c.s.tenantId, clientId: c.s.clientId, workflowRef: WF },
        { appointmentId: ten, body: {} });
      assert.ok(cancelled.ok);
      protectedId = await book(c, '10:00');
      assert.notEqual(protectedId, ten);
    }
    const model = new ScriptedModel([
      { calls: [{ name: 'cancelar_cita', args: cancelArgs(c, scenario === 'other' ? '11:00' : '10:00') }] },
      { text: scenario === 'confirmed' ? 'Cancelada.' : '¿Cuál deseas cancelar?' },
    ]);
    const { turnId } = await register(c, scenario === 'redirect' ? 'Sí, pero la otra' : 'Sí');
    const clock = new ManualClock(Date.now());
    const sender = recordingSender();
    await runDue(runtime(c, clock, model, sender), clock);
    // Even a model scripted to target eleven never runs on an explicit yes.
    const direct = scenario === 'confirmed' || scenario === 'other';
    const calls = (await stepsOf(turnId)).filter(s => s.name === 'cancelar_cita');
    if (direct) {
      assert.equal(calls.length, 1);
      assert.equal(JSON.parse(calls[0].payload.output).appointment.id, ten);
      assert.match(sender.sent[0], /cancelé.*10:00/);
    } else {
      assert.ok(!calls.some(s => s.ok));
      if (scenario === 'redirect') assert.equal(toolOutput(model.requests[1])[0].motivo_rechazo, 'not_a_yes');
      if (scenario === 'replaced') assert.match(sender.sent[0], /no aparece activa/);
    }
    if (scenario !== 'redirect') assert.equal(model.requests.length, 0);
    assert.equal(await statusOf(protectedId), direct ? 'cancelled' : 'scheduled');
    assert.equal(await statusOf(eleven), 'scheduled');
  });
}

test('an update at the same hour must not be reported as a missing appointment', async () => {
  const c = await setup();
  const id = await book(c, '10:00');
  await registerBot(c, '¿Confirmas que cancelo la de las 10:00?');
  await query('UPDATE appointments SET updated_at = clock_timestamp() WHERE id = $1 AND tenant_id = $2', [id, c.s.tenantId]);
  const { turnId } = await register(c, 'Sí');
  const clock = new ManualClock(Date.now());
  const sender = recordingSender();
  const model = new ScriptedModel([]);
  await runDue(runtime(c, clock, model, sender), clock);
  assert.equal(model.requests.length, 0);
  assert.equal(await statusOf(id), 'scheduled');
  assert.ok((await stepsOf(turnId)).some(s => s.name === 'cancelar_cita' && !s.ok));
  assert.match(sender.sent[0], /No puedo confirmar la cancelación/);
  assert.doesNotMatch(sender.sent[0], /no aparece activa|otra|\?/);
});

function localDelivery(c: ToolCtx) {
  return {
    sent: [] as string[],
    async send({ text }: { text: string }): Promise<SendResult> {
      this.sent.push(text);
      return { ok: true, replyMessageId: await registerBot(c, text) };
    },
  };
}

test('one explicit request cancels exactly once even when repeated with another appointment left', async () => {
  const c = await setup();
  const ten = await book(c, '10:00');
  const three = await book(c, '15:00');
  const model = new ScriptedModel([]);
  const sender = localDelivery(c);
  const clock = new ManualClock(Date.now());
  for (let i = 0; i < 2; i++) {
    await register(c, 'Cancela mi cita del miércoles a las 10, porfa');
    await runDue(runtime(c, clock, model, sender), clock);
  }
  assert.match(sender.sent[0], /cancelé.*10:00/);
  assert.doesNotMatch(sender.sent[1], /\?|15:00|3:00/);
  assert.equal(model.requests.length, 0);
  assert.equal(await statusOf(ten), 'cancelled');
  assert.equal(await statusOf(three), 'scheduled');
});

for (const variant of ['choice', 'ambiguous yes', 'replacement', 'interrupted'] as const) {
  test('send mode, a request followed by a choice: ' + variant, async () => {
    const c = await setup();
    const eleven = await book(c, '11:00');
    const three = await book(c, '15:00');
    const sender = localDelivery(c);
    const clock = new ManualClock(Date.now());
    const model = new ScriptedModel(variant === 'interrupted' ? [
      { text: 'De acuerdo, no hago cambios.' },
      { calls: [{ name: 'cancelar_cita', args: cancelArgs(c, '15:00') }] },
      { text: '¿Para qué necesitas esa hora?' },
    ] : []);
    const send = async (text: string) => {
      const { turnId } = await register(c, text);
      await runDue(runtime(c, clock, model, sender), clock);
      return (await stepsOf(turnId)).filter(s => s.name === 'cancelar_cita');
    };
    assert.deepEqual(await send('Quiero cancelar una de mis citas'), []);
    assert.match(sender.sent[0], /cuál.*cancelar/i);
    assert.match(sender.sent[0], /11:00/);
    assert.match(sender.sent[0], /3:00/);
    assert.equal(await statusOf(three), 'scheduled');
    if (variant === 'ambiguous yes') {
      assert.deepEqual(await send('Sí'), []);
      assert.equal(await statusOf(three), 'scheduled');
      assert.match(sender.sent[1], /cuál.*cancelar/i);
    }
    if (variant === 'interrupted') assert.deepEqual(await send('No, mejor dejemos así'), []);
    let replacement: string | undefined;
    if (variant === 'replacement') {
      const removed = await cancelAppointmentTool({ tenantId: c.s.tenantId, clientId: c.s.clientId, workflowRef: WF },
        { appointmentId: three, body: {} });
      assert.ok(removed.ok);
      replacement = await book(c, '15:00');
    }
    const calls = await send('La de las 3');
    assert.equal(await statusOf(eleven), 'scheduled');
    if (variant === 'interrupted') {
      assert.equal(calls[0]?.error_code, 'confirmation_required');
      assert.equal(await statusOf(three), 'scheduled');
      return;
    }
    if (replacement) {
      assert.equal(calls.length, 0);
      assert.equal(await statusOf(replacement), 'scheduled');
      assert.match(sender.sent[1], /no aparece activa/);
    } else {
      assert.equal(calls.length, 1);
      assert.equal(JSON.parse(calls[0].payload.output).appointment.id, three);
      assert.match(sender.sent.at(-1)!, /cancelé.*3:00/);
      assert.match(sender.sent.at(-1)!, /¿Te gustaría reagendar tu Haircut para otro momento\?$/);
      assert.doesNotMatch(sender.sent.at(-1)!, /confirmas|11:00/i);
      assert.deepEqual(await send('Sí'), []);
      assert.equal(await statusOf(eleven), 'scheduled');
    }
    assert.equal(await statusOf(three), 'cancelled');
    assert.equal(model.requests.length, 0);
    const events = await query("SELECT 1 FROM appointment_events WHERE tenant_id=$1 AND event_type='appointment_cancelled'", [c.s.tenantId]);
    assert.equal(events.rowCount, 1);
  });
}

test('a second yes in a later turn cannot cancel a second appointment', async () => {
  const c = await setup();
  const ten = await book(c, '10:00');
  const eleven = await book(c, '11:00');
  await registerBot(c, '¿Me confirmas que quieres cancelar tu cita del miércoles a las 10:00?');
  const model = new ScriptedModel([]);
  const sender = localDelivery(c);
  const clock = new ManualClock(Date.now());
  await register(c, 'Sí');
  await runDue(runtime(c, clock, model, sender), clock);
  assert.match(sender.sent[0], /cancelé.*10:00/);
  const second = await register(c, 'Sí');
  await runDue(runtime(c, clock, model, sender), clock);
  assert.equal(model.requests.length, 0);
  assert.equal(sender.sent.length, 2);
  assert.equal(sender.sent[1], '¿Para qué día quieres reservar Haircut?');
  assert.equal((await appointmentsOf(c)).length, 2);
  assert.ok(!(await stepsOf(second.turnId)).some(s => s.name === 'cancelar_cita'));
  assert.equal(await statusOf(ten), 'cancelled');
  assert.equal(await statusOf(eleven), 'scheduled');
  const events = await query("SELECT 1 FROM appointment_events WHERE tenant_id=$1 AND event_type='appointment_cancelled'", [c.s.tenantId]);
  assert.equal(events.rowCount, 1);
});

test('an intervening refusal makes an old confirmation question unusable', async () => {
  const c = await setup();
  const id = await book(c, '10:00');
  await registerBot(c, '¿Confirmas que cancelo la de las 10:00?');
  const clock = new ManualClock(Date.now());
  await register(c, 'No, espera');
  await runDue(runtime(c, clock, new ScriptedModel([{ text: 'Entendido.' }])), clock);
  const model = new ScriptedModel([
    { calls: [{ name: 'cancelar_cita', args: cancelArgs(c, '10:00') }] },
    { text: '¿Me confirmas la cita?' },
  ]);
  await register(c, 'Sí');
  await runDue(runtime(c, clock, model, recordingSender()), clock);
  assert.equal(toolOutput(model.requests[1])[0].motivo_rechazo, 'no_previous_question');
  assert.equal(await statusOf(id), 'scheduled');
});

test('the tool still refuses an incorrect time or id even if a caller bypasses the direct answer', async () => {
  const c = await setup();
  const ten = await book(c, '10:00');
  const eleven = await book(c, '11:00');
  const previousBotText = '¿Confirmas que cancelo la del miércoles a las 10:00?';
  await registerBot(c, previousBotText);
  const { conversationId } = await register(c, 'Sí');
  const tool = (time: string, expectedId?: string) => runEngineTool({
    tenantId: c.s.tenantId, clientId: c.s.clientId, siteId: c.s.siteId,
    workflowRef: WF, conversationId, conversationRef: WA, timeZone: 'America/Bogota',
    lastWamid: null, writes: 'execute', sendEmail: engineEscalationMailer,
    checkpoint: async () => { assert.fail('the guard must refuse before writing'); },
    cancelCheck: { previousBotText, currentText: 'Sí', today: c.today, askedAt: new Date(), expectedId },
  }, 'cancelar_cita', JSON.stringify(cancelArgs(c, time)));
  assert.equal((await tool('11:00')).errorCode, 'confirmation_required');
  assert.equal((await tool('10:00', eleven)).errorCode, 'appointment_not_found');
  assert.equal(await statusOf(ten), 'scheduled');
  assert.equal(await statusOf(eleven), 'scheduled');
});

// Same local start, different spellings of the hour. Exercise the actual write
// path with PostgreSQL and a recording sender, including the agenda's 12-hour inputs.
for (const hour of ['15:00', '3:00 pm', '3 p. m.']) {
  for (const scenario of ['no_previous_question', 'not_a_yes', 'confirmed'] as const) {
    test(`cancel guard: ${hour} with ${scenario} in send mode`, async () => {
      const c = await setup();
      const id = await book(c, '15:00');
      const ask = `¿Confirmas que cancelo tu cita del miércoles a las ${hour}?`;
      if (scenario !== 'no_previous_question') await registerBot(c, ask);
      const model = new ScriptedModel([
        { calls: [{ name: 'cancelar_cita', args: cancelArgs(c, hour) }] },
        { text: scenario === 'confirmed' ? 'Cancelada.' : ask },
      ]);
      const { turnId } = await register(c, scenario === 'confirmed' ? 'Sí' : scenario === 'not_a_yes' ? 'No, espera' : '¿Cómo puedo cancelar?');
      const clock = new ManualClock(Date.now());
      await runDue(runtime(c, clock, model, recordingSender()), clock);
      if (scenario === 'confirmed') {
        assert.equal(model.requests.length, 0);
        const steps = (await stepsOf(turnId)).filter(s => s.name === 'cancelar_cita');
        assert.equal(steps.length, 1);
        assert.equal(JSON.parse(steps[0].payload.output).appointment.id, id);
        assert.equal(await statusOf(id), 'cancelled');
      } else {
        const [out] = toolOutput(model.requests[1]);
        assert.equal(await statusOf(id), 'scheduled');
        assert.equal(out.error.code, 'confirmation_required');
        assert.equal(out.motivo_rechazo, scenario);
      }
    });
  }
}

test('cancel guard: a question for a different hour never authorizes the only remaining appointment', async () => {
  const c = await setup();
  const id = await book(c, '15:00');
  await registerBot(c, '¿Confirmas que cancelo tu cita del miércoles a las 3:00 a. m.?');
  const model = new ScriptedModel([
    { calls: [{ name: 'cancelar_cita', args: cancelArgs(c, '15:00') }] },
    { text: '¿Cuál cita quieres cancelar?' },
  ]);
  await register(c, 'Sí');
  const clock = new ManualClock(Date.now());
  const sender = recordingSender();
  await runDue(runtime(c, clock, model, sender), clock);
  assert.equal(model.requests.length, 0);
  assert.equal(await statusOf(id), 'scheduled');
  assert.match(sender.sent[0], /no aparece activa/);
  assert.doesNotMatch(sender.sent[0], /\?/);
});

test('cancel guard: even a yes cannot choose between two active appointments at the same time', async () => {
  const c = await setup();
  const first = await book(c, '15:00');
  const second = await createAppointmentTool({ tenantId: c.s.tenantId, clientId: c.s.clientId, workflowRef: WF }, {
    idempotencyKey: `setup-${randomUUID()}`,
    body: { site_id: c.s.siteId, service: 'Haircut', day: day(c, 0), time: '15:00', staff: 'Beto',
      channel: 'whatsapp', channel_user_id: WA, conversation_ref: WA, customer_name: 'Ana' },
  });
  assert.ok(second.ok);
  await registerBot(c, '¿Confirmas que cancelo tu cita del miércoles a las 3:00 p. m.?');
  const model = new ScriptedModel([
    { calls: [{ name: 'cancelar_cita', args: cancelArgs(c, '3 pm') }] },
    { text: '¿Cuál cita quieres cancelar?' },
  ]);
  await register(c, 'Sí');
  const clock = new ManualClock(Date.now());
  const sender = recordingSender();
  await runDue(runtime(c, clock, model, sender), clock);
  assert.equal(model.requests.length, 0);
  assert.match(sender.sent[0], /hora y el barbero/);
  assert.equal(await statusOf(first), 'scheduled');
  assert.equal(await statusOf((second.body.appointment as { id: string }).id), 'scheduled');
});

// A synthetic customer and a local-only sender. The appointment is on the fixture's
// working Wednesday. Advance the turn clock to that date without touching the host clock.
async function lateScenario(time = '10:00', grace: number | null = 10, core = 'core@2') {
  const c = await setup({ profile: false });
  const actor = { tenantId: c.s.tenantId, clientId: c.s.clientId, actor: ACTOR };
  const d = await saveDraft({ ...actor, payload: { ...GALLERY_V1_PAYLOAD, late_grace_minutes: grace ?? undefined },
    versions: { core, pack: 'barberia@2' } });
  assert.ok(d.ok);
  assert.ok((await publishDraft({ ...actor, versions: { core, pack: 'barberia@2' } })).ok);
  const id = await book(c, time);
  const start = Date.parse(day(c, 0) + 'T' + time + ':00-05:00');
  const model = new ScriptedModel([]);
  const run = async (text: string, minutes: number, draft = false) => {
    const msg = await register(c, text);
    const instant = new Date(start + minutes * 60_000);
    await query('UPDATE agent_turns SET first_inbound_at=$2,last_inbound_at=$2,due_at=$2 WHERE id=$1', [msg.turnId, instant]);
    const clock = new ManualClock(instant.getTime());
    const sender: ReplySender = { async send(input) {
      const r = await query<{id: string}>(`INSERT INTO handoff_messages (tenant_id,conversation_id,sender,text,status,occurred_at)
        VALUES ($1,$2,'bot',$3,'sent',now()) RETURNING id`, [c.s.tenantId,msg.conversationId,input.text]);
      return { ok: true, replyMessageId: r.rows[0].id };
    }};
    await runDue(runtime(c, clock, model, draft ? null : sender), clock);
    const row = await turnRow(msg.turnId);
    const steps = await stepsOf(msg.turnId);
    assert.equal(model.requests.length, 0);
    assert.ok(['sent','drafted','escalated'].includes(row.status), row.status + ' ' + row.error_code);
    return { steps, row, offer: steps.find(s => s.name === 'late_offer')?.payload, msg };
  };
  const state = async () => (await query<{start_at:Date,staff_id:string,service_id:string,version:number}>(
    'SELECT start_at,staff_id,service_id,version FROM appointments WHERE id=$1', [id])).rows[0];
  return { c, id, start, run, state };
}

for (const core of ['core@3', 'core@4', 'core@5']) test(core + ' preserves the late arrival policy before consulting the model', async () => {
  const { run, start } = await lateScenario('10:00', 10, core);
  const first = await run('Me demoro un poco, ¿todavía puedo ir?', 3);
  assert.deepEqual(first.offer.starts, [start + 30*60_000, start + 60*60_000]);
});

test('late: active appointment, explicit choice moves the same appointment, duration and professional preserved', async () => {
  const { c, start, run, state } = await lateScenario();
  const initial = await state();
  const first = await run('Me demoro un poco, ¿todavía puedo ir?', 3);
  assert.deepEqual(first.offer.starts, [start + 30*60_000, start + 60*60_000]);
  assert.deepEqual(await state(), initial);
  const ambiguous = await run('Sí', 4);
  assert.deepEqual(ambiguous.offer.starts, first.offer.starts);
  assert.deepEqual(await state(), initial);
  const accepted = await run('La primera', 5);
  assert.equal(accepted.steps.filter(s => s.name === 'reprogramar_cita' && s.ok).length, 1);
  const moved = await state();
  assert.equal(moved.start_at.getTime(), start + 30*60_000);
  assert.equal(moved.staff_id, initial.staff_id);
  assert.equal(moved.service_id, initial.service_id);
  assert.equal((await appointmentsOf(c)).length, 1);
});

test('late: a refusal leaves the original untouched even after the grace period', async () => {
  const { run, state } = await lateScenario();
  const initial = await state();
  assert.ok((await run('Voy tarde', 12)).offer);
  assert.equal((await run('No, gracias', 13)).offer, undefined);
  assert.deepEqual(await state(), initial);
});

test('late: no openings today offers the next working day, drafts never write', async () => {
  const { start, run, state } = await lateScenario('17:00');
  const initial = await state();
  const r = await run('Llego 11 minutos tarde', 2, true);
  assert.equal(r.row.status, 'drafted');
  assert.equal(r.offer.starts.length, 2);
  assert.ok(r.offer.starts[0] >= start + 16*3_600_000);
  assert.deepEqual(await state(), initial);
});

test('late: tolerance comes from this shop, no extra booking within it', async () => {
  const { run, state } = await lateScenario('10:00', 15);
  const before = await state();
  const r = await run('Llego 11 minutos tarde', 2, true);
  assert.match(r.steps.find(s => s.name === 'draft')?.payload.text, /10:15/);
  assert.equal(r.offer, undefined);
  assert.deepEqual(await state(), before);
});

test('late: if another customer takes an opening, offer fresh options and keep the original', async () => {
  const { c, run, state } = await lateScenario();
  const before = await state();
  const first = await run('Voy tarde', 1);
  const other = await createAppointmentTool({ tenantId: c.s.tenantId, clientId: c.s.clientId, workflowRef: WF }, {
    idempotencyKey: randomUUID(), body: { site_id: c.s.siteId, service: 'Haircut', day: day(c, 0), time: '11:00',
      staff: 'Ana', channel: 'whatsapp', channel_user_id: '573001110992', conversation_ref: '573001110992', customer_name: 'Test' },
  });
  assert.ok(other.ok);
  const next = await run('2', 2);
  assert.ok(next.offer.starts[0] > first.offer.starts[1]);
  assert.deepEqual(await state(), before);
});

test('late: a finished appointment goes to the team, no reschedule', async () => {
  const { run, state } = await lateScenario();
  const before = await state();
  const r = await run('Voy tarde', 65, true);
  assert.ok(r.steps.some(s => s.name === 'escalar_a_humano' && s.payload.simulated));
  assert.deepEqual(await state(), before);
});

test('late: no configured grace or no alternatives means handoff, never a guessed time', async () => {
  for (const grace of [null, 10]) {
    const { c, run, state } = await lateScenario('10:00', grace);
    if (grace !== null) await query('UPDATE staff SET takes_bookings=false WHERE id=$1', [c.s.staffA]);
    const before = await state();
    const r = await run('Me demoro un poco', 1, true);
    assert.ok(r.steps.some(s => s.name === 'escalar_a_humano' && s.payload.simulated));
    assert.deepEqual(await state(), before);
  }
});

test('late: cannot act on an offer after a change to the original appointment', async () => {
  const { id, run, state } = await lateScenario();
  await run('Voy tarde', 1);
  await query('UPDATE appointments SET version=version+1 WHERE id=$1', [id]);
  const before = await state();
  const r = await run('1', 2, true);
  assert.ok(r.steps.some(s => s.name === 'escalar_a_humano'));
  assert.deepEqual(await state(), before);
});

test('late: an extra hour of travel rules out earlier openings', async () => {
  const { run, start } = await lateScenario();
  const r = await run('Llego 60 minutos tarde', 1, true);
  assert.equal(r.offer.starts[0], start + 60*60_000);
});

test('late: multiple appointments on the same day must never be guessed', async () => {
  const { c, run, state } = await lateScenario();
  await book(c, '13:00');
  const before = await state();
  const r = await run('Voy a llegar tarde', 3, true);
  assert.equal(r.offer, undefined);
  assert.ok(r.steps.some(s => s.name === 'escalar_a_humano' && s.payload.simulated));
  assert.deepEqual(await state(), before);
});

test('late: a vague yes cannot pick an opening or suggest one before the arrival estimate', async () => {
  const { run, state } = await lateScenario();
  const original = await state();
  const first = await run('Llego 45 minutos tarde', 1);
  const again = await run('sí', 2);
  assert.deepEqual(again.offer.starts, first.offer.starts);
  assert.deepEqual(await state(), original);
});

test('late: requests for an exception go to a human and leave the appointment intact', async () => {
  const { run, state } = await lateScenario();
  const before = await state();
  const r = await run('Voy tarde, ¿pueden hacer una excepción?', 2);
  assert.equal(r.row.status, 'escalated');
  assert.equal((await lastTransition(r.msg.conversationId))?.reason_code, 'incidencia_llegada');
  assert.deepEqual(await state(), before);
});

const nameBooking = (c: ToolCtx, name: string, time = '11:00') => ({
  name: 'agendar_cita', args: { servicio: 'Haircut', dia: day(c, 0), hora: time, nombre_cliente: name, barbero: 'Beto' },
});

test('first booking: a WhatsApp profile and a yes cannot authorize a name, even if the model tries to escalate', async () => {
  const c = await setup({ crm: true });
  const sender = recordingSender();
  const clock = new ManualClock(Date.now());
  await register(c, 'Quiero Haircut');
  const { turnId } = await register(c, 'Sí', { profileName: 'Sol Azul' });
  const m = new ScriptedModel([{ calls: [nameBooking(c, 'Sol Azul'), { name: 'escalar_a_humano', args: {} }] }]);
  await runDue(runtime(c, clock, m, sender), clock);
  assert.deepEqual(await appointmentsOf(c), []);
  const steps = await stepsOf(turnId);
  assert.equal(steps.find(s => s.name === 'agendar_cita')?.error_code, 'booking_name_required');
  assert.equal(steps.some(s => s.name === 'escalar_a_humano'), false);
  assert.equal(sender.sent.length, 1);
  assert.match(sender.sent[0], /nombre/i);
});

test('returning contact: an earlier booking allows the same recorded name, without asking again', async () => {
  const c = await setup({ crm: true });
  await book(c);
  const sender = recordingSender();
  const clock = new ManualClock(Date.now());
  const { turnId } = await register(c, 'Quiero otra cita de Haircut con Beto a las 11');
  await runDue(runtime(c, clock, new ScriptedModel([{ calls: [nameBooking(c, 'Ana')] }, { text: 'Reservada.' }]), sender), clock);
  assert.equal((await appointmentsOf(c)).length, 2);
  assert.equal((await stepsOf(turnId)).find(s => s.name === 'agendar_cita')?.ok, true);
  assert.deepEqual(sender.sent, ['Reservada.']);
});

test('returning contact: a third party cannot inherit the writer name', async () => {
  const c = await setup({ crm: true });
  await book(c);
  const sender = recordingSender();
  const clock = new ManualClock(Date.now());
  await register(c, 'Reserva Haircut para mi hermano a las 11');
  await runDue(runtime(c, clock, new ScriptedModel([{ calls: [nameBooking(c, 'Ana')] }]), sender), clock);
  assert.equal((await appointmentsOf(c)).length, 1);
  assert.match(sender.sent[0], /nombre.*asist/i);
});

test('a name in a separate message is valid, but never overrides the availability check', async () => {
  const c = await setup({ crm: true });
  await book(c);
  const sender = recordingSender();
  const clock = new ManualClock(Date.now());
  await register(c, 'Agéndame Haircut a las 10 con Ana');
  const { turnId } = await register(c, 'Mi nombre es Sol');
  const call = nameBooking(c, 'Sol', '10:00');
  call.args.barbero = 'Ana';
  await runDue(runtime(c, clock, new ScriptedModel([{ calls: [call] }, { text: 'Esa hora está ocupada.' }]), sender), clock);
  const step = (await stepsOf(turnId)).find(s => s.name === 'agendar_cita');
  assert.equal(step?.error_code, 'unavailable');
  assert.deepEqual(await namesOnAppointments(c), ['Ana']);
});

test('first booking: an explicit name after the prompt replaces the profile alias on the scheduled appointment', async () => {
  const c = await setup({ crm: true });
  const sender = recordingSender();
  const first = await register(c, 'Quiero Haircut a las once con Beto', { profileName: 'Sol Azul' });
  const attempt = new ScriptedModel([{ calls: [nameBooking(c, 'Sol Azul')] }]);
  const firstClock = new ManualClock(Date.now());
  await runDue(runtime(c, firstClock, attempt, {
    async send({ text }) { return { ok: true, replyMessageId: await registerBot(c, text) }; },
  }), firstClock);
  assert.equal((await stepsOf(first.turnId)).find(s => s.name === 'agendar_cita')?.error_code, 'booking_name_required');
  assert.equal((await appointmentsOf(c)).length, 0);
  await register(c, 'Sí');
  const second = await register(c, 'Alicia');
  const clock = new ManualClock(Date.now());
  const model = new ScriptedModel([{ calls: [nameBooking(c, 'Alicia')] }, { text: 'Ya está reservada.' }]);
  await runDue(runtime(c, clock, model, sender), clock);
  assert.equal((await stepsOf(second.turnId)).find(s => s.name === 'agendar_cita')?.ok, true);
  assert.deepEqual(await namesOnAppointments(c), ['Alicia']);
});

test('third-party booking: only the named guest receives the appointment', async () => {
  const c = await setup({ crm: true });
  const original = await book(c);
  const clock = new ManualClock(Date.now());
  const call = nameBooking(c, 'Nico');
  const guest = '3005558721';
  await register(c, 'La cita de Haircut es para mi hijo, se llama Nico. Su teléfono es ' + guest);
  const model = new ScriptedModel([{ calls: [{ ...call, args: { ...call.args, telefono_de_la_persona: guest } }] }, { text: 'Listo.' }]);
  await runDue(runtime(c, clock, model, recordingSender()), clock);
  const rows = await query(`SELECT ct.name, a.id=$2 AS original FROM appointments a JOIN contacts ct
    ON ct.id=a.contact_id AND ct.tenant_id=a.tenant_id AND ct.client_id=a.client_id
    WHERE a.tenant_id=$1 ORDER BY original DESC`, [c.s.tenantId, original]);
  assert.deepEqual(rows.rows, [{ name: 'Ana', original: true }, { name: 'Nico', original: false }]);
});

test('first booking: no name can be borrowed from a different business', async () => {
  const known = await setup({ crm: true });
  await book(known);
  const other = await setup({ crm: true });
  const sender = recordingSender();
  const clock = new ManualClock(Date.now());
  await register(other, 'Quiero Haircut a las 11 con Beto');
  await runDue(runtime(other, clock, new ScriptedModel([{ calls: [nameBooking(other, 'Ana')] }]), sender), clock);
  assert.equal((await appointmentsOf(other)).length, 0);
  assert.match(sender.sent[0], /nombre/i);
});

async function namesOnAppointments(c: ToolCtx): Promise<string[]> {
  const result = await query<{ name: string }>(
    `SELECT ct.name FROM appointments a JOIN contacts ct ON ct.id=a.contact_id
      AND ct.tenant_id=a.tenant_id AND ct.client_id=a.client_id
      WHERE a.tenant_id=$1 AND a.client_id=$2 ORDER BY a.start_at`, [c.s.tenantId, c.s.clientId]);
  return result.rows.map(r => r.name);
}

test('returning writer: successful correction changes the shared contact for both appointments', async () => {
  const c = await setup({ crm: true });
  await book(c);
  assert.deepEqual(await namesOnAppointments(c), ['Ana']);
  const clock = new ManualClock(Date.now());
  const { turnId } = await register(c, 'Mi nombre es Ángela, agéndame Haircut a las once');
  const model = new ScriptedModel([{ calls: [nameBooking(c, 'Angela')] }, { text: 'Listo.' }]);
  await runDue(runtime(c, clock, model, recordingSender()), clock);
  assert.equal((await stepsOf(turnId)).find(s => s.name === 'agendar_cita')?.ok, true);
  assert.deepEqual(await namesOnAppointments(c), ['Ángela', 'Ángela']);
});

test('a correction cannot be supplied through the public appointment body, even on a successful booking', async () => {
  const c = await setup({ crm: true });
  const id = await book(c);
  const contactId = (await query('SELECT contact_id FROM appointments WHERE id=$1', [id])).rows[0].contact_id;
  const scope = { tenantId: c.s.tenantId, clientId: c.s.clientId, workflowRef: WF, botValue: 'bot' as const };
  const body = {
    site_id: c.s.siteId, service: 'Haircut', day: day(c, 0), time: '11:00', staff: 'Beto', channel: 'whatsapp',
    channel_user_id: WA, conversation_ref: WA, customer_name: 'Otra', verifiedSelfContactId: contactId,
  };
  const idempotencyKey = randomUUID();
  const r = await createAppointmentTool(scope, { idempotencyKey, body });
  assert.ok(r.ok);
  assert.deepEqual(await namesOnAppointments(c), ['Ana', 'Ana']);
  const retry = await createAppointmentTool(scope, { idempotencyKey, body, verifiedSelfContactId: contactId });
  assert.ok(retry.ok);
  assert.deepEqual(await namesOnAppointments(c), ['Ana', 'Ana']);
});

// A scripted model asks for real scoped availability. Assert what the engine returns to it,
// not the quality of a prerecorded reply.
async function setupAvailabilityFirst(version = BARBERIA_V3.version) {
  const c = await setup({ profile: false });
  const scope = { tenantId: c.s.tenantId, clientId: c.s.clientId, actor: ACTOR,
    versions: { core: 'core@5', pack: version } };
  const d = await saveDraft({ ...scope,
    payload: { ...TEST_CLIENT_V2_PAYLOAD, steps: [...BARBERIA_V3.defaultSteps] } });
  assert.ok(d.ok, JSON.stringify(d));
  assert.ok((await publishDraft(scope)).ok);
  return c;
}

async function checkDay(c: ToolCtx, offset: number, staff?: string, service = 'Haircut', version = BARBERIA_V3.version) {
  const date = day(c, offset);
  const name = staff ? 'ver_disponibilidad_barbero' : 'ver_disponibilidad';
  const args = { servicio: service, fecha_desde: date, fecha_hasta: date, ...(staff ? { barbero: staff } : {}) };
  const model = new ScriptedModel([{ calls: [{ name, args }] }, { text: 'Revisé la agenda.' }]);
  const { turnId } = await register(c, '¿Hay ' + service + ' el ' + date + (staff ? ' con ' + staff : '') + '?');
  const clock = new ManualClock(Date.now());
  await runDue(runtime(c, clock, model), clock);
  assert.equal((await turnRow(turnId)).pack_version, version);
  assert.match(model.requests[0].instructions, /ANTES de preguntar por barbero/);
  assert.doesNotMatch(model.requests[0].instructions, /ANTES de que busques horarios/);
  const step = (await stepsOf(turnId)).find(s => s.name === name);
  assert.ok(step);
  const out = JSON.parse(step.payload.output);
  assert.equal(step.ok, !out.error);
  return out;
}

type CheckedSlot = { time: string; staff_options: string[] };
const atTime = (slots: CheckedSlot[], time: string) => slots.find(s => s.time === time)?.staff_options;

test('availability first: both professionals at the same start, only one during a booking', async () => {
  const c = await setupAvailabilityFirst();
  await book(c);
  const { slots } = await checkDay(c, 0);
  assert.deepEqual(atTime(slots, '10:00'), ['Beto']);
  assert.deepEqual(atTime(slots, '11:00')?.sort(), ['Ana', 'Beto']);
  assert.equal((await appointmentsOf(c)).length, 1);
});

test('availability first: only professionals qualified for that service can be offered', async () => {
  const c = await setupAvailabilityFirst();
  const result = await checkDay(c, 0, undefined, 'Color');
  assert.ok(result.slots.length > 0);
  for (const slot of result.slots) assert.deepEqual(slot.staff_options, ['Ana']);
});

test('availability first: closed Sunday, both tie on Monday and a date change refreshes slots', async () => {
  const c = await setupAvailabilityFirst();
  const closed = await checkDay(c, 4);
  assert.deepEqual(closed.slots, []);
  assert.equal(closed.first_next.day, day(c, 5));
  assert.equal(closed.first_next.time, '09:00');
  assert.deepEqual(closed.first_next.staff_options.sort(), ['Ana', 'Beto']);
  const open = await checkDay(c, 5);
  assert.deepEqual(atTime(open.slots, '09:00')?.sort(), ['Ana', 'Beto']);
  assert.ok(!('first_next' in open));
  assert.deepEqual(await appointmentsOf(c), []);
});

test('availability first: named professional stays selected and a mismatch is not a full day', async () => {
  const c = await setupAvailabilityFirst();
  const named = await checkDay(c, 0, 'Beto');
  assert.deepEqual(atTime(named.slots, '10:00'), ['Beto']);
  const closed = await checkDay(c, 4, 'Beto');
  assert.deepEqual(closed.first_next.staff_options, ['Beto']);
  const refused = await checkDay(c, 0, 'Beto', 'Color');
  assert.equal(refused.error.code, 'staff_service_mismatch');
  assert.ok(!('first_next' in refused));
  assert.deepEqual(await appointmentsOf(c), []);
});

test('availability first: a slot taken after the offer cannot be booked or silently reassigned', async () => {
  const c = await setupAvailabilityFirst();
  const offered = await checkDay(c, 0);
  assert.ok(atTime(offered.slots, '10:00')?.includes('Ana'));
  const original = await book(c);
  const clock = new ManualClock(Date.now());
  const args = { servicio: 'Haircut', dia: day(c, 0), hora: '10:00', nombre_cliente: 'Lina', barbero: 'Ana', telefono_de_la_persona: '' };
  const { turnId } = await register(c, 'Soy Lina. Reserva Haircut con Ana el ' + day(c, 0) + ' a las 10:00');
  await runDue(runtime(c, clock, new ScriptedModel([{ calls: [{ name: 'agendar_cita', args }] },
    { calls: [{ name: 'ver_disponibilidad', args: { servicio: 'Haircut', fecha_desde: day(c, 0), fecha_hasta: day(c, 0) } }] },
    { text: 'Ese horario se ocupó.' }]), recordingSender()), clock);
  const attempt = (await stepsOf(turnId)).find(s => s.name === 'agendar_cita');
  assert.equal(attempt?.ok, false);
  assert.equal(attempt.error_code, 'unavailable');
  assert.deepEqual((await appointmentsOf(c)).map(a => a.id), [original]);
  const retry = (await stepsOf(turnId)).find(s => s.name === 'ver_disponibilidad');
  assert.ok(retry?.ok);
  const refreshed = JSON.parse(retry.payload.output);
  assert.deepEqual(atTime(refreshed.slots, '10:00'), ['Beto']);
});

test('availability first: no day given, preserve the instruction to ask for the missing date', async () => {
  const c = await setupAvailabilityFirst();
  const clock = new ManualClock(Date.now());
  const model = new ScriptedModel([{ text: '¿Para qué día?' }]);
  const { turnId } = await register(c, 'Quiero un corte');
  await runDue(runtime(c, clock, model), clock);
  assert.match(model.requests[0].instructions, /Si falta servicio o día, pregunta solo lo que falte/);
  assert.equal((await turnRow(turnId)).status, 'drafted');
  assert.deepEqual(await appointmentsOf(c), []);
});

test('availability first: no openings on a working day, compare actual return times across staff', async () => {
  const c = await setupAvailabilityFirst();
  const block = (staffId: string, until: number) => createException({
    tenantId: c.s.tenantId, siteId: c.s.siteId, staffId, reason: 'prueba',
    startsAt: at(c, 0, '00:00'), endsAt: at(c, until, '00:00'), publicReason: 'vacation',
  });
  await block(c.s.staffA, 2);
  await block(c.s.staffB, 1);
  const closed = await checkDay(c, 0);
  assert.deepEqual(closed.slots, []);
  assert.equal(closed.first_next.day, day(c, 1));
  assert.deepEqual(closed.first_next.staff_options, ['Beto']);
  const named = await checkDay(c, 1, 'Ana');
  assert.equal(named.first_next.day, day(c, 2));
  assert.deepEqual(named.first_next.staff_options, ['Ana']);
  assert.equal(named.explanation.alternatives[0].staff_name, 'Beto');
  assert.equal(named.explanation.alternatives[0].first_slot.day, day(c, 1));
  assert.ok(!('verified_times' in named.explanation.alternatives[0]), 'the v3 projection is unchanged');
  assert.deepEqual(await appointmentsOf(c), []);
});

test('availability first: v4 can offer a verified afternoon alternative, never a busy start', async () => {
  const version = 'barberia@4';
  const c = await setupAvailabilityFirst(version);
  await createException({ tenantId: c.s.tenantId, siteId: c.s.siteId, staffId: c.s.staffA,
    startsAt: at(c, 0, '00:00'), endsAt: at(c, 1, '00:00'), reason: 'prueba', publicReason: 'vacation' });
  await createException({ tenantId: c.s.tenantId, siteId: c.s.siteId, staffId: c.s.staffB,
    startsAt: at(c, 0, '14:00'), endsAt: at(c, 0, '15:00'), reason: 'prueba' });
  const result = await checkDay(c, 0, 'Ana', 'Haircut', version);
  assert.deepEqual(result.slots, []);
  assert.deepEqual(result.first_next.staff_options, ['Ana']);
  assert.equal(result.first_next.day, day(c, 1));
  const [other] = result.explanation.alternatives;
  assert.equal(other.staff_name, 'Beto');
  assert.equal(other.first_slot.time, '09:00');
  assert.ok(other.verified_times.includes('15:00'));
  assert.ok(!other.verified_times.includes('14:00'));
  assert.ok(!other.verified_times.includes('13:30'), 'the whole service must fit');
  const real = await checkDay(c, 0, 'Beto', 'Haircut', version);
  assert.deepEqual(other.verified_times, real.slots.map((s: CheckedSlot) => s.time));
  const noOther = await checkDay(c, 0, 'Ana', 'Color', version);
  assert.deepEqual(noOther.explanation.alternatives, []);
  assert.deepEqual(await appointmentsOf(c), []);
});

async function addMenuOptions(c: ToolCtx, count: number) {
  // Include a featured service, one without staff and one disabled at this site.
  const { tenantId, clientId, siteId, staffA } = c.s;
  await query(
    `WITH options AS (
       INSERT INTO services (tenant_id, client_id, name, duration_min, price, featured)
       SELECT $1, $2, 'Opción ' || n, 30, 25000, n = $5 FROM generate_series(1, $5::int + 2) n
       RETURNING id, name
     ), links AS (
       INSERT INTO site_services (tenant_id, site_id, service_id, active)
       SELECT $1, $3, id, name <> 'Opción ' || ($5::int + 2) FROM options
     )
     INSERT INTO staff_services (tenant_id, staff_id, service_id)
     SELECT $1, $4, id FROM options WHERE name <> 'Opción ' || ($5::int + 1)`,
    [tenantId, clientId, siteId, staffA, count]);
}

test('service guard: a long menu can be continued without a model call or a booking', async () => {
  const c = await setupAvailabilityFirst('barberia@4');
  await addMenuOptions(c, 180);
  const clock = new ManualClock(Date.now());
  const sender = recordingSender();
  const model = new ScriptedModel([]);
  const { turnId } = await register(c, 'Servicios página 2');
  await runDue(runtime(c, clock, model, sender), clock);
  assert.equal(model.requests.length, 0);
  assert.deepEqual((await stepsOf(turnId)).filter(s => s.kind === 'tool_call').map(s => s.name), ['ver_servicios']);
  assert.match(sender.sent[0], /^Servicios \(página 2\):\n\* Opción /);
  assert.ok(sender.sent[0].length <= 4096);
  assert.deepEqual(await appointmentsOf(c), []);
});

for (const name of ['ver_disponibilidad', 'ver_disponibilidad_barbero', 'agendar_cita']) {
  test('service guard: ' + name + ' cannot assume the service or continue the batch', async () => {
    const c = await setupAvailabilityFirst('barberia@4');
    const clock = new ManualClock(Date.now());
    const sender = recordingSender();
    await addMenuOptions(c, 8);
    const model = new ScriptedModel([{ calls: [
      { name, args: { ...nameBooking(c, 'Lina').args, fecha_desde: day(c, 0), fecha_hasta: day(c, 0) } },
      nameBooking(c, 'Lina'), { name: 'escalar_a_humano', args: {} },
    ] }]);
    const { turnId } = await register(c, 'Soy Lina, quiero una cita hoy a las 11 con Beto');
    await runDue(runtime(c, clock, model, sender), clock);
    const calls = (await stepsOf(turnId)).filter(s => s.kind === 'tool_call');
    assert.deepEqual(calls.map(s => [s.name, s.ok, s.error_code]), [[name, false, 'booking_service_required']]);
    assert.ok(!JSON.parse(calls[0].payload.output).slots);
    assert.equal(model.requests.length, 1);
    assert.equal(sender.sent.length, 1);
    assert.match(sender.sent[0], /^Tenemos:\n\* Opción 8 \| 30 min \| \$25\.000\n\* Beard trim \| 30 min \| \$15\n/);
    assert.equal(sender.sent[0].split('\n').filter(line => line.startsWith('* ')).length, 11);
    assert.doesNotMatch(sender.sent[0], /Opción (9|10) /);
    assert.deepEqual(await appointmentsOf(c), []);
  });
}

test('service guard: vague generated offer without a tool becomes a real menu, then the choice allows booking', async () => {
  const c = await setupAvailabilityFirst('barberia@4');
  const clock = new ManualClock(Date.now());
  const sender = recordingSender();
  await addMenuOptions(c, 8);
  await register(c, 'Necesito una cita mañana');
  await runDue(runtime(c, clock, new ScriptedModel([{ text: 'Tenemos corte, barba y otros servicios.' }]), {
    async send({ text }) {
      sender.sent.push(text);
      return { ok: true, replyMessageId: await registerBot(c, text) };
    },
  }), clock);
  assert.match(sender.sent[0], /\* Haircut \| 60 min \| \$30/);
  assert.doesNotMatch(sender.sent[0], /otros servicios|Opción (9|10) /);
  assert.equal(sender.sent[0].split('\n').filter(line => line.startsWith('* ')).length, 11);
  assert.match(sender.sent[0], /\* Opción 7 \| 30 min \| \$25\.000/);
  const { turnId } = await register(c, 'Haircut a las 11 con Beto, soy Lina');
  const next = new ManualClock(Date.now());
  await runDue(runtime(c, next, new ScriptedModel([{ calls: [nameBooking(c, 'Lina')] }, { text: 'Listo.' }]), sender), next);
  assert.equal((await appointmentsOf(c)).length, 1, JSON.stringify((await stepsOf(turnId)).map(s => [s.name, s.error_code])));
});

test('service guard: a new booking cannot use a different service after checking the correct one', async () => {
  const c = await setupAvailabilityFirst('barberia@4');
  const clock = new ManualClock(Date.now());
  const sender = recordingSender();
  const checked = { name: 'ver_disponibilidad', args: { servicio: 'Color', fecha_desde: day(c, 0), fecha_hasta: day(c, 0) } };
  const { turnId } = await register(c, 'Soy Lina. Reserva Color para mañana');
  await runDue(runtime(c, clock, new ScriptedModel([{ calls: [checked, nameBooking(c, 'Lina')] }]), sender), clock);
  const calls = (await stepsOf(turnId)).filter(s => s.kind === 'tool_call');
  assert.deepEqual(calls.map(s => [s.name, s.ok]), [['ver_disponibilidad', true], ['agendar_cita', false]]);
  assert.equal(calls[1].error_code, 'booking_service_required');
  assert.deepEqual(await appointmentsOf(c), []);
});

test('service guard: a move can check the single active service but cannot create a new booking with it', async () => {
  const c = await setupAvailabilityFirst('barberia@4');
  const original = await book(c);
  const clock = new ManualClock(Date.now());
  const lookup = { name: 'ver_disponibilidad', args: { servicio: 'Haircut', fecha_desde: day(c, 0), fecha_hasta: day(c, 0) } };
  const { turnId } = await register(c, 'Soy Lina. Quiero reprogramar mi cita');
  await runDue(runtime(c, clock, new ScriptedModel([{ calls: [lookup, nameBooking(c, 'Lina')] }]), recordingSender()), clock);
  const calls = (await stepsOf(turnId)).filter(s => s.kind === 'tool_call');
  assert.deepEqual(calls.map(s => [s.name, s.ok]), [['ver_disponibilidad', true], ['agendar_cita', false]]);
  assert.deepEqual((await appointmentsOf(c)).map(x => x.id), [original]);
});

const availabilityForOffer = (c: ToolCtx) => ({
  name: 'ver_disponibilidad', args: { servicio: 'Haircut', fecha_desde: day(c, 0), fecha_hasta: day(c, 0) },
});

async function offerTurn(c: ToolCtx, text: string, script: Script[]) {
  const { turnId } = await register(c, text);
  const sender = localDelivery(c);
  const clock = new ManualClock(Date.now());
  const model = new ScriptedModel(script);
  await runDue(runtime(c, clock, model, sender), clock);
  const steps = await stepsOf(turnId);
  const calls = steps.filter(s => s.kind === 'tool_call');
  assert.equal(sender.sent.length, 1, JSON.stringify(steps.map(s => [s.name, s.error_code])));
  return { model, text: sender.sent[0], calls };
}

test('a yes to one verified service allows the lookup, not a booking in the same batch', async () => {
  const c = await setupAvailabilityFirst('barberia@4');
  const proposal = 'Tenemos Haircut por $30 y dura 60 minutos. ¿Te reviso la disponibilidad de Haircut para el miércoles?';
  const initial = await offerTurn(c, '¿Cuánto vale el servicio más corto de una hora?', [
    { calls: [{ name: 'ver_servicios', args: {} }] }, { text: proposal },
  ]);
  assert.equal(initial.text, proposal);
  const accepted = await offerTurn(c, 'Sí, dale', [
    { text: '¿Qué servicio quieres reservar?' },
    { calls: [availabilityForOffer(c), nameBooking(c, 'Lina')] }, { text: '¿Te sirve a las 11 con Beto?' },
  ]);
  assert.deepEqual(accepted.calls.map(s => [s.name, s.ok]), [
    ['ver_servicios', true], ['ver_disponibilidad', true], ['agendar_cita', false],
  ]);
  assert.equal(accepted.calls.at(-1)?.error_code, 'new_booking_required');
  assert.equal(JSON.parse(String(accepted.model.requests[0].input[0].content)).reserva_en_curso.servicio_elegido, 'Haircut');
  assert.equal(accepted.text, '¿Te sirve a las 11 con Beto?');
  assert.equal(accepted.model.requests.length, 3);
  assert.deepEqual(await appointmentsOf(c), []);
  const selected = await offerTurn(c, 'Sí, a las 11 con Beto, soy Lina', [
    { calls: [nameBooking(c, 'Lina')] }, { text: 'Reserva lista.' },
  ]);
  assert.ok(selected.calls.some(s => s.name === 'agendar_cita' && s.ok));
  assert.equal((await appointmentsOf(c)).length, 1);
});

test('a cancelled appointment is never moved, nor is the one still active, even if the model tries', async () => {
  const c = await setupAvailabilityFirst('barberia@4');
  const original = await book(c, '10:00');
  const other = await book(c, '12:00');
  const cancelled = await offerTurn(c, 'Cancela mi cita de las 10:00 am', []);
  assert.match(cancelled.text, /cancelé.*10:00.*¿Te gustaría reagendar tu Haircut para otro momento\?$/);
  assert.equal(await statusOf(original), 'cancelled');
  const accepted = await offerTurn(c, 'Sí por favor', []);
  assert.equal(accepted.text, '¿Para qué día quieres reservar Haircut?');
  assert.equal((await appointmentsOf(c)).length, 2);
  const checked = await offerTurn(c, 'El miércoles', [
    { calls: [
      { name: 'reprogramar_cita', args: { dia_actual: day(c, 0), hora_actual: '12:00', nuevo_dia: day(c, 0), nueva_hora: '14:00' } },
      { name: 'cancelar_cita', args: cancelArgs(c, '12:00') }, availabilityForOffer(c), nameBooking(c, 'Ana'),
    ] }, { text: '¿A las 11 con Beto?' },
  ]);
  assert.deepEqual(checked.calls.filter(s => !s.ok).map(s => [s.name, s.error_code]), [
    ['reprogramar_cita', 'new_booking_required'], ['cancelar_cita', 'new_booking_required'], ['agendar_cita', 'new_booking_required'],
  ]);
  assert.equal((await appointmentsOf(c)).length, 2);
  assert.ok(checked.calls.some(s => s.name === 'ver_disponibilidad' && s.ok));
  const booked = await offerTurn(c, 'A las 11 con Beto, soy Ana', [
    { calls: [nameBooking(c, 'Ana')] }, { text: 'Listo.' },
  ]);
  assert.ok(booked.calls.some(s => s.name === 'agendar_cita' && s.ok));
  const rows = await appointmentsOf(c);
  assert.equal(rows.length, 3);
  assert.equal(rows.find(r => r.id !== original && r.id !== other)?.status, 'scheduled');
  assert.equal(await statusOf(original), 'cancelled');
  assert.equal(await statusOf(other), 'scheduled');
});

test('declining the invitation ends the exchange without a second write', async () => {
  const c = await setupAvailabilityFirst('barberia@4');
  const id = await book(c);
  await offerTurn(c, 'Cancela mi cita de las 10:00 am', []);
  const declined = await offerTurn(c, 'No gracias', []);
  assert.doesNotMatch(declined.text, /\?/);
  assert.deepEqual(declined.calls, []);
  assert.equal(await statusOf(id), 'cancelled');
  assert.equal((await appointmentsOf(c)).length, 1);
});

test('a yes with the new date checks availability without asking for the day or moving a booking', async () => {
  const c = await setupAvailabilityFirst('barberia@4');
  const id = await book(c);
  await offerTurn(c, 'Cancela mi cita de las 10:00 am', []);
  const accepted = await offerTurn(c, 'Sí, para el miércoles', [
    { calls: [availabilityForOffer(c)] }, { text: '¿Te sirve a las 11?' },
  ]);
  assert.equal(accepted.text, '¿Te sirve a las 11?');
  assert.deepEqual(accepted.calls.map(s => [s.name, s.ok]), [['ver_servicios', true], ['ver_disponibilidad', true]]);
  assert.equal(await statusOf(id), 'cancelled');
  assert.equal((await appointmentsOf(c)).length, 1);
});

test('an outdated offer cannot bypass the site catalog or trigger a write', async () => {
  const c = await setupAvailabilityFirst('barberia@4');
  await registerBot(c, 'Haircut dura 60 minutos y cuesta $20. ¿Te busco horarios?');
  const result = await offerTurn(c, 'Sí', []);
  assert.match(result.text, /Haircut \| 60 min \| \$30/);
  assert.deepEqual(result.calls.map(s => s.name), ['ver_servicios']);
  assert.deepEqual(await appointmentsOf(c), []);
});
