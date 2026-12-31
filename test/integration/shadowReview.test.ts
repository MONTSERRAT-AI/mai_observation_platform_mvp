import './utcProcess.js';
import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { query } from '../../src/db/client.js';
import { GALLERY_V1_PAYLOAD } from '../../src/agentProfile/galleryV1.js';
import { publishDraft, saveDraft } from '../../src/agentProfile/versions.js';
import { registerInboundMessage } from '../../src/messaging/register.js';
import { engineClientIds, engineShadowClientIds } from '../../src/assistant/mode.js';
import { ManualClock } from '../../src/engine/clock.js';
import { EngineRuntime } from '../../src/engine/runtime.js';
import { EngineAgent } from '../../src/engine/engineAgent.js';
import { engineEscalationMailer } from '../../src/engine/escalate.js';
import type { ModelProvider, ModelRequest, ModelResponse } from '../../src/engine/provider.js';
import { createAppointmentTool } from '../../src/tools/index.js';
import { listShadowTurns } from '../../src/shadow/review.js';
import { runShadowSummaryOnce } from '../../src/shadow/dailySummary.js';
import type { sendAlertEmail } from '../../src/alerts/mailer.js';
import { cleanupTenant, closeDb } from './fixtures.js';
import { day, setupTools, WF, type ToolCtx } from './toolsContractHarness.js';

/**
 * saas-S — THE REVIEW against PostgreSQL: shadow turns drafted by the real runtime (production
 * rules), n8n's side written the way n8n writes it (bot messages through the registration, bookings
 * through the shared tool as «n8n», escalations as workflow transitions), the flags computed from
 * both, and the daily summary sent once, to the MAI team only.
 */

const VARS = ['MAI_ENV', 'RAILWAY_ENVIRONMENT_NAME', 'MAI_ENGINE_TEST_CLIENT_IDS', 'MAI_ENGINE_SHADOW_CLIENT_IDS'] as const;
const saved = Object.fromEntries(VARS.map((k) => [k, process.env[k]]));
const tenants: string[] = [];
const ACTOR = { userId: null, name: 'script:test' };

after(async () => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  await query(`DELETE FROM ops_alert_recipients WHERE email LIKE '%@shadow-review.test'`);
  for (const t of tenants) await cleanupTenant(t);
  await closeDb();
});

class ScriptedModel implements ModelProvider {
  readonly id = 'openai' as const;
  readonly model = 'gpt-5.6-luna';
  constructor(private readonly script: Array<{ text?: string; calls?: Array<{ name: string; args: Record<string, unknown> }> }>) {}
  async respond(_req: ModelRequest): Promise<ModelResponse> {
    const next = this.script.shift();
    if (!next) throw new Error('the script ran out');
    const calls = (next.calls ?? []).map((x, i) => ({ callId: `call_${i}`, name: x.name, arguments: JSON.stringify(x.args) }));
    return { items: calls.map((x) => ({ type: 'function_call', call_id: x.callId, name: x.name, arguments: x.arguments })), text: next.text ?? null,
      toolCalls: calls, usage: { input: 1000, cached: 0, output: 50, reasoning: 0 }, requestId: 'r', retries: 0 };
  }
}

async function setup(): Promise<{ c: ToolCtx; env: NodeJS.ProcessEnv }> {
  const c = await setupTools({ crm: true });
  tenants.push(c.s.tenantId);
  assert.ok((await saveDraft({ tenantId: c.s.tenantId, clientId: c.s.clientId, payload: GALLERY_V1_PAYLOAD, actor: ACTOR })).ok);
  assert.ok((await publishDraft({ tenantId: c.s.tenantId, clientId: c.s.clientId, actor: ACTOR })).ok);
  await query(`INSERT INTO client_assistant_settings (tenant_id, client_id, mode) VALUES ($1, $2, 'shadow')`, [c.s.tenantId, c.s.clientId]);
  for (const k of VARS) delete process.env[k];
  process.env.RAILWAY_ENVIRONMENT_NAME = 'production';
  process.env.MAI_ENGINE_SHADOW_CLIENT_IDS = c.s.clientId;
  return { c, env: { RAILWAY_ENVIRONMENT_NAME: 'production', MAI_ENGINE_SHADOW_CLIENT_IDS: c.s.clientId } as NodeJS.ProcessEnv };
}

