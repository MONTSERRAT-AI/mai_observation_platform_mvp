import './utcProcess.js';
import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { after, beforeEach, test } from 'node:test';
import { query } from '../../src/db/client.js';
import { GALLERY_V1_PAYLOAD } from '../../src/agentProfile/galleryV1.js';
import { publishDraft, saveDraft } from '../../src/agentProfile/versions.js';
import { registerInboundMessage } from '../../src/messaging/register.js';
import { changeAssistantMode } from '../../src/assistant/switch.js';
import { engineClientIds, engineShadowClientIds } from '../../src/assistant/mode.js';
import { enqueueInbound } from '../../src/engine/queue.js';
import { ManualClock } from '../../src/engine/clock.js';
import { ShadowAgenda } from '../../src/engine/shadowAgenda.js';
import { EngineRuntime } from '../../src/engine/runtime.js';
import { engineSide, type ShadowStep } from '../../src/shadow/review.js';
import { EngineAgent } from '../../src/engine/engineAgent.js';
import { engineEscalationMailer } from '../../src/engine/escalate.js';
import { ModelCallError, type ModelProvider, type ModelRequest, type ModelResponse } from '../../src/engine/provider.js';
import type { ReplySender, SendResult } from '../../src/engine/agent.js';
import { createAppointmentTool } from '../../src/tools/index.js';
import { cleanupTenant, closeDb } from './fixtures.js';
import { day, setupTools, WA, WF, type ToolCtx } from './toolsContractHarness.js';

/**
 * saas-S — SHADOW MODE in the real runtime, against PostgreSQL, with the PRODUCTION rules.
 * The client is listed in MAI_ENGINE_SHADOW_CLIENT_IDS, on «sombra». The scripted model tries
 * every write the bot has; the turn must change nothing outside its own log — no appointment, no
 * contact, no opportunity, no escalation, no alert, no message — and never send, even with a sender.
 */

const VARS = ['MAI_ENV', 'RAILWAY_ENVIRONMENT_NAME', 'MAI_ENGINE_TEST_CLIENT_IDS', 'MAI_ENGINE_SHADOW_CLIENT_IDS'] as const;
const saved = Object.fromEntries(VARS.map((k) => [k, process.env[k]]));
const tenants: string[] = [];
const ACTOR = { userId: null, name: 'script:test' };

/** Production: MAI_ENV unset counts as production (src/assistant/mode.ts). */
function production(shadowIds: string[]): NodeJS.ProcessEnv {
  for (const k of VARS) delete process.env[k];
  process.env.RAILWAY_ENVIRONMENT_NAME = 'production';
  if (shadowIds.length) process.env.MAI_ENGINE_SHADOW_CLIENT_IDS = shadowIds.join(',');
  return { RAILWAY_ENVIRONMENT_NAME: 'production', ...(shadowIds.length ? { MAI_ENGINE_SHADOW_CLIENT_IDS: shadowIds.join(',') } : {}) } as NodeJS.ProcessEnv;
}

beforeEach(() => { for (const k of VARS) delete process.env[k]; });
after(async () => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  for (const t of tenants) await cleanupTenant(t);
  await closeDb();
});

async function setup(mode: 'shadow' | 'n8n' = 'shadow'): Promise<ToolCtx> {
  const c = await setupTools({ crm: true });
  tenants.push(c.s.tenantId);
  const d = await saveDraft({ tenantId: c.s.tenantId, clientId: c.s.clientId, payload: GALLERY_V1_PAYLOAD, actor: ACTOR });
  assert.ok(d.ok, JSON.stringify(d));
  const p = await publishDraft({ tenantId: c.s.tenantId, clientId: c.s.clientId, actor: ACTOR });
  assert.ok(p.ok, JSON.stringify(p));
  await query(`INSERT INTO client_assistant_settings (tenant_id, client_id, mode) VALUES ($1, $2, $3)`, [c.s.tenantId, c.s.clientId, mode]);
  return c;
}

/** A customer text through THE registration, as n8n pushes it. */
async function register(c: ToolCtx, text: string, occurredAt = new Date()) {
  const r = await registerInboundMessage({
    tenantId: c.s.tenantId, clientId: c.s.clientId, threadNamespace: WF, conversationRef: WA, sender: 'user',
    text, contentType: 'text', contentDetail: null, externalMessageId: `wamid.${randomUUID()}`, occurredAt, metadata: null,
  });
  assert.ok(r.ok, JSON.stringify(r));
  return r;
}

