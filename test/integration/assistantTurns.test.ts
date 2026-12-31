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
import { appendStep, createTurn } from '../../src/agentTurns/repository.js';
import {
  conversationLabel, countConversationTurns, engineClientStates, getTurnDetail, listTurns, OUTCOME_FILTERS, resolveRange, summarizeTurns,
  type OutcomeFilter, type TurnFilters,
} from '../../src/agentTurns/view.js';
import { buildTimeline } from '../../src/agentTurns/timeline.js';
import { listEngineAiUsageRows } from '../../src/db/repositories/engineUsage.js';
import { listAiUsageRows } from '../../src/db/repositories/llmUsage.js';
import { cleanupTenant, closeDb } from './fixtures.js';
import { day, setupTools, WF, type ToolCtx } from './toolsContractHarness.js';

/**
 * saas-5a — «Turnos del asistente» against PostgreSQL: the list, every filter (and that the SQL
 * outcome predicates agree with the words the page shows), the summary, keyset pages, the
 * conversation filter, tenant + client isolation, the detail of a turn drafted by the REAL runtime,
 * the Inbox count, the rail's per-client state, and the engine's rows in «Costos de IA» (shadow only
 * for the agency).
 */

const VARS = ['MAI_ENV', 'RAILWAY_ENVIRONMENT_NAME', 'MAI_ENGINE_TEST_CLIENT_IDS', 'MAI_ENGINE_SHADOW_CLIENT_IDS'] as const;
const saved = Object.fromEntries(VARS.map((k) => [k, process.env[k]]));
const tenants: string[] = [];
const ACTOR = { userId: null, name: 'script:test' };
const TZ = 'America/Bogota';

after(async () => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  for (const t of tenants) await cleanupTenant(t);
  await closeDb();
});

const push = (c: ToolCtx, ref: string, sender: 'user' | 'bot', text: string) => registerInboundMessage({
  tenantId: c.s.tenantId, clientId: c.s.clientId, threadNamespace: WF, conversationRef: ref, sender, text, contentType: 'text', contentDetail: null,
  externalMessageId: `wamid.${randomUUID()}`, occurredAt: new Date(), metadata: null,
});

async function inbound(c: ToolCtx, ref: string, text: string): Promise<{ conversationId: string; messageId: string }> {
  const r = await push(c, ref, 'user', text);
  assert.ok(r.ok);
  return { conversationId: r.conversation.id, messageId: r.message.id };
}

interface Seed {
  conv: { conversationId: string; messageId: string };
  kind?: 'live' | 'shadow';
  status: string;
  errorCode?: string | null;
  fromLastMs?: number;
  cost?: number;
  ageSec: number;
  steps?: Array<{ kind: 'model_call' | 'tool_call' | 'send' | 'error'; name: string; ok?: boolean; errorCode?: string | null; payload?: Record<string, unknown> }>;
}

async function seed(c: ToolCtx, s: Seed): Promise<string> {
  const at = new Date(Date.now() - s.ageSec * 1000);
  const { id } = await createTurn({ tenantId: c.s.tenantId, clientId: c.s.clientId, conversationId: s.conv.conversationId, dueAt: at, firstInboundAt: at, lastInboundAt: at,
    inboundMessageIds: [s.conv.messageId] });
  await query(
    `UPDATE agent_turns SET kind = $2, status = $3, error_code = $4, timings = $5::jsonb, cost_usd = $6, created_at = $7, finished_at = $7, output_mode = $8 WHERE id = $1`,
    [id, s.kind ?? 'live', s.status, s.errorCode ?? null, JSON.stringify(s.fromLastMs === undefined ? {} : { from_last_inbound_ms: s.fromLastMs }), s.cost ?? 0, at,
      s.kind === 'shadow' ? 'draft' : 'send']);
  let seq = 0;
  for (const st of s.steps ?? []) {
    await appendStep({ tenantId: c.s.tenantId, clientId: c.s.clientId, turnId: id, seq: seq++, kind: st.kind, name: st.name, startedAt: at, durationMs: 100, ok: st.ok ?? true,
      errorCode: st.errorCode ?? null, payload: st.payload ?? null });
  }
  return id;
}