const push = (c: ToolCtx, ref: string, sender: 'user' | 'bot', text: string) => registerInboundMessage({
  tenantId: c.s.tenantId, clientId: c.s.clientId, threadNamespace: WF, conversationRef: ref, sender, text, contentType: 'text', contentDetail: null,
  externalMessageId: `wamid.${randomUUID()}`, occurredAt: new Date(), metadata: null,
});

async function draft(c: ToolCtx, env: NodeJS.ProcessEnv, script: ConstructorParameters<typeof ScriptedModel>[0]) {
  const clock = new ManualClock(Date.now());
  const rt = new EngineRuntime({ clock, agent: new EngineAgent({ provider: new ScriptedModel(script), sendEmail: engineEscalationMailer }), sender: null,
    sendEmail: engineEscalationMailer, clientIds: () => engineClientIds(env), shadowClientIds: () => engineShadowClientIds(env), env, sweepMs: 0 });
  clock.advance(8_000);
  await rt.tick();
  await rt.drain();
}

test('the review pairs each draft with what n8n did, and flags the differences', async () => {
  const { c, env } = await setup();

  // 1. MAI would book; n8n only replied.
  const a = '573001110101';
  assert.ok((await push(c, a, 'user', 'Soy Ana, quiero cita de Haircut a las 11')).ok);
  await draft(c, env, [{ calls: [{ name: 'agendar_cita', args: { servicio: 'Haircut', dia: day(c, 0), hora: '11:00', nombre_cliente: 'Ana', barbero: 'Ana' } }] }, { text: 'Listo, quedó a las 11.' }]);
  assert.ok((await push(c, a, 'bot', '¿Me confirmas tu nombre?')).ok);

  // 2. n8n booked and escalated; MAI only replied.
  const b = '573001110102';
  const pb = await push(c, b, 'user', 'agéndame a las 12 y quiero hablar con alguien');
  assert.ok(pb.ok);
  await draft(c, env, [{ text: '¿Para qué servicio?' }]);
  const booked = await createAppointmentTool({ tenantId: c.s.tenantId, clientId: c.s.clientId, workflowRef: WF }, {
    idempotencyKey: `n8n-${randomUUID()}`,
    body: { site_id: c.s.siteId, service: 'Haircut', day: day(c, 0), time: '12:00', staff: 'Ana', channel: 'whatsapp', channel_user_id: b, conversation_ref: b, customer_name: 'Beto' },
  });
  assert.ok(booked.ok, JSON.stringify(booked.body));
  await query(`INSERT INTO conversation_mode_transitions (tenant_id, conversation_id, from_mode, to_mode, source, reason_code) VALUES ($1, $2, 'bot', 'pending', 'workflow', 'special_request')`,
    [c.s.tenantId, pb.ok ? pb.conversation.id : null]);
  assert.ok((await push(c, b, 'bot', 'Listo, te agendé.')).ok);

  // 3. A customer known only by BSUID.
  assert.ok((await push(c, 'CO.9876543210987654', 'user', 'hola')).ok);
  await draft(c, env, [{ text: '¡Hola! ¿En qué te ayudo?' }]);

  const turns = await listShadowTurns({ tenantId: c.s.tenantId, clientId: c.s.clientId, from: new Date(Date.now() - 3_600_000), to: new Date(Date.now() + 3_600_000) });
  assert.equal(turns.length, 3);
  const byText = (t: string) => turns.find((x) => x.customerText === t)!;

  const one = byText('Soy Ana, quiero cita de Haircut a las 11');
  assert.equal(one.status, 'drafted');
  assert.equal(one.engineReply, 'Listo, quedó a las 11.');
  assert.deepEqual(one.engineActions.map((x) => x.kind), ['book']);
  assert.equal(one.n8nReply, '¿Me confirmas tu nombre?');
  assert.deepEqual(one.n8nActions, []);
  assert.deepEqual(one.flags, ['engine_writes_n8n_not']);
  assert.ok(one.costUsd > 0);

  const two = byText('agéndame a las 12 y quiero hablar con alguien');
  assert.equal(two.n8nReply, 'Listo, te agendé.');
  assert.deepEqual(two.n8nActions, ['book', 'escalate']);
  assert.deepEqual(two.flags, ['n8n_writes_engine_not', 'n8n_escalates_engine_not']);

  assert.deepEqual(byText('hola').flags, ['bsuid']);
});