type Script = { text?: string | null; calls?: Array<{ name: string; args: Record<string, unknown> }>; before?: () => Promise<void> } | ModelCallError;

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
    await next.before?.();
    const calls = (next.calls ?? []).map((x, i) => ({ callId: `call_${this.requests.length}_${i}`, name: x.name, arguments: JSON.stringify(x.args) }));
    return {
      items: calls.map((x) => ({ type: 'function_call', call_id: x.callId, name: x.name, arguments: x.arguments })),
      text: next.text ?? null, toolCalls: calls, usage: { input: 1000, cached: 200, output: 50, reasoning: 20 }, requestId: `req_${this.requests.length}`, retries: 0,
    };
  }
}

/** A sender that records — it must never be called by a shadow turn. */
function recordingSender(): ReplySender & { sent: string[]; presences: number } {
  const s = {
    sent: [] as string[], presences: 0,
    async send(input: { text: string }): Promise<SendResult> { s.sent.push(input.text); return { ok: true, replyMessageId: randomUUID() } as SendResult; },
    async presence() { s.presences += 1; return { ok: true as const }; },
  };
  return s;
}

/** The production engine: dynamic clients plus the separate shadow list — wired as src/engineMain.ts does. */
function prodRuntime(env: NodeJS.ProcessEnv, model: ModelProvider, clock: ManualClock, sender: ReplySender | null = null) {
  return new EngineRuntime({
    clock, agent: new EngineAgent({ provider: model, sendEmail: engineEscalationMailer }), sender, sendEmail: engineEscalationMailer,
    clientIds: () => engineClientIds(env), shadowClientIds: () => engineShadowClientIds(env), env, sweepMs: 0,
  });
}

async function runDue(rt: EngineRuntime, clock: ManualClock) {
  clock.advance(8_000);
  await rt.tick();
  await rt.drain();
}

/**
 * Every row of the tenant outside the turn log: per table with a tenant_id, the row count and a hash
 * of all rows. A shadow turn must leave it identical.
 */
async function tenantSnapshot(tenantId: string): Promise<Record<string, string>> {
  const tables = (await query<{ table_name: string }>(
    `SELECT c.table_name FROM information_schema.columns c
       JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name AND t.table_type = 'BASE TABLE'
      WHERE c.table_schema = 'public' AND c.column_name = 'tenant_id'
        AND c.table_name NOT IN ('agent_turns', 'agent_turn_steps')
      ORDER BY c.table_name`)).rows.map((r) => r.table_name);
  const out: Record<string, string> = {};
  for (const t of tables) {
    const r = await query<{ n: number; h: string | null }>(
      `SELECT count(*)::int AS n, md5(string_agg(x::text, '|' ORDER BY x::text)) AS h FROM "${t}" x WHERE x.tenant_id = $1`, [tenantId]);
    out[t] = `${r.rows[0].n}:${r.rows[0].h ?? ''}`;
  }
  return out;
}

const turnsOf = async (c: ToolCtx) => (await query<Record<string, any>>(`SELECT * FROM agent_turns WHERE tenant_id = $1 ORDER BY created_at`, [c.s.tenantId])).rows;
const stepsOf = async (id: string) => (await query<ShadowStep & Record<string, any>>(`SELECT * FROM agent_turn_steps WHERE turn_id = $1 ORDER BY seq`, [id])).rows;

async function book(c: ToolCtx, time: string): Promise<string> {
  const r = await createAppointmentTool({ tenantId: c.s.tenantId, clientId: c.s.clientId, workflowRef: WF }, {
    idempotencyKey: `setup-${randomUUID()}`,
    body: { site_id: c.s.siteId, service: 'Haircut', day: day(c, 0), time, staff: 'Ana', channel: 'whatsapp', channel_user_id: WA, conversation_ref: WA, customer_name: 'Ana' },
  });
  assert.ok(r.ok, JSON.stringify(r.body));
  return (r.body.appointment as { id: string }).id;
}

// ── the switch ──────────────────────────────────────────────────────────────────────────────────