test('list, filters, summary, pages and isolation — and the SQL outcome rules agree with the words', async () => {
  const c = await setupTools({ crm: true });
  tenants.push(c.s.tenantId);
  const a = await inbound(c, '573001110201', 'hola, ¿tienen cupo?');
  const b = await inbound(c, '573001110202', 'quiero cancelar');
  const tz = TZ;
  const range = resolveRange({}, tz, new Date());

  const ids = {
    sent: await seed(c, { conv: a, status: 'sent', fromLastMs: 5000, cost: 0.002, ageSec: 10, steps: [{ kind: 'send', name: 'whatsapp.send', payload: { text: 'Sí, a las 5' } }] }),
    escalated: await seed(c, { conv: a, status: 'escalated', fromLastMs: 3000, ageSec: 20, steps: [{ kind: 'tool_call', name: 'escalar_a_humano', payload: { arguments: '{"reason_code":"queja"}', output: '{}' } }] }),
    failed: await seed(c, { conv: a, status: 'failed', errorCode: 'turn_timeout', fromLastMs: 120_000, cost: 0.01, ageSec: 30 }),
    slow: await seed(c, { conv: a, status: 'sent', fromLastMs: 45_000, ageSec: 40 }),
    superseded: await seed(c, { conv: a, status: 'superseded', ageSec: 50 }),
    skipped: await seed(c, { conv: a, status: 'skipped_mode', errorCode: 'not_bot', ageSec: 60 }),
    shadowEsc: await seed(c, { conv: a, kind: 'shadow', status: 'drafted', fromLastMs: 4000, cost: 0.003, ageSec: 70,
      steps: [{ kind: 'tool_call', name: 'escalar_a_humano', payload: { arguments: '{"reason_code":"persona_solicitada"}', simulated: true } }, { kind: 'send', name: 'draft', payload: { mode: 'draft', text: 'Borrador' } }] }),
    shadowFailed: await seed(c, { conv: a, kind: 'shadow', status: 'failed', errorCode: 'model_rate_limited', ageSec: 80 }),
    noticeFailed: await seed(c, { conv: a, status: 'escalated', errorCode: 'handoff_notice_failed', ageSec: 90,
      steps: [{ kind: 'tool_call', name: 'escalar_a_humano', payload: { arguments: '{}' } }, { kind: 'send', name: 'whatsapp.send', ok: false, errorCode: 'outside_window', payload: { text: 'x', handoff_notice: true } }] }),
    otherConv: await seed(c, { conv: b, status: 'sent', fromLastMs: 2000, ageSec: 100 }),
  };
  // Outside the range (yesterday, before today's local midnight): never listed.
  const old = await seed(c, { conv: b, status: 'sent', ageSec: Math.ceil((Date.now() - range.from.getTime()) / 1000) + 3600 });

  const base: TurnFilters = { tenantId: c.s.tenantId, clientId: c.s.clientId, from: range.from, to: range.to };
  const all = await listTurns(base);
  assert.deepEqual(all.rows.map((r) => r.id), Object.values(ids), 'newest first, today only');
  assert.ok(!all.rows.some((r) => r.id === old));
  const first = all.rows[0];
  assert.equal(first.customerText, 'hola, ¿tienen cupo?');
  assert.equal(first.outcome.label, 'Respondió');
  assert.equal(first.replyText, null, 'no reply message linked and no draft: nothing invented');
  assert.equal(all.rows.find((r) => r.id === ids.shadowEsc)?.replyText, 'Borrador');
  assert.equal(all.rows.find((r) => r.id === ids.escalated)?.outcome.reason, 'Queja');

  // Each SQL filter selects exactly the turns whose words say so.
  const flags: Record<OutcomeFilter, (r: (typeof all.rows)[number]) => boolean> = {
    fallidos: (r) => r.outcome.failed, lentos: (r) => r.slow, persona: (r) => r.outcome.handedOver, sin_respuesta: (r) => r.outcome.notAnswered,
  };
  for (const f of OUTCOME_FILTERS) {
    const got = (await listTurns({ ...base, outcome: f })).rows.map((r) => r.id).sort();
    const want = all.rows.filter(flags[f]).map((r) => r.id).sort();
    assert.deepEqual(got, want, f);
    assert.ok(got.length > 0, `${f} has cases in this seed`);
  }
  assert.deepEqual((await listTurns({ ...base, outcome: 'persona' })).rows.map((r) => r.id).sort(), [ids.escalated, ids.failed, ids.noticeFailed, ids.shadowEsc].sort());
  assert.deepEqual((await listTurns({ ...base, outcome: 'fallidos' })).rows.map((r) => r.id).sort(), [ids.failed, ids.shadowFailed, ids.noticeFailed].sort());
  assert.deepEqual((await listTurns({ ...base, outcome: 'lentos' })).rows.map((r) => r.id).sort(), [ids.failed, ids.slow].sort());

  const sum = await summarizeTurns(base);
  assert.deepEqual({ turns: sum.turns, answered: sum.answered, drafted: sum.drafted, handedOver: sum.handedOver, failed: sum.failed, slow: sum.slow, notAnswered: sum.notAnswered, live: sum.live, shadow: sum.shadow },
    { turns: 10, answered: 3, drafted: 1, handedOver: 4, failed: 3, slow: 2, notAnswered: 2, live: 8, shadow: 2 });
  assert.equal(sum.costUsd, 0.015);

  assert.deepEqual((await listTurns({ ...base, kind: 'sombra' })).rows.map((r) => r.id), [ids.shadowEsc, ids.shadowFailed]);
  assert.equal((await listTurns({ ...base, kind: 'real' })).rows.length, 8);
  assert.deepEqual((await listTurns({ ...base, conversationId: b.conversationId })).rows.map((r) => r.id), [ids.otherConv]);

  // Keyset pages: every turn once, in order.
  const seen: string[] = [];
  let cursor: string | null = null;
  do {
    const page: Awaited<ReturnType<typeof listTurns>> = await listTurns({ ...base, limit: 3, cursor });
    seen.push(...page.rows.map((r) => r.id));
    cursor = page.nextCursor;
  } while (cursor);
  assert.deepEqual(seen, Object.values(ids));

  // Isolation: another client of the same tenant, and another tenant, see nothing.
  assert.equal((await listTurns({ ...base, clientId: c.s.otherClientId })).rows.length, 0);
  assert.equal(await getTurnDetail(c.s.tenantId, c.s.otherClientId, ids.sent), null);
  assert.equal(await getTurnDetail(randomUUID(), c.s.clientId, ids.sent), null);
  assert.equal(await getTurnDetail(c.s.tenantId, c.s.clientId, 'not-a-uuid'), null);
  assert.equal(await conversationLabel(c.s.tenantId, c.s.otherClientId, a.conversationId), null);
  assert.equal((await conversationLabel(c.s.tenantId, c.s.clientId, a.conversationId))?.ref, '573001110201');

  // The Inbox count and the rail's state.
  assert.equal(await countConversationTurns(c.s.tenantId, c.s.clientId, b.conversationId), 2);
  assert.equal(await countConversationTurns(c.s.tenantId, c.s.otherClientId, b.conversationId), 0);
  const states = await engineClientStates(c.s.tenantId);
  assert.deepEqual(states[c.s.clientId], { mode: 'n8n', hasTurns: true });
  assert.deepEqual(states[c.s.otherClientId], { mode: 'n8n', hasTurns: false });

  // Detail of the failed send.
  const d = await getTurnDetail(c.s.tenantId, c.s.clientId, ids.noticeFailed);
  assert.ok(d);
  assert.equal(d.inbound.length, 1);
  assert.equal(d.inbound[0].text, 'hola, ¿tienen cupo?');
  assert.equal(d.steps.length, 2);
  const tl = buildTimeline(d);
  assert.ok(tl.some((i) => i.title === 'El aviso de que sigue una persona no se pudo enviar' && i.mark === 'fail'));
  assert.ok(tl.some((i) => i.body?.kind === 'error' && i.body.plain.startsWith('Pasaron más de 24 horas')));
});