test('the daily summary goes once, to the MAI team only, with counts and no customer text', async () => {
  const { c, env } = await setup();
  assert.ok((await push(c, '573001110201', 'user', 'TEXTO PRIVADO DEL CLIENTE')).ok);
  await draft(c, env, [{ text: 'Respuesta' }]);
  await query(`INSERT INTO ops_alert_recipients (scope, email) VALUES ('mai_team', 'equipo@shadow-review.test') ON CONFLICT DO NOTHING`);
  await query(`INSERT INTO ops_alert_recipients (scope, tenant_id, client_id, email) VALUES ('client', $1, $2, 'dueno@shadow-review.test') ON CONFLICT DO NOTHING`, [c.s.tenantId, c.s.clientId]);
  await query(`DELETE FROM ops_heartbeats WHERE name = 'shadow_summary'`);

  // «Tomorrow» at 08:00 Bogotá (13:00 UTC): the summary of today.
  const now = new Date();
  const tomorrow = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 13, 0, 0));
  if (now.getUTCHours() < 5) tomorrow.setUTCDate(tomorrow.getUTCDate() - 1); // before midnight Bogotá, «today» is the previous UTC day
  const sent: Array<{ email: Parameters<typeof sendAlertEmail>[0]; target: Parameters<typeof sendAlertEmail>[1] }> = [];
  const send: typeof sendAlertEmail = async (email, target) => { sent.push({ email, target }); return { ok: true, id: 'x', recipients: target.to.length }; };

  const mailEnv = { ...env, MAI_PUBLIC_URL: 'https://mai.example.test' } as NodeJS.ProcessEnv;
  const early = await runShadowSummaryOnce({ now: new Date(tomorrow.getTime() - 3 * 3_600_000), env: mailEnv, send });
  assert.deepEqual(early, { sent: false, reason: 'too_early' });
  const r = await runShadowSummaryOnce({ now: tomorrow, env: mailEnv, send });
  assert.equal(r.sent, true, JSON.stringify(r));
  assert.equal(sent.length, 1);
  assert.equal(sent[0].target.audience, 'mai_team');
  assert.ok(sent[0].target.to.includes('equipo@shadow-review.test'));
  assert.ok(!sent[0].target.to.includes('dueno@shadow-review.test'), 'never a client recipient');
  assert.ok(sent[0].email.text.includes(`https://mai.example.test/sombra?cliente=${c.s.clientId}&dia=`), 'the link to the review page');
  assert.ok(!sent[0].email.text.includes('TEXTO PRIVADO') && !sent[0].email.html.includes('TEXTO PRIVADO'));
  assert.deepEqual(await runShadowSummaryOnce({ now: tomorrow, env: mailEnv, send }), { sent: false, reason: 'already_sent' });
  assert.equal(sent.length, 1);
});

test('Gallery\'s shadow configuration: only for a shadow-listed client, published on núcleo@2 + barbería@2, idempotent, and a shadow turn drafts with it', async () => {
  const { applyShadowConfig, planShadowConfig, ShadowConfigRefused } = await import('../../src/saas/shadowConfig.js');
  const { c, env } = await setup();
  await assert.rejects(planShadowConfig(c.s.clientId, { RAILWAY_ENVIRONMENT_NAME: 'production' }), ShadowConfigRefused);
  const r = await applyShadowConfig(c.s.clientId, env);
  assert.equal(r.plan.action, 'publish');
  assert.ok(r.versionNo && r.versionNo >= 2);
  const v = (await query<{ core_version: string; pack_version: string; payload: Record<string, unknown> }>(
    `SELECT core_version, pack_version, payload FROM agent_profile_versions WHERE tenant_id = $1 AND client_id = $2 AND status = 'published'`, [c.s.tenantId, c.s.clientId])).rows[0];
  assert.deepEqual([v.core_version, v.pack_version, v.payload.address_form, v.payload.confirm_before_booking], ['core@2', 'barberia@2', 'tu', false]);
  assert.equal(v.payload.late_grace_minutes, 10);
  assert.equal((await applyShadowConfig(c.s.clientId, env)).plan.action, 'unchanged');

  assert.ok((await push(c, '573001110301', 'user', 'hola')).ok);
  await draft(c, env, [{ text: '¡Hola! Soy Nick.' }]);
  const t = (await query<{ status: string; core_version: string; pack_version: string }>(
    `SELECT status, core_version, pack_version FROM agent_turns WHERE tenant_id = $1 AND kind = 'shadow' ORDER BY created_at DESC LIMIT 1`, [c.s.tenantId])).rows[0];
  assert.deepEqual([t.status, t.core_version, t.pack_version], ['drafted', 'core@2', 'barberia@2']);
});