test('production: «sombra» only for a client on MAI_ENGINE_SHADOW_CLIENT_IDS; «MAI responde» requires its own ready connection; back to n8n always', async () => {
  const c = await setup('n8n');
  const actorUserId = randomUUID();
  const input = { tenantId: c.s.tenantId, clientId: c.s.clientId, actorUserId, reason: 'sombra de una semana' };

  const refused = await changeAssistantMode({ ...input, to: 'shadow' }, production([]));
  assert.equal(refused.ok, false);
  assert.equal(!refused.ok && refused.code === 'refused' && refused.refusal, 'engine_shadow');

  const env = production([c.s.clientId]);
  const applied = await changeAssistantMode({ ...input, to: 'shadow' }, env);
  assert.ok(applied.ok && applied.changed, JSON.stringify(applied));
  assert.deepEqual(applied.ok && applied.changed && applied.checks.map((x) => [x.key, x.ok]), [['engine_shadow', true]]);

  const mai = await changeAssistantMode({ ...input, to: 'mai' }, env);
  assert.equal(!mai.ok && mai.code === 'refused' && mai.refusal, 'connection_ready');
  assert.ok(!mai.ok && mai.code === 'refused' && mai.checks.some((x) => x.key === 'engine' && x.ok));

  const back = await changeAssistantMode({ ...input, to: 'n8n', reason: null }, env);
  assert.ok(back.ok && back.changed);
});

// ── the turn ────────────────────────────────────────────────────────────────────────────────────

test('a shadow turn tries every write and changes nothing: no appointment, contact, opportunity, escalation, alert or message — and never sends', async () => {
  const c = await setup();
  const env = production([c.s.clientId]);
  const existing = await book(c, '10:00');
  const clock = new ManualClock(Date.now());
  const sender = recordingSender();

  const r = await register(c, 'hola, cancela mi cita y agéndame otra de Haircut, soy Ana');
  // n8n keeps answering: the routing it reads is the real one, never the bridge's «human».
  assert.equal(r.ok && r.assistant.routing.relay, false);
  assert.equal(r.ok && r.assistant.routing.shadow, true);
  assert.equal(r.ok && r.assistant.engine.triggered && 'shadow' in r.assistant.engine && r.assistant.engine.shadow, true);
  const before = await tenantSnapshot(c.s.tenantId);

  const model = new ScriptedModel([
    { calls: [
      { name: 'buscar_cliente', args: {} },
      { name: 'guardar_datos_cliente', args: { nombre: 'Ana Pérez', email: 'ana@example.com' } },
      { name: 'marcar_calificado', args: { servicio_calificado: 'Haircut', plazo_calificado: 'mañana' } },
      { name: 'agendar_cita', args: { servicio: 'Haircut', dia: day(c, 0), hora: '11:00', nombre_cliente: 'Ana', barbero: 'Ana' } },
      { name: 'reprogramar_cita', args: { dia_actual: day(c, 0), hora_actual: '10:00', nuevo_dia: day(c, 0), nueva_hora: '12:00' } },
      { name: 'cancelar_cita', args: { dia: day(c, 0), hora: '12:00', motivo: 'viaje' } },
      { name: 'escalar_a_humano', args: { reason_code: 'special_request', detail: 'prueba' } },
    ] },
  ]);
  await runDue(prodRuntime(env, model, clock, sender), clock);

  const [turn] = await turnsOf(c);
  assert.equal(turn.kind, 'shadow');
  assert.equal(turn.output_mode, 'draft');
  assert.equal(turn.status, 'drafted');
  assert.ok(Number(turn.cost_usd) > 0, 'a draft still costs model money (it is counted)');
  const steps = await stepsOf(turn.id);
  const tool = (name: string) => steps.find((s) => s.kind === 'tool_call' && s.name === name);
  for (const w of ['guardar_datos_cliente', 'marcar_calificado', 'agendar_cita', 'reprogramar_cita', 'escalar_a_humano']) {
    assert.equal(tool(w)?.payload?.simulated, true, `${w} is simulated`);
  }
  assert.equal(tool('agendar_cita')?.ok, true);
  assert.equal(tool('reprogramar_cita')?.ok, true);
  assert.equal(model.requests.length, 1);
  // The cancel rule (3.6) refuses before simulating: no previous question.
  assert.equal(tool('cancelar_cita')?.error_code, 'confirmation_required');
  // escalar_a_humano was called (simulated), so the promise check does not run on top of it.
  assert.equal(tool('handoff_promise'), undefined);
  const draft = steps.find((s) => s.name === 'draft');
  assert.equal(draft?.payload?.text, 'Listo, una persona del equipo sigue con esta conversación por aquí apenas pueda.');
  assert.equal(draft?.payload?.conversation_mode, 'bot');

  assert.deepEqual(sender.sent, []);
  assert.equal(sender.presences, 0, 'no «visto» or «escribiendo» either');
  assert.deepEqual(await tenantSnapshot(c.s.tenantId), before, 'nothing outside the turn log changed');
  assert.equal((await query<{ status: string }>(`SELECT status FROM appointments WHERE id = $1`, [existing])).rows[0].status, 'scheduled');
});