// ── The real runtime: a shadow draft, its detail, and its cost ──────────────────────

class ScriptedModel implements ModelProvider {
  readonly id = 'openai' as const;
  readonly model = 'gpt-5.6-luna';
  constructor(private readonly script: Array<{ text?: string; calls?: Array<{ name: string; args: Record<string, unknown> }> }>) {}
  async respond(_req: ModelRequest): Promise<ModelResponse> {
    const next = this.script.shift();
    if (!next) throw new Error('the script ran out');
    const calls = (next.calls ?? []).map((x, i) => ({ callId: `call_${i}`, name: x.name, arguments: JSON.stringify(x.args) }));
    return { items: calls.map((x) => ({ type: 'function_call', call_id: x.callId, name: x.name, arguments: x.arguments })), text: next.text ?? null,
      toolCalls: calls, usage: { input: 1000, cached: 0, output: 50, reasoning: 0 }, requestId: 'req_test', retries: 0 };
  }
}

test('a shadow turn drafted by the real runtime: its timeline, and its cost counted for the agency only', async () => {
  const c = await setupTools({ crm: true });
  tenants.push(c.s.tenantId);
  assert.ok((await saveDraft({ tenantId: c.s.tenantId, clientId: c.s.clientId, payload: GALLERY_V1_PAYLOAD, actor: ACTOR })).ok);
  assert.ok((await publishDraft({ tenantId: c.s.tenantId, clientId: c.s.clientId, actor: ACTOR })).ok);
  await query(`INSERT INTO client_assistant_settings (tenant_id, client_id, mode) VALUES ($1, $2, 'shadow')`, [c.s.tenantId, c.s.clientId]);
  for (const k of VARS) delete process.env[k];
  process.env.RAILWAY_ENVIRONMENT_NAME = 'production';
  process.env.MAI_ENGINE_SHADOW_CLIENT_IDS = c.s.clientId;
  const env = { RAILWAY_ENVIRONMENT_NAME: 'production', MAI_ENGINE_SHADOW_CLIENT_IDS: c.s.clientId } as NodeJS.ProcessEnv;

  assert.ok((await push(c, '573001110301', 'user', '¿hay cupo para Haircut hoy a las 11?')).ok);
  const clock = new ManualClock(Date.now());
  const script = [{ calls: [{ name: 'ver_disponibilidad', args: { servicio: 'Haircut', fecha_desde: day(c, 0), fecha_hasta: day(c, 0) } }] }, { text: 'Sí, a las 11 hay cupo.' }];
  const rt = new EngineRuntime({ clock, agent: new EngineAgent({ provider: new ScriptedModel(script), sendEmail: engineEscalationMailer }), sender: null,
    sendEmail: engineEscalationMailer, clientIds: () => engineClientIds(env), shadowClientIds: () => engineShadowClientIds(env), env, sweepMs: 0 });
  clock.advance(8_000);
  await rt.tick();
  await rt.drain();

  const range = resolveRange({}, TZ, new Date());
  const list = await listTurns({ tenantId: c.s.tenantId, clientId: c.s.clientId, from: range.from, to: range.to });
  assert.equal(list.rows.length, 1);
  const row = list.rows[0];
  assert.equal(row.kind, 'shadow');
  assert.equal(row.outcome.label, 'Borrador (sombra)');
  assert.equal(row.replyText, 'Sí, a las 11 hay cupo.');
  assert.equal(row.model, 'gpt-5.6-luna');
  assert.equal(row.coreVersion, 'core@1');
  assert.ok(row.configVersionNo && row.configVersionNo >= 1);
  assert.ok(row.costUsd > 0);

  const d = await getTurnDetail(c.s.tenantId, c.s.clientId, row.id);
  assert.ok(d);
  const titles = buildTimeline(d).map((i) => i.title);
  assert.equal(titles[0], 'El cliente escribió');
  assert.ok(titles.includes('El asistente pensó (ronda 1)'));
  assert.ok(titles.includes('Consultó la disponibilidad'));
  assert.ok(titles.includes('El asistente pensó (ronda 2)'));
  assert.equal(titles.at(-1), 'Borrador (sombra)');
  assert.ok(d.steps.some((s) => s.kind === 'model_call' && s.requestId === 'req_test'));

  // Costs: the shadow row appears for the agency (includeShadow) and never in the owner's view.
  const p = { tenantId: c.s.tenantId, from: range.from, to: range.to, timeZone: TZ };
  assert.equal((await listEngineAiUsageRows({ ...p, clientId: c.s.clientId })).length, 0, "owner's view: live only");
  const agency = await listEngineAiUsageRows({ ...p, includeShadow: true });
  assert.equal(agency.length, 1);
  assert.equal(agency[0].n8n_workflow_id, `mai-engine-shadow:${c.s.clientId}`);
  assert.equal(agency[0].workflow_name, 'Asistente de MAI · sombra');
  assert.equal(agency[0].executions, 1);
  assert.equal(agency[0].calls, 2);
  const stepCost = await query<{ usd: number }>(`SELECT sum(cost_usd)::float8 AS usd FROM agent_turn_steps WHERE turn_id = $1 AND kind = 'model_call'`, [row.id]);
  assert.equal(Number(agency[0].snapshot_cost_usd).toFixed(6), stepCost.rows[0].usd.toFixed(6));
  assert.equal(Number(agency[0].snapshot_cost_usd).toFixed(6), row.costUsd.toFixed(6), 'the costs page and the turn page agree');
  const usage = await listAiUsageRows({ ...p, includeShadow: true });
  assert.ok(usage.some((u) => u.n8n_workflow_id === `mai-engine-shadow:${c.s.clientId}`), 'Costos de IA reads it with n8n');

  // Live turns count in both views.
  await query(`UPDATE agent_turns SET kind = 'live' WHERE id = $1`, [row.id]);
  assert.equal((await listEngineAiUsageRows({ ...p, clientId: c.s.clientId }))[0]?.n8n_workflow_id, `mai-engine:${c.s.clientId}`);
  assert.deepEqual((await engineClientStates(c.s.tenantId))[c.s.clientId], { mode: 'shadow', hasTurns: true });
});