test('shadow rules that escalate for real in a live turn only record it: a late message (D1) and a failed model (D2) — no transition, no alert, no email', async () => {
  const c = await setup();
  const env = production([c.s.clientId]);
  const clock = new ManualClock(Date.now());
  await register(c, 'hola, ¿tienen cita hoy?', new Date(Date.now() - 2 * 3_600_000));
  const before = await tenantSnapshot(c.s.tenantId);
  await runDue(prodRuntime(env, new ScriptedModel([]), clock), clock);
  const [late] = await turnsOf(c);
  assert.equal(late.status, 'stale');
  const lateSteps = await stepsOf(late.id);
  assert.deepEqual(lateSteps.filter((s) => s.name === 'would_escalate').map((s) => s.payload?.reason_code), ['respuesta_tardia']);
  assert.equal(lateSteps.find((s) => s.name === 'draft')?.payload?.handoff_notice, true, 'the notice the customer would have read');
  assert.deepEqual(await tenantSnapshot(c.s.tenantId), before);

  await register(c, '¿y mañana?');
  const before2 = await tenantSnapshot(c.s.tenantId);
  await runDue(prodRuntime(env, new ScriptedModel([new ModelCallError('server', 'boom')]), clock), clock);
  const failed = (await turnsOf(c))[1];
  assert.equal(failed.status, 'failed');
  assert.deepEqual((await stepsOf(failed.id)).filter((s) => s.name === 'would_escalate').map((s) => s.payload?.reason_code), ['error_tecnico']);
  assert.deepEqual(await tenantSnapshot(c.s.tenantId), before2);
});

test('the conversation mode counts only when the turn is taken: a person already handling it → no draft; n8n escalating during the turn → the draft is kept and says so', async () => {
  const c = await setup();
  const env = production([c.s.clientId]);
  const clock = new ManualClock(Date.now());
  const r1 = await register(c, 'hola');
  const conversationId = r1.ok ? r1.conversation.id : '';
  await query(`UPDATE conversations SET mode = 'human' WHERE id = $1`, [conversationId]);
  await runDue(prodRuntime(env, new ScriptedModel([]), clock), clock);
  const [skipped] = await turnsOf(c);
  assert.equal(skipped.status, 'skipped_mode');
  assert.equal(skipped.error_code, 'not_bot');

  await query(`UPDATE conversations SET mode = 'bot' WHERE id = $1`, [conversationId]);
  await register(c, '¿atienden niños?');
  const model = new ScriptedModel([{ text: 'Eso te lo confirma el equipo.', before: async () => { await query(`UPDATE conversations SET mode = 'pending' WHERE id = $1`, [conversationId]); } }]);
  await runDue(prodRuntime(env, model, clock), clock);
  const drafted = (await turnsOf(c))[1];
  assert.equal(drafted.status, 'drafted');
  assert.equal((await stepsOf(drafted.id)).find((s) => s.name === 'draft')?.payload?.conversation_mode, 'pending');
});

test('production isolation: a shadow listing never authorizes a live reply; a client not listed drafts nothing; back to n8n stops a waiting draft', async () => {
  const c = await setup();
  const env = production([c.s.clientId]);
  const clock = new ManualClock(Date.now());
  const r = await register(c, 'hola');
  const conversationId = r.ok ? r.conversation.id : '';
  const shadowTurn = (await turnsOf(c))[0];
  // Back to n8n before the draft runs: the waiting shadow turn is not drafted.
  await query(`UPDATE client_assistant_settings SET mode = 'n8n' WHERE client_id = $1`, [c.s.clientId]);
  await runDue(prodRuntime(env, new ScriptedModel([]), clock), clock);
  assert.equal((await turnsOf(c))[0].status, 'skipped_mode');
  assert.equal((await turnsOf(c))[0].error_code, 'switch_off');

  // A forged live job without a ready connection must close without any model call or send.
  const msg = (await query<{ id: string }>(`SELECT id FROM handoff_messages WHERE conversation_id = $1 AND sender = 'user' ORDER BY created_at DESC LIMIT 1`, [conversationId])).rows[0];
  await query(`UPDATE client_assistant_settings SET mode = 'mai' WHERE client_id = $1`, [c.s.clientId]);
  const live = await enqueueInbound({ tenantId: c.s.tenantId, clientId: c.s.clientId, conversationId, messageId: msg.id, registeredAt: new Date(clock.now().getTime()), kind: 'live', outputMode: 'send' });
  assert.ok(live.ok);
  const blocked = new ScriptedModel([]);
  const sender = recordingSender();
  await runDue(prodRuntime(env, blocked, clock, sender), clock);
  const result = (await turnsOf(c)).find(t => t.id === (live.ok ? live.turnId : ''));
  assert.equal(result?.status, 'skipped_mode');
  assert.equal(result?.error_code, 'engine_unavailable');
  assert.equal(blocked.requests.length, 0);
  assert.deepEqual(sender.sent, []);
  assert.notEqual(shadowTurn.id, live.ok ? live.turnId : '');

  // Stored on shadow but not on the list: n8n answers, nothing is queued.
  const other = await setup();
  production([c.s.clientId]);
  const r2 = await registerInboundMessage({
    tenantId: other.s.tenantId, clientId: other.s.clientId, threadNamespace: WF, conversationRef: WA, sender: 'user',
    text: 'hola', contentType: 'text', contentDetail: null, externalMessageId: `wamid.${randomUUID()}`, occurredAt: new Date(), metadata: null,
  });
  assert.ok(r2.ok);
  assert.equal(r2.ok && r2.assistant.routing.shadow, undefined);
  assert.deepEqual(r2.ok && r2.assistant.engine, { triggered: false, reason: 'not_on_mai' });
  assert.equal((await turnsOf(other)).length, 0);
});

test('late: shadow uses the published grace, offers two openings and never sends or changes the appointment', async () => {
  const c = await setup();
  const env = production([c.s.clientId]);
  const { applyShadowConfig } = await import('../../src/saas/shadowConfig.js');
  await applyShadowConfig(c.s.clientId, env);
  await book(c, '10:00');
  await register(c, 'Voy tarde, ¿todavía puedo ir?');
  const at = new Date(day(c, 0) + 'T10:03:00-05:00');
  await query('UPDATE agent_turns SET first_inbound_at=$2,last_inbound_at=$2,due_at=$2 WHERE tenant_id=$1', [c.s.tenantId, at]);
  const before = await tenantSnapshot(c.s.tenantId);
  const model = new ScriptedModel([]);
  const sender = recordingSender();
  const clock = new ManualClock(at);
  await runDue(prodRuntime(env, model, clock, sender), clock);
  const [turn] = await turnsOf(c);
  assert.equal(turn.status, 'drafted');
  const steps = await stepsOf(turn.id);
  assert.equal(steps.find(s => s.name === 'late_offer')?.payload?.starts.length, 2);
  assert.match(steps.find(s => s.name === 'draft')?.payload?.text, /10:10/);
  assert.equal(model.requests.length, 0);
  assert.equal(sender.sent.length, 0);
  assert.deepEqual(await tenantSnapshot(c.s.tenantId), before);
});

test('cancel guard: shadow rejects both time formats without confirmation, including invalid and missing targets', async () => {
  const c = await setup();
  const env = production([c.s.clientId]);
  await book(c, '15:00');
  await register(c, '¿Puedo cancelar mi cita?');
  const before = await tenantSnapshot(c.s.tenantId);
  const model = new ScriptedModel([
    { calls: ['3:00 pm', '15:00', '3 p. m.', '25:00', '16:00'].map(hora => ({
      name: 'cancelar_cita', args: { dia: day(c, 0), hora },
    })) },
    { text: '¿Confirmas que cancelo tu cita del miércoles a las 3:00 p. m.?' },
  ]);
  const sender = recordingSender();
  const clock = new ManualClock(Date.now());
  await runDue(prodRuntime(env, model, clock, sender), clock);
  const [turn] = await turnsOf(c);
  assert.equal(turn.status, 'drafted');
  const calls = (await stepsOf(turn.id)).filter(s => s.name === 'cancelar_cita');
  assert.deepEqual(calls.map(s => s.error_code), [
    'confirmation_required', 'confirmation_required', 'confirmation_required', 'invalid_request', 'appointment_not_found',
  ]);
  assert.ok(calls.every(s => !s.ok && s.payload !== null && !s.payload.simulated));
  assert.deepEqual(sender.sent, []);
  assert.equal(sender.presences, 0);
  assert.deepEqual(await tenantSnapshot(c.s.tenantId), before);
});

test('cancel guard: shadow accepts a confirmed 12-hour time but never changes the appointment', async () => {
  const c = await setup();
  const env = production([c.s.clientId]);
  await book(c, '15:00');
  const question = await registerInboundMessage({
    tenantId: c.s.tenantId, clientId: c.s.clientId, threadNamespace: WF, conversationRef: WA, sender: 'bot',
    text: '¿Confirmas que cancelo tu cita del miércoles a las 15:00?', contentType: 'text', contentDetail: null,
    externalMessageId: `wamid.${randomUUID()}`, occurredAt: new Date(), metadata: null,
  });
  assert.ok(question.ok);
  await register(c, 'Sí');
  const before = await tenantSnapshot(c.s.tenantId);
  const model = new ScriptedModel([
    { calls: [{ name: 'cancelar_cita', args: { dia: day(c, 0), hora: '3:00 p. m.' } }] },
    { text: 'Cancelada.' },
  ]);
  const sender = recordingSender();
  const clock = new ManualClock(Date.now());
  await runDue(prodRuntime(env, model, clock, sender), clock);
  const [turn] = await turnsOf(c);
  assert.equal(turn.status, 'drafted');
  const step = (await stepsOf(turn.id)).find(s => s.name === 'cancelar_cita');
  assert.ok(step?.ok && step.payload?.simulated);
  assert.deepEqual(sender.sent, []);
  assert.equal(sender.presences, 0);
  assert.deepEqual(await tenantSnapshot(c.s.tenantId), before);
});

const booking = (c: ToolCtx, time = '11:00') => ({
  name: 'agendar_cita', args: { servicio: 'Haircut', dia: day(c, 0), hora: time, nombre_cliente: 'Alex', barbero: 'Ana' },
});
const list = { name: 'ver_mis_citas', args: {} };
const move = (c: ToolCtx, time: string) => ({
  name: 'reprogramar_cita', args: { dia_actual: day(c, 0), hora_actual: '10:00', nuevo_dia: day(c, 0), nueva_hora: time },
});

async function preview(c: ToolCtx, script: Script[], text = 'Soy Alex, quiero reservar Haircut para el miércoles') {
  const env = production([c.s.clientId]);
  const model = new ScriptedModel(script);
  const sender = recordingSender();
  await register(c, text);
  const before = await tenantSnapshot(c.s.tenantId);
  const clock = new ManualClock(Date.now());
  await runDue(prodRuntime(env, model, clock, sender), clock);
  const turn = (await turnsOf(c)).at(-1)!;
  assert.equal(turn.status, 'drafted');
  assert.equal(turn.reply_message_id, null);
  assert.equal(sender.presences, 0);
  assert.deepEqual(sender.sent, []);
  assert.deepEqual(await tenantSnapshot(c.s.tenantId), before);
  const steps = await stepsOf(turn.id);
  const outputs = (model.requests.at(-1)?.input ?? []).filter(i => i.type === 'function_call_output')
    .map(i => JSON.parse((i as { output: string }).output));
  return { steps, outputs, rounds: model.requests.length };
}

test('shadow: a validated booking is visible to the model, scoped to one turn and safe to retry', async () => {
  const c = await setup();
  const { steps, outputs } = await preview(c, [
    { calls: [booking(c)] }, { calls: [booking(c), list] }, { text: 'Tu cita quedó reservada.' },
  ]);
  const [first, again, read] = outputs;
  assert.equal(first.appointment.status, 'scheduled');
  assert.equal(first.appointment.day, day(c, 0));
  assert.equal(first.appointment.start_local.slice(11, 16), '11:00');
  assert.equal(first.appointment.service_name, 'Haircut');
  assert.equal(first.appointment.staff_name, 'Ana');
  assert.equal(first.appointment.duration_min, 60);
  assert.deepEqual(again, first);
  assert.equal(first.nota, undefined);
  assert.equal(read.appointments.length, 1);
  assert.equal(read.appointments[0].id, first.appointment.id);
  assert.equal(read.appointments[0].time, '11:00');
  assert.equal(steps.find(s => s.name === 'escalar_a_humano'), undefined);
  assert.equal(steps.find(s => s.name === 'agendar_cita')?.payload?.simulated, true);
  const next = await preview(c, [{ calls: [list] }, { text: 'No encuentro citas.' }], '¿Qué citas tengo?');
  assert.deepEqual(next.outputs[0].appointments, []);
});

test('shadow: reusing a message for a different time produces a conflict and just one report action', async () => {
  const c = await setup();
  const { outputs, steps } = await preview(c, [
    { calls: [booking(c), booking(c, '12:00'), list] }, { text: 'La cita sigue a las once.' },
  ]);
  assert.equal(outputs[1].error.code, 'conflict_idempotency');
  assert.deepEqual(outputs[2].appointments.map((a: { time: string }) => a.time), ['11:00']);
  assert.deepEqual(engineSide(steps).actions.map(a => a.kind), ['book']);
});

test('shadow: occupied, off-grid, and invalid professional never produce a booking', async () => {
  const c = await setup();
  const id = await book(c, '10:00');
  const { outputs, steps } = await preview(c, [
    { calls: [booking(c, '10:00'), booking(c, '11:15'),
      { name: 'agendar_cita', args: { ...booking(c).args, barbero: 'Inexistente' } },
      list] },
    { text: '¿Te sirve otro horario?' },
  ]);
  assert.deepEqual(outputs.slice(0, 3).map(o => o.error.code), ['unavailable', 'unavailable', 'staff_not_found']);
  assert.deepEqual(engineSide(steps).actions, []);
  assert.equal(outputs[0].alternatives.after.time, '11:00');
  assert.equal(outputs[1].alternatives.on_grid, false);
  assert.deepEqual(outputs[3].appointments.map((a: { id: string }) => a.id), [id]);
  assert.equal(steps.filter(s => s.name === 'agendar_cita' && !s.ok && s.payload?.simulated).length, 3);
});

test('shadow: moving an appointment excludes its own block, keeps its duration and replaces the old time', async () => {
  const c = await setup();
  const id = await book(c, '10:00');
  await book(c, '12:00');
  const { outputs } = await preview(c, [
    { calls: [move(c, '12:00'), move(c, '10:30'), list] }, { text: 'Quedó a las diez y media.' },
  ]);
  const [blocked, moved, read] = outputs;
  assert.equal(blocked.error.code, 'unavailable');
  assert.equal(moved.appointment.id, id);
  assert.equal(moved.appointment.staff_name, 'Ana');
  assert.equal(moved.appointment.duration_min, 60);
  assert.equal(moved.appointment.start_local.slice(11, 16), '10:30');
  assert.deepEqual(read.appointments.map((a: { time: string }) => a.time), ['10:30', '12:00']);
});

test('shadow: a policy question cannot cancel, a confirmed appointment disappears only from this turn', async () => {
  const c = await setup();
  const id = await book(c, '10:00');
  const cancel = { name: 'cancelar_cita', args: { dia: day(c, 0), hora: '10:00' } };
  const question = '¿Confirmas que cancelo tu cita de Haircut del miércoles a las 10:00 a. m.?';
  const refused = await preview(c, [{ calls: [cancel] }, { text: question }], '¿Cuánto cuesta cancelar?');
  assert.equal(refused.outputs[0].error.code, 'confirmation_required');
  const registered = await registerInboundMessage({
    tenantId: c.s.tenantId, clientId: c.s.clientId, threadNamespace: WF, conversationRef: WA, sender: 'bot',
    text: question, contentType: 'text', contentDetail: null, externalMessageId: `wamid.${randomUUID()}`, occurredAt: new Date(), metadata: null,
  });
  assert.ok(registered.ok);
  const { steps, rounds } = await preview(c, [], 'Sí');
  assert.equal(rounds, 0);
  const read = steps.find(s => s.name === 'ver_mis_citas')!;
  const write = steps.find(s => s.name === 'cancelar_cita')!;
  const result = JSON.parse(write.payload!.output);
  assert.equal(result.appointment.id, id);
  assert.equal(result.appointment.status, 'cancelled');
  assert.match(steps.find(s => s.name === 'draft')?.payload?.text, /¿Te gustaría reagendar tu Haircut para otro momento\?$/);
  // The direct path ends after the write. Check the preview list independently.
  const agenda = new ShadowAgenda({ tenantId: c.s.tenantId, clientId: c.s.clientId, workflowRef: WF }, () => new Date());
  const listed = { ok: true as const, body: JSON.parse(read.payload!.output) };
  assert.ok((await agenda.change('cancel', cancel.args, listed)).ok);
  assert.deepEqual(agenda.active(listed).body.appointments, []);
});

test('shadow: a requested handoff ends the turn before more calls and drafts the configured notice', async () => {
  const c = await setup();
  const { steps, rounds } = await preview(c, [
    { calls: [{ name: 'escalar_a_humano', args: { reason_code: 'persona_solicitada' } }, booking(c)] },
  ], 'Quiero hablar con una persona');
  assert.deepEqual(engineSide(steps).actions.map(a => a.kind), ['escalate']);
  assert.equal(rounds, 1);
  assert.equal(steps.find(s => s.name === 'agendar_cita'), undefined);
  assert.equal(steps.find(s => s.name === 'escalar_a_humano')?.payload?.simulated, true);
  assert.match(steps.find(s => s.name === 'draft')?.payload?.text, /persona del equipo/);
});

test('shadow refuses a fabricated attendee without counting a booking or a handoff', async () => {
  const c = await setup();
  const { steps, rounds } = await preview(c, [
    { calls: [booking(c), { name: 'escalar_a_humano', args: {} }] },
  ], 'Sí, quiero Haircut a las once');
  assert.equal(rounds, 1);
  assert.equal(steps.find(s => s.name === 'agendar_cita')?.error_code, 'booking_name_required');
  assert.match(engineSide(steps).reply ?? '', /nombre/i);
  assert.deepEqual(engineSide(steps).actions, []);
});

test('shadow: blank name stops before the simulated write and asks the customer directly', async () => {
  const c = await setup();
  const { steps } = await preview(c, [{ calls: [
    { name: 'agendar_cita', args: { ...booking(c).args, nombre_cliente: ' ' } },
  ] }], 'Quisiera reservar Haircut para mañana');
  assert.equal(steps.find(s => s.name === 'agendar_cita')?.error_code, 'booking_name_required');
  assert.deepEqual(engineSide(steps).actions, []);
  assert.match(engineSide(steps).reply ?? '', /nombre/i);
});

test('shadow: even after a yes, the profile alone is insufficient. The next reply supplies the attendee', async () => {
  const c = await setup();
  await register(c, 'Quiero Haircut');
  const first = await preview(c, [{ calls: [booking(c)] }], 'sí, a las once');
  assert.equal(first.steps.find(s => s.name === 'agendar_cita')?.error_code, 'booking_name_required');
  const question = engineSide(first.steps).reply;
  assert.ok(question);
  const r = await registerInboundMessage({
    tenantId: c.s.tenantId, clientId: c.s.clientId, threadNamespace: WF, conversationRef: WA, sender: 'bot',
    text: question, contentType: 'text', contentDetail: null, externalMessageId: 'wamid.' + randomUUID(), occurredAt: new Date(), metadata: null,
  });
  assert.ok(r.ok);
  const second = await preview(c, [{ calls: [booking(c), list] }, { text: 'Agendada.' }], 'Álex');
  assert.equal(second.outputs[1].appointments[0].contact.name, 'Álex');
  assert.deepEqual(engineSide(second.steps).actions.map(a => a.kind), ['book']);
});

test('shadow: a model-supplied service cannot create a simulated appointment or handoff', async () => {
  const c = await setup();
  const { steps, rounds } = await preview(c, [
    { calls: [booking(c), { name: 'escalar_a_humano', args: {} }] },
  ], 'Soy Alex. Quiero una cita mañana a las once');
  assert.equal(rounds, 1);
  assert.equal(steps.find(s => s.name === 'agendar_cita')?.error_code, 'booking_service_required');
  assert.deepEqual(engineSide(steps).actions, []);
  assert.match(engineSide(steps).reply ?? '', /\* Haircut \| 60 min \| \$30/);
});
