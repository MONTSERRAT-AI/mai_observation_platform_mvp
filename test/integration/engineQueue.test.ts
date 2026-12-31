import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { query } from '../../src/db/client.js';
import { setClientModuleEnabled } from '../../src/db/repositories/clientModules.js';
import { registerInboundMessage } from '../../src/messaging/register.js';
import { changeAssistantMode } from '../../src/assistant/switch.js';
import { encrypt } from '../../src/crypto.js';
import { engineClientIds } from '../../src/assistant/mode.js';
import { ManualClock } from '../../src/engine/clock.js';
import { EngineRuntime } from '../../src/engine/runtime.js';
import { engineEscalationMailer, escalateConversation } from '../../src/engine/escalate.js';
import { claimNextTurn, closeTurn, confirmBeforeOutput, enqueueInbound, renewLease, sweepExpiredLeases, whoAnswersNow, type ClaimedTurn } from '../../src/engine/queue.js';
import type { AgentResult, ReplySender, SendResult, TurnAgent, TurnContext } from '../../src/engine/agent.js';
import { ENGINE_RULES } from '../../src/engine/rules.js';
import { DEFAULT_HANDOFF_NOTICE } from '../../src/agentProfile/core/v1.js';
import { cleanupTenant, closeDb, seedMember, seedScenario, seedWorkflow } from './fixtures.js';

/**
 * saas-3.4a — the engine's queue and loop against PostgreSQL, on a simulated clock (design saas-1
 * §6). Every rule R1–R10, crash and recovery, duplicates, superseded replies, D1, D12, D2, draft
 * mode, «never sends for a client on n8n», and tenant/client isolation. The agent and the sender
 * are doubles (the real ones are pieces 3.4b and 3.4c).
 */

const saved = { MAI_ENV: process.env.MAI_ENV, RAILWAY_ENVIRONMENT_NAME: process.env.RAILWAY_ENVIRONMENT_NAME, MAI_ENGINE_TEST_CLIENT_IDS: process.env.MAI_ENGINE_TEST_CLIENT_IDS };
const allowed = new Set<string>();
const tenants: string[] = [];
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

interface Ctx { tenantId: string; clientId: string; otherClientId: string; wfRef: string; staff: string }

async function setup(opts: { mode?: 'mai' | 'n8n' | 'shadow'; allow?: boolean } = {}): Promise<Ctx> {
  const s = await seedScenario({});
  tenants.push(s.tenantId);
  const wfRef = `wf-engine-${randomUUID()}`;
  await seedWorkflow(s.tenantId, s.clientId, wfRef);
  await setClientModuleEnabled({ tenantId: s.tenantId, clientId: s.clientId, moduleKey: 'inbox', enabled: true });
  await query(`INSERT INTO client_assistant_settings (tenant_id, client_id, mode) VALUES ($1, $2, $3)`, [s.tenantId, s.clientId, opts.mode ?? 'mai']);
  if (opts.allow ?? true) allow(s.clientId);
  const staff = await seedMember(s.tenantId, { role: 'owner' });
  return { tenantId: s.tenantId, clientId: s.clientId, otherClientId: s.otherClientId, wfRef, staff };
}

let refN = 0;
const newRef = () => `57300${String(Date.now()).slice(-5)}${String(++refN).padStart(3, '0')}`;

/** A customer message through THE registration (n8n route path), which runs the engine hook. */
async function register(c: Ctx, ref: string, opts: { wamid?: string; text?: string; contentType?: string; sender?: 'user' | 'bot'; occurredAt?: Date } = {}) {
  const r = await registerInboundMessage({
    tenantId: c.tenantId, clientId: c.clientId, threadNamespace: c.wfRef, conversationRef: ref, sender: opts.sender ?? 'user',
    text: opts.text ?? 'hola', contentType: opts.contentType ?? 'text', contentDetail: null, externalMessageId: opts.wamid ?? `wamid.${randomUUID()}`,
    occurredAt: opts.occurredAt ?? new Date(), metadata: null,
  });
  assert.ok(r.ok, JSON.stringify(r));
  return { conversationId: r.conversation.id, messageId: r.message.id, engine: r.assistant.engine };
}

/** A conversation with one customer message, queued at `at` (direct, for exact clocks). */
async function queued(c: Ctx, clock: ManualClock, opts: { occurredAt?: Date; kind?: 'live' | 'shadow'; outputMode?: 'send' | 'draft' } = {}) {
  const ref = newRef();
  const conv = (await query<{ id: string }>(`INSERT INTO conversations (tenant_id, n8n_workflow_id, conversation_ref, client_id) VALUES ($1,$2,$3,$4) RETURNING id`, [c.tenantId, c.wfRef, ref, c.clientId])).rows[0].id;
  const messageId = await addText(c, conv, opts.occurredAt ?? clock.now());
  const q = await enqueueInbound({ tenantId: c.tenantId, clientId: c.clientId, conversationId: conv, messageId, registeredAt: clock.now(), kind: opts.kind, outputMode: opts.outputMode });
  assert.ok(q.ok, JSON.stringify(q));
  return { conversationId: conv, messageId, turnId: q.turnId };
}
async function addText(c: Ctx, conversationId: string, occurredAt: Date, text = 'hola', sender = 'user') {
  return (await query<{ id: string }>(`INSERT INTO handoff_messages (tenant_id, conversation_id, sender, text, status, occurred_at) VALUES ($1,$2,$3,$4,'received',$5) RETURNING id`,
    [c.tenantId, conversationId, sender, text, occurredAt])).rows[0].id;
}

const turnRow = async (id: string) => (await query<Record<string, any>>(`SELECT * FROM agent_turns WHERE id = $1`, [id])).rows[0];
const convRow = async (id: string) => (await query<{ mode: string }>(`SELECT mode FROM conversations WHERE id = $1`, [id])).rows[0];
const lastTransition = async (id: string) => (await query<{ to_mode: string; source: string; reason_code: string | null; detail: string | null }>(
  `SELECT to_mode, source, reason_code, detail FROM conversation_mode_transitions WHERE conversation_id = $1 ORDER BY created_at DESC LIMIT 1`, [id])).rows[0];
const alerts = async (c: Ctx, kind: string) => (await query<{ count: number; detail: any }>(`SELECT count, detail FROM ops_alerts WHERE tenant_id = $1 AND kind = $2`, [c.tenantId, kind])).rows;
const turnsOf = async (conversationId: string) => (await query<Record<string, any>>(`SELECT * FROM agent_turns WHERE conversation_id = $1 ORDER BY created_at, id`, [conversationId])).rows;

// ── doubles ─────────────────────────────────────────────────────────────────────────────────────

function replyAgent(text = '¡Hola! ¿Qué servicio te gustaría?', before?: (ctx: TurnContext) => Promise<void>): TurnAgent & { calls: number } {
  const a = {
    calls: 0,
    async run(ctx: TurnContext): Promise<AgentResult> {
      a.calls += 1;
      await before?.(ctx);
      await ctx.step({ kind: 'model_call', name: 'responses.create', startedAt: ctx.now(), durationMs: 5, ok: true,
        model: { provider: 'test', model: 'double', tokensIn: 10, tokensCached: 0, tokensOut: 5, tokensReasoning: 0, tariff: {}, costUsd: 0.001 } });
      return { kind: 'reply', text, contextMessageIds: ctx.turn.inboundMessageIds, timings: { model_ms: 5, tools_ms: 0 } };
    },
  };
  return a;
}
function fixedAgent(result: AgentResult): TurnAgent & { calls: number } {
  const a = { calls: 0, async run(): Promise<AgentResult> { a.calls += 1; return result; } };
  return a;
}
function recordingSender(c: Ctx, result?: SendResult): ReplySender & { sent: Array<{ turnId: string; text: string }> } {
  const s = {
    sent: [] as Array<{ turnId: string; text: string }>,
    async send(input: { turn: ClaimedTurn; text: string }): Promise<SendResult> {
      s.sent.push({ turnId: input.turn.id, text: input.text });
      if (result) return result;
      return { ok: true, replyMessageId: await addText(c, input.turn.conversationId, new Date(), input.text, 'bot') };
    },
  };
  return s;
}
function runtime(c: Ctx, clock: ManualClock, opts: { agent?: TurnAgent | null; sender?: ReplySender | null; clients?: string[]; clientConcurrency?: number } = {}) {
  return new EngineRuntime({
    clock, agent: opts.agent === undefined ? replyAgent() : opts.agent, sender: opts.sender ?? null, sendEmail: engineEscalationMailer,
    clientIds: () => opts.clients ?? [c.clientId], env: stagingEnv(), sweepMs: 0, clientConcurrency: opts.clientConcurrency,
  });
}
async function runOnce(rt: EngineRuntime) {
  await rt.tick();
  await rt.drain();
}
const claim = (c: Ctx, clock: ManualClock, extra: Partial<Parameters<typeof claimNextTurn>[0]> = {}) =>
  claimNextTurn({ clientIds: [c.clientId], now: clock.now(), ...extra });

test('production: the same running service picks up a new business, hands over once and stops on rollback', async () => {
  const c = await setup({ mode: 'n8n', allow: false });
  const other = await setup({ mode: 'n8n', allow: false });
  const env = { RAILWAY_ENVIRONMENT_NAME: 'production' };
  const clock = new ManualClock(Date.now());
  const sender = recordingSender(c);
  const rt = new EngineRuntime({
    clock, agent: replyAgent(), sender, sendEmail: engineEscalationMailer,
    clientIds: () => engineClientIds(env), env,
  });
  const set = (to: 'mai' | 'n8n') => changeAssistantMode({
    tenantId: c.tenantId, clientId: c.clientId, actorUserId: c.staff, reason: 'prueba', to,
  }, env);
  const ref = newRef();
  const before = { MAI_ENV: process.env.MAI_ENV, RAILWAY_ENVIRONMENT_NAME: process.env.RAILWAY_ENVIRONMENT_NAME };
  try {
    delete process.env.MAI_ENV;
    process.env.RAILWAY_ENVIRONMENT_NAME = 'production';
    await runOnce(rt);
    assert.equal((await engineClientIds(env)).includes(c.clientId), false);
    await query(
      `INSERT INTO inbox_channel_accounts (tenant_id, client_id, kind, transport, label, state, external_account_id, origin, send_verified_at, thread_namespace, waba_id, access_token_encrypted, last_verified_at)
       VALUES ($1,$2,'whatsapp','meta','Prueba','verification_pending',$3,'manual',now(),$4,$5,$6,now())`,
      [c.tenantId, c.clientId, String(Math.floor(Math.random() * 1e12)), c.wfRef, '1000000000099', encrypt('synthetic-not-usable')]);
    assert.ok((await set('mai')).ok);
    const waiting = await register(c, ref);
    assert.equal(waiting.engine.triggered, false, 'n8n still answers during verification');
    await runOnce(rt);
    assert.ok((await engineClientIds(env)).includes(c.clientId));
    assert.equal(sender.sent.length, 0);
    await query("UPDATE inbox_channel_accounts SET state='connected',webhook_verified_at=now(),connected_at=now() WHERE tenant_id=$1 AND client_id=$2", [c.tenantId, c.clientId]);
    const first = await register(c, ref, { wamid: 'wamid.test.first' });
    assert.equal(first.conversationId, waiting.conversationId);
    assert.ok(first.engine.triggered);
    assert.equal((await register(c, ref, { wamid: 'wamid.test.first' })).engine.triggered, false);
    assert.equal((await register(other, ref)).engine.triggered, false);
    clock.advance(9_000);
    await runOnce(rt);
    assert.equal((await turnRow(first.engine.turnId)).status, 'sent');
    assert.equal(sender.sent.length, 1);
    const pending = await register(c, ref);
    assert.ok(pending.engine.triggered);
    assert.ok((await set('n8n')).ok);
    clock.advance(9_000);
    await runOnce(rt);
    assert.equal((await turnRow(pending.engine.turnId)).status, 'skipped_mode');
    assert.equal(sender.sent.length, 1);
    assert.equal((await engineClientIds(env)).includes(c.clientId), false);
  } finally {
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});

// ── the hook (R9, R10, the switch) ──────────────────────────────────────────────────────────────

test('hook: a client on n8n never queues a turn; on mai, only a new customer text does (R9, R10)', async () => {
  const onN8n = await setup({ mode: 'n8n' });
  const ref = newRef();
  const a = await register(onN8n, ref);
  assert.deepEqual(a.engine, { triggered: false, reason: 'not_on_mai' });
  assert.equal((await turnsOf(a.conversationId)).length, 0);

  const c = await setup();
  const ref2 = newRef();
  const first = await register(c, ref2, { wamid: 'wamid.hook.1' });
  assert.equal(first.engine.triggered, true);
  const before = await turnRow((first.engine as { turnId: string }).turnId);
  const dup = await register(c, ref2, { wamid: 'wamid.hook.1' });
  assert.deepEqual(dup.engine, { triggered: false, reason: 'duplicate' });
  const image = await register(c, ref2, { contentType: 'image', text: null as unknown as string });
  assert.deepEqual(image.engine, { triggered: false, reason: 'not_customer_text' });
  const bot = await register(c, ref2, { sender: 'bot', text: '¡Hola!' });
  assert.deepEqual(bot.engine, { triggered: false, reason: 'not_customer_text' });
  const after = await turnRow(before.id);
  // Nothing of that moved the wait or joined the burst.
  assert.equal(after.due_at.getTime(), before.due_at.getTime());
  assert.deepEqual(after.inbound_message_ids, [first.messageId]);
  assert.equal((await turnsOf(first.conversationId)).length, 1);
});

test('hook: on mai but the engine is not available for the client (not the test client) → the bridge is off, nothing queued', async () => {
  const c = await setup({ allow: false });
  const r = await register(c, newRef());
  assert.deepEqual(r.engine, { triggered: false, reason: 'not_on_mai' });
});

// ── R1 / R2 ─────────────────────────────────────────────────────────────────────────────────────

test('R1: a second text moves the wait to 7 s after it; the turn is taken only when due', async () => {
  const c = await setup();
  const clock = new ManualClock(Date.now());
  const t0 = clock.now();
  const { conversationId, messageId, turnId } = await queued(c, clock);
  clock.advance(3_000);
  const m2 = await addText(c, conversationId, clock.now(), '¿tienen cupo mañana?');
  const q2 = await enqueueInbound({ tenantId: c.tenantId, clientId: c.clientId, conversationId, messageId: m2, registeredAt: clock.now() });
  assert.deepEqual(q2, { ok: true, turnId, extended: true });
  const row = await turnRow(turnId);
  assert.equal(row.due_at.getTime() - t0.getTime(), 10_000);
  assert.deepEqual(row.inbound_message_ids, [messageId, m2]);
  clock.set(new Date(t0.getTime() + 9_999));
  assert.equal(await claim(c, clock), null);
  clock.set(new Date(t0.getTime() + 10_000));
  const t = await claim(c, clock);
  assert.equal(t?.id, turnId);
  assert.equal(t?.cursorMessageId, m2);
  assert.equal(t?.attemptNo, 1);
});

test('R2: never two turns of one conversation running or sending — the claim skips it and the index refuses it', async () => {
  const c = await setup();
  const clock = new ManualClock(Date.now());
  const { conversationId, turnId } = await queued(c, clock);
  clock.advance(7_000);
  const a = await claim(c, clock);
  assert.equal(a?.id, turnId);
  // A new text while A runs: a new waiting turn, due later.
  const m = await addText(c, conversationId, clock.now());
  const b = await enqueueInbound({ tenantId: c.tenantId, clientId: c.clientId, conversationId, messageId: m, registeredAt: clock.now() });
  assert.ok(b.ok && b.turnId !== turnId);
  clock.advance(7_000);
  assert.equal(await claim(c, clock), null, 'B waits while A runs');
  // While A is SENDING too (the 2.7 index only covered running — the double-reply gap).
  await query(`UPDATE agent_turns SET status = 'sending' WHERE id = $1`, [turnId]);
  assert.equal(await claim(c, clock), null, 'B waits while A sends');
  await assert.rejects(query(`UPDATE agent_turns SET status = 'running' WHERE id = $1`, [b.ok && b.turnId]), /agent_turns_one_active/);
});

test('per-client cap: at most 5 turns of one client at a time; another client is not held up', async () => {
  const c = await setup();
  const clock = new ManualClock(Date.now());
  for (let i = 0; i < 6; i++) await queued(c, clock);
  clock.advance(7_000);
  const got: string[] = [];
  for (let i = 0; i < 6; i++) { const t = await claim(c, clock); if (t) got.push(t.id); }
  assert.equal(got.length, ENGINE_RULES.clientConcurrency);
  const d = await setup();
  const dClock = new ManualClock(clock.now());
  await queued(d, dClock);
  dClock.advance(7_000);
  assert.ok(await claimNextTurn({ clientIds: [c.clientId, d.clientId], now: dClock.now() }));
});

test('isolation: claims see only the listed clients; a turn never opens, escalates or answers across clients', async () => {
  const c = await setup();
  const clock = new ManualClock(Date.now());
  const { conversationId, messageId } = await queued(c, clock);
  clock.advance(7_000);
  assert.equal(await claimNextTurn({ clientIds: [], now: clock.now() }), null);
  assert.equal(await claimNextTurn({ clientIds: [c.otherClientId], now: clock.now() }), null);
  // Another client of the same tenant cannot queue on, escalate or answer this conversation.
  assert.deepEqual(await enqueueInbound({ tenantId: c.tenantId, clientId: c.otherClientId, conversationId, messageId, registeredAt: clock.now() }), { ok: false, code: 'not_owner' });
  assert.deepEqual(await escalateConversation({ tenantId: c.tenantId, clientId: c.otherClientId, conversationId, reasonCode: 'x', detail: 'x', source: 'platform_rule' }, { sendEmail: engineEscalationMailer }), { ok: false, code: 'not_owner' });
  assert.deepEqual(await whoAnswersNow({ tenantId: c.tenantId, clientId: c.otherClientId, conversationId, kind: 'live' }, undefined, false, stagingEnv()), { ok: false, code: 'not_owner' });
  // Another tenant cannot either.
  const other = await setup();
  assert.deepEqual(await enqueueInbound({ tenantId: other.tenantId, clientId: other.clientId, conversationId, messageId, registeredAt: clock.now() }), { ok: false, code: 'not_owner' });
  assert.equal((await convRow(conversationId)).mode, 'bot');
});

// ── leases, crash and recovery (§6.3) ───────────────────────────────────────────────────────────

test('crash while running: another process retries it (new lease); after 3 attempts it fails, goes to a person, alerts', async () => {
  const c = await setup();
  const clock = new ManualClock(Date.now());
  const { conversationId, turnId } = await queued(c, clock);
  clock.advance(7_000);
  const first = (await claim(c, clock))!;
  clock.advance(ENGINE_RULES.leaseMs - 1);
  assert.equal(await claim(c, clock), null, 'lease still valid');
  clock.advance(2);
  const second = (await claim(c, clock))!;
  assert.equal(second.id, turnId);
  assert.equal(second.attemptNo, 2);
  assert.notEqual(second.leaseToken, first.leaseToken);
  // The first process woke up: it can neither renew nor close the turn.
  assert.equal(await renewLease(first, clock.now()), false);
  assert.equal(await closeTurn(first, { status: 'sent' }), false);
  clock.advance(ENGINE_RULES.leaseMs + 1);
  const third = (await claim(c, clock))!;
  assert.equal(third.attemptNo, 3);
  clock.advance(ENGINE_RULES.leaseMs + 1);
  assert.equal(await claim(c, clock), null, 'no fourth attempt');
  await runOnce(runtime(c, clock));
  const row = await turnRow(turnId);
  assert.equal(row.status, 'failed');
  assert.equal(row.error_code, 'lease_expired');
  assert.equal((await convRow(conversationId)).mode, 'pending');
  assert.equal((await lastTransition(conversationId)).reason_code, 'error_tecnico');
  assert.equal((await alerts(c, 'turn_failed')).length, 1);
});

test('crash while SENDING: never resent — «sin confirmar» with an alert, and the conversation stays with the bot', async () => {
  const c = await setup();
  const clock = new ManualClock(Date.now());
  const { conversationId, turnId } = await queued(c, clock);
  clock.advance(7_000);
  const t = (await claim(c, clock))!;
  const out = await confirmBeforeOutput({ turn: t, now: clock.now(), text: 'hola', nextSeq: 0, env: stagingEnv() });
  assert.equal(out.status, 'sending');
  clock.advance(ENGINE_RULES.leaseMs + 1);
  assert.equal(await claim(c, clock), null, 'a sending turn is never re-claimed');
  const sender = recordingSender(c);
  await runOnce(runtime(c, clock, { sender }));
  assert.equal(sender.sent.length, 0);
  const row = await turnRow(turnId);
  assert.equal(row.status, 'unknown');
  assert.equal(row.error_code, 'send_unconfirmed');
  assert.equal((await convRow(conversationId)).mode, 'bot');
  assert.equal((await alerts(c, 'bot_send_failed')).length, 1);
});

test('graceful stop: a turn still thinking is given back at once and another instance finishes it', async () => {
  const c = await setup();
  const clock = new ManualClock(Date.now());
  const { turnId } = await queued(c, clock);
  clock.advance(7_000);
  let release!: () => void;
  const slow: TurnAgent = { run: (ctx) => new Promise<AgentResult>((resolve, reject) => {
    release = () => resolve({ kind: 'reply', text: 'tarde' });
    ctx.signal.addEventListener('abort', () => reject(ctx.signal.reason));
  }) };
  const rt = runtime(c, clock, { agent: slow });
  await rt.tick();
  assert.equal(rt.health().inFlight, 1);
  await rt.stop(50);
  void release;
  const row = await turnRow(turnId);
  assert.equal(row.status, 'running');
  assert.ok(row.lease_until.getTime() <= clock.now().getTime());
  clock.advance(1);
  const sender = recordingSender(c);
  const rt2 = runtime(c, clock, { sender });
  await runOnce(rt2);
  assert.equal((await turnRow(turnId)).status, 'sent');
  assert.equal((await turnRow(turnId)).attempt_no, 2);
  assert.equal(sender.sent.length, 1);
});

test('a lost lease mid-turn: the old process changes nothing and sends nothing', async () => {
  const c = await setup();
  const clock = new ManualClock(Date.now());
  const { turnId } = await queued(c, clock);
  clock.advance(7_000);
  const sender = recordingSender(c);
  const agent = replyAgent('hola', async () => { await query(`UPDATE agent_turns SET lease_token = gen_random_uuid() WHERE id = $1`, [turnId]); });
  await runOnce(runtime(c, clock, { agent, sender }));
  assert.equal(sender.sent.length, 0);
  assert.equal((await turnRow(turnId)).status, 'running');
});

// ── R5 / R6 / R7 ────────────────────────────────────────────────────────────────────────────────

test('R6: a newer customer text supersedes the reply (never sent); the next turn answers the whole burst', async () => {
  const c = await setup();
  const clock = new ManualClock(Date.now());
  const { conversationId, messageId, turnId } = await queued(c, clock);
  clock.advance(7_000);
  const sender = recordingSender(c);
  let m2 = '';
  const agent = replyAgent('respuesta a medias', async () => {
    m2 = await addText(c, conversationId, clock.now(), 'y para dos personas');
    await enqueueInbound({ tenantId: c.tenantId, clientId: c.clientId, conversationId, messageId: m2, registeredAt: clock.now() });
  });
  await runOnce(runtime(c, clock, { agent, sender }));
  assert.equal(sender.sent.length, 0);
  assert.equal((await turnRow(turnId)).status, 'superseded');
  const [, next] = await turnsOf(conversationId);
  assert.equal(next.status, 'waiting');
  assert.deepEqual(new Set(next.inbound_message_ids), new Set([messageId, m2]));
  clock.advance(7_000);
  await runOnce(runtime(c, clock, { sender, agent: replyAgent('respuesta completa') }));
  assert.deepEqual(sender.sent.map((s) => s.text), ['respuesta completa']);
});

test('R6: a newer text registered but not yet queued (hook still running) also supersedes', async () => {
  const c = await setup();
  const clock = new ManualClock(Date.now());
  const { conversationId, turnId } = await queued(c, clock);
  clock.advance(7_000);
  const t = (await claim(c, clock))!;
  await addText(c, conversationId, clock.now(), 'otra cosa');
  const out = await confirmBeforeOutput({ turn: t, now: clock.now(), text: 'hola', nextSeq: 0, env: stagingEnv() });
  assert.equal(out.status, 'superseded');
  assert.equal((await turnRow(turnId)).status, 'superseded');
});

test('R7 (the two-replies gap): a text after the confirmation opens a new turn, which waits for the send and sees the reply', async () => {
  const c = await setup();
  const clock = new ManualClock(Date.now());
  const { conversationId, turnId } = await queued(c, clock);
  clock.advance(7_000);
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const sent: string[] = [];
  const slowSender: ReplySender = {
    async send(input) {
      // While A is sending, the customer writes again and B becomes due.
      const m = await addText(c, conversationId, clock.now(), 'gracias');
      await enqueueInbound({ tenantId: c.tenantId, clientId: c.clientId, conversationId, messageId: m, registeredAt: clock.now() });
      clock.advance(8_000);
      assert.equal(await claim(c, clock), null, 'B may not run while A is sending');
      await gate;
      sent.push(input.text);
      return { ok: true, replyMessageId: await addText(c, conversationId, clock.now(), input.text, 'bot') };
    },
  };
  const rt = runtime(c, clock, { sender: slowSender });
  await rt.tick();
  await new Promise((r) => setTimeout(r, 50));
  release();
  await rt.drain();
  assert.equal((await turnRow(turnId)).status, 'sent');
  const [, b] = await turnsOf(conversationId);
  assert.equal(b.status, 'waiting');
  const next = (await claim(c, clock))!;
  assert.equal(next.id, b.id);
  // B's history (the cursor) is after A's reply, so B answers only the new text.
  const replyAt = (await query<{ created_at: Date }>(`SELECT created_at FROM handoff_messages WHERE conversation_id = $1 AND sender = 'bot'`, [conversationId])).rows[0].created_at;
  assert.ok(replyAt.getTime() > 0);
  assert.deepEqual(sent, ['¡Hola! ¿Qué servicio te gustaría?']);
});

test('R5 at claim, during generation and before sending: a person took it, or the client went back to n8n → nothing sent', async () => {
  const c = await setup();
  const clock = new ManualClock(Date.now());
  const sender = recordingSender(c);

  // At claim: the conversation is already a person's.
  const a = await queued(c, clock);
  await query(`UPDATE conversations SET mode = 'human' WHERE id = $1`, [a.conversationId]);
  clock.advance(7_000);
  const agentA = replyAgent();
  await runOnce(runtime(c, clock, { agent: agentA, sender }));
  assert.equal(agentA.calls, 0);
  assert.deepEqual([(await turnRow(a.turnId)).status, (await turnRow(a.turnId)).error_code], ['skipped_mode', 'not_bot']);

  // During generation: a person takes it; the agent's checkpoint stops the turn.
  const b = await queued(c, clock);
  clock.advance(7_000);
  const agentB = replyAgent('x', async (ctx) => { await query(`UPDATE conversations SET mode = 'human' WHERE id = $1`, [b.conversationId]); await ctx.checkpoint(); });
  await runOnce(runtime(c, clock, { agent: agentB, sender }));
  assert.deepEqual([(await turnRow(b.turnId)).status, (await turnRow(b.turnId)).error_code], ['skipped_mode', 'not_bot']);

  // Right before sending: the client is switched back to n8n.
  const d = await queued(c, clock);
  clock.advance(7_000);
  const agentD = replyAgent('x', async () => { await query(`UPDATE client_assistant_settings SET mode = 'n8n' WHERE client_id = $1`, [c.clientId]); });
  await runOnce(runtime(c, clock, { agent: agentD, sender }));
  assert.deepEqual([(await turnRow(d.turnId)).status, (await turnRow(d.turnId)).error_code], ['skipped_mode', 'switch_off']);

  assert.equal(sender.sent.length, 0, 'the engine never sends for a client on n8n or a conversation a person has');
});

test('a client on n8n: its turns are never taken (not in the engine\'s list), and if listed, R5 refuses them', async () => {
  const c = await setup({ mode: 'n8n' });
  const clock = new ManualClock(Date.now());
  const { turnId } = await queued(c, clock);
  clock.advance(7_000);
  const sender = recordingSender(c);
  const agent = replyAgent();
  await runOnce(runtime(c, clock, { agent, sender, clients: [] }));
  assert.equal((await turnRow(turnId)).status, 'waiting');
  await runOnce(runtime(c, clock, { agent, sender }));
  assert.equal((await turnRow(turnId)).status, 'skipped_mode');
  assert.equal(agent.calls, 0);
  assert.equal(sender.sent.length, 0);
});

test('saas-3.6 no silent handoff: a reply that already says a person continues (escalated) is the handoff notice; the turn ends «escalated»', async () => {
  const c = await setup();
  const clock = new ManualClock(Date.now());
  const { conversationId, turnId } = await queued(c, clock);
  clock.advance(7_000);
  const sender = recordingSender(c);
  const agent: TurnAgent = { async run(ctx) {
    await escalateConversation({ tenantId: c.tenantId, clientId: c.clientId, conversationId, reasonCode: 'user_requested', detail: 'Pide hablar con una persona', source: 'workflow' }, { sendEmail: engineEscalationMailer });
    return { kind: 'reply', text: 'Te paso con el equipo', escalated: true, contextMessageIds: ctx.turn.inboundMessageIds };
  } };
  await runOnce(runtime(c, clock, { agent, sender }));
  assert.deepEqual(sender.sent.map((x) => x.text), ['Te paso con el equipo']);
  const row = await turnRow(turnId);
  assert.equal(row.status, 'escalated');
  assert.ok(row.reply_message_id, 'the notice is the turn\'s reply');
  assert.deepEqual(await lastTransition(conversationId), { to_mode: 'pending', source: 'workflow', reason_code: 'user_requested', detail: 'Pide hablar con una persona' });
  const step = (await query<{ payload: any }>(`SELECT payload FROM agent_turn_steps WHERE turn_id = $1 AND kind = 'send'`, [turnId])).rows[0];
  assert.equal(step.payload.handoff_notice, true);
});

test('saas-3.6 no silent handoff: the bot\'s escalation tool (no_reply) → the default notice, then the turn ends; never when a person already took it, nor when no escalation happened', async () => {
  const c = await setup();
  const clock = new ManualClock(Date.now());
  // 1) escalated by the bot's tool: the core@1 default notice (this client has no published configuration).
  const a = await queued(c, clock);
  clock.advance(7_000);
  const sender = recordingSender(c);
  const escalating: TurnAgent = { async run(ctx) {
    await escalateConversation({ tenantId: c.tenantId, clientId: c.clientId, conversationId: ctx.turn.conversationId, reasonCode: 'queja', detail: 'Reclamo', source: 'workflow' }, { sendEmail: engineEscalationMailer });
    return { kind: 'no_reply', escalated: true, contextMessageIds: [] };
  } };
  await runOnce(runtime(c, clock, { agent: escalating, sender }));
  assert.deepEqual(sender.sent.map((x) => x.text), [DEFAULT_HANDOFF_NOTICE]);
  assert.equal((await turnRow(a.turnId)).status, 'escalated');
  assert.ok((await turnRow(a.turnId)).reply_message_id);

  // 2) a person took the conversation in the meantime ('human'): nothing is sent.
  const b = await queued(c, clock);
  clock.advance(7_000);
  const taken: TurnAgent = { async run(ctx) {
    await escalateConversation({ tenantId: c.tenantId, clientId: c.clientId, conversationId: ctx.turn.conversationId, reasonCode: 'queja', detail: null, source: 'workflow' }, { sendEmail: engineEscalationMailer });
    await query(`UPDATE conversations SET mode = 'human' WHERE id = $1`, [ctx.turn.conversationId]);
    return { kind: 'no_reply', escalated: true, contextMessageIds: [] };
  } };
  const sender2 = recordingSender(c);
  await runOnce(runtime(c, clock, { agent: taken, sender: sender2 }));
  assert.equal(sender2.sent.length, 0);
  assert.equal((await turnRow(b.turnId)).status, 'escalated');

  // 3) the agent claims an escalation but the conversation is still the bot's: no notice (it would lie).
  const d = await queued(c, clock);
  clock.advance(7_000);
  const sender3 = recordingSender(c);
  await runOnce(runtime(c, clock, { agent: fixedAgent({ kind: 'no_reply', escalated: true }), sender: sender3 }));
  assert.equal(sender3.sent.length, 0);
  assert.equal((await convRow(d.conversationId)).mode, 'bot');

  // 4) draft mode: the notice is recorded in the turn, never sent.
  const sh = await setup({ mode: 'shadow' });
  const sClock = new ManualClock(Date.now());
  const e = await queued(sh, sClock, { kind: 'shadow' });
  sClock.advance(7_000);
  const sender4 = recordingSender(sh);
  const escalatingSh: TurnAgent = { async run(ctx) {
    await escalateConversation({ tenantId: sh.tenantId, clientId: sh.clientId, conversationId: ctx.turn.conversationId, reasonCode: 'queja', detail: null, source: 'workflow' }, { sendEmail: engineEscalationMailer });
    return { kind: 'no_reply', escalated: true, contextMessageIds: [] };
  } };
  await runOnce(runtime(sh, sClock, { agent: escalatingSh, sender: sender4 }));
  assert.equal(sender4.sent.length, 0);
  const draft = (await query<{ payload: any }>(`SELECT payload FROM agent_turn_steps WHERE turn_id = $1 AND kind = 'send'`, [e.turnId])).rows[0];
  assert.deepEqual(draft.payload, { mode: 'draft', text: DEFAULT_HANDOFF_NOTICE, handoff_notice: true });
});

// ── output modes ────────────────────────────────────────────────────────────────────────────────

test('send mode: one reply through the sender, logged with its step, totals and timings', async () => {
  const c = await setup();
  const clock = new ManualClock(Date.now());
  const { turnId } = await queued(c, clock);
  clock.advance(7_000);
  const sender = recordingSender(c);
  await runOnce(runtime(c, clock, { sender }));
  assert.equal(sender.sent.length, 1);
  const row = await turnRow(turnId);
  assert.equal(row.status, 'sent');
  assert.ok(row.reply_message_id);
  assert.equal(Number(row.cost_usd), 0.001);
  assert.equal(row.tokens_in, 10);
  for (const k of ['from_first_inbound_ms', 'from_last_inbound_ms', 'wait_ms', 'model_ms', 'send_ms']) assert.equal(typeof row.timings[k], 'number', k);
  const steps = (await query<{ seq: number; kind: string; ok: boolean }>(`SELECT seq, kind, ok FROM agent_turn_steps WHERE turn_id = $1 ORDER BY seq`, [turnId])).rows;
  assert.deepEqual(steps, [{ seq: 0, kind: 'model_call', ok: true }, { seq: 1, kind: 'send', ok: true }]);
});

test('a failed send: the turn fails and «envío fallido del bot» fires', async () => {
  const c = await setup();
  const clock = new ManualClock(Date.now());
  const { turnId } = await queued(c, clock);
  clock.advance(7_000);
  await runOnce(runtime(c, clock, { sender: recordingSender(c, { ok: false, code: 'meta_rejected', detail: 'http_400' }) }));
  assert.deepEqual([(await turnRow(turnId)).status, (await turnRow(turnId)).error_code], ['failed', 'meta_rejected']);
  assert.equal((await alerts(c, 'bot_send_failed')).length, 1);
});

test('draft mode never sends: the reply is recorded in the turn, not in the Inbox (shadow turn, sender present)', async () => {
  const c = await setup({ mode: 'shadow' });
  const clock = new ManualClock(Date.now());
  const { conversationId, turnId } = await queued(c, clock, { kind: 'shadow' });
  clock.advance(7_000);
  const sender = recordingSender(c);
  await runOnce(runtime(c, clock, { sender, agent: replyAgent('borrador') }));
  assert.equal(sender.sent.length, 0);
  const row = await turnRow(turnId);
  assert.deepEqual([row.status, row.output_mode, row.kind], ['drafted', 'draft', 'shadow']);
  const draft = (await query<{ payload: any }>(`SELECT payload FROM agent_turn_steps WHERE turn_id = $1 AND kind = 'send'`, [turnId])).rows[0];
  assert.deepEqual(draft.payload, { mode: 'draft', text: 'borrador', conversation_mode: 'bot' });
  assert.equal((await query(`SELECT 1 FROM handoff_messages WHERE conversation_id = $1 AND sender = 'bot'`, [conversationId])).rowCount, 0);
  // A live client's send turn with no sender configured (3.4a/b) is a draft too, and says why.
  const live = await setup();
  const lClock = new ManualClock(Date.now());
  const l = await queued(live, lClock);
  lClock.advance(7_000);
  await runOnce(runtime(live, lClock, { sender: null }));
  assert.deepEqual([(await turnRow(l.turnId)).status, (await turnRow(l.turnId)).error_code], ['drafted', 'sender_not_available']);
});

test('without an agent (the 3.4a service) the engine takes no turn at all', async () => {
  const c = await setup();
  const clock = new ManualClock(Date.now());
  const { turnId } = await queued(c, clock);
  clock.advance(7_000);
  const rt = runtime(c, clock, { agent: null });
  await runOnce(rt);
  assert.equal((await turnRow(turnId)).status, 'waiting');
  assert.equal(rt.health().idleReason, 'agent_not_built');
});

// ── D1, D2, D12 ─────────────────────────────────────────────────────────────────────────────────

test('D1: a message older than 60 minutes goes to a person with the note, an alert fires, the customer gets only the handoff notice', async () => {
  const c = await setup();
  const clock = new ManualClock(Date.now());
  const { conversationId, turnId } = await queued(c, clock, { occurredAt: new Date(clock.now().getTime() - 61 * 60_000) });
  clock.advance(7_000);
  const agent = replyAgent();
  const sender = recordingSender(c);
  await runOnce(runtime(c, clock, { agent, sender }));
  assert.equal(agent.calls, 0);
  assert.deepEqual(sender.sent.map((x) => x.text), [DEFAULT_HANDOFF_NOTICE], 'saas-3.6: no silent handoff');
  assert.equal((await turnRow(turnId)).status, 'stale');
  const tr = await lastTransition(conversationId);
  assert.deepEqual([tr.to_mode, tr.source, tr.reason_code], ['pending', 'platform_rule', 'respuesta_tardia']);
  assert.match(tr.detail ?? '', /no pudo responder a tiempo/);
  assert.equal((await alerts(c, 'turn_stale')).length, 1);
});

test('D2: the model failed after its retries → a person takes it, the customer gets only the handoff notice, alerts (rate-limit burst counted)', async () => {
  const c = await setup();
  const clock = new ManualClock(Date.now());
  const { conversationId, turnId } = await queued(c, clock);
  clock.advance(7_000);
  const sender = recordingSender(c);
  await runOnce(runtime(c, clock, { sender, agent: fixedAgent({ kind: 'failed', code: 'openai_429', rateLimited: true }) }));
  assert.deepEqual(sender.sent.map((x) => x.text), [DEFAULT_HANDOFF_NOTICE], 'saas-3.6: no silent handoff');
  assert.deepEqual([(await turnRow(turnId)).status, (await turnRow(turnId)).error_code], ['failed', 'openai_429']);
  assert.equal((await lastTransition(conversationId)).reason_code, 'error_tecnico');
  assert.equal((await alerts(c, 'turn_failed')).length, 1);
  assert.equal((await alerts(c, 'openai_rate_limited'))[0].count, 1);
});

test('D12: the 31st turn of the hour in a conversation, or a client over its daily budget, goes quiet to a person and alerts', async () => {
  const c = await setup();
  const clock = new ManualClock(Date.now());
  const busy = await queued(c, clock);
  // 30 turns already ran in this conversation in the last hour.
  await query(
    `INSERT INTO agent_turns (tenant_id, client_id, conversation_id, status, due_at, first_inbound_at, last_inbound_at, started_at, finished_at)
     SELECT $1, $2, $3, 'sent', $4, $4, $4, $4::timestamptz + make_interval(secs => g), $4 FROM generate_series(1, 30) g`,
    [c.tenantId, c.clientId, busy.conversationId, new Date(clock.now().getTime() - 50 * 60_000)]);
  clock.advance(7_000);
  const sender = recordingSender(c);
  const agent = replyAgent();
  await runOnce(runtime(c, clock, { agent, sender }));
  assert.deepEqual([(await turnRow(busy.turnId)).status, (await turnRow(busy.turnId)).error_code], ['capped', 'conversation_hourly_cap']);
  assert.equal((await lastTransition(busy.conversationId)).reason_code, 'tope_de_uso');
  assert.equal((await alerts(c, 'usage_cap_reached')).length, 1);

  // The client's AI spend today reached 2 USD (the default budget).
  const spend = await queued(c, clock);
  await query(`INSERT INTO agent_turns (tenant_id, client_id, conversation_id, status, due_at, first_inbound_at, last_inbound_at, cost_usd, created_at)
               VALUES ($1,$2,$3,'sent',$4,$4,$4,2.0,$4)`, [c.tenantId, c.clientId, busy.conversationId, clock.now()]);
  clock.advance(7_000);
  await runOnce(runtime(c, clock, { agent, sender }));
  assert.deepEqual([(await turnRow(spend.turnId)).status, (await turnRow(spend.turnId)).error_code], ['capped', 'client_daily_budget']);

  // A client with a higher budget of its own keeps answering.
  await query(`UPDATE client_assistant_settings SET daily_budget_usd = 5 WHERE client_id = $1`, [c.clientId]);
  const ok = await queued(c, clock);
  clock.advance(7_000);
  await runOnce(runtime(c, clock, { agent, sender }));
  assert.equal((await turnRow(ok.turnId)).status, 'sent');
  assert.equal(agent.calls, 1);
});

// ── alerts that watch the loop ──────────────────────────────────────────────────────────────────

test('stuck: a turn still running after 3 minutes raises «turno atascado»; slow replies raise «respuesta lenta»', async () => {
  const c = await setup();
  const clock = new ManualClock(Date.now());
  const { turnId } = await queued(c, clock);
  clock.advance(7_000);
  await claim(c, clock);
  clock.advance(ENGINE_RULES.stuckAfterMs + 1);
  await query(`UPDATE agent_turns SET lease_until = $2 WHERE id = $1`, [turnId, new Date(clock.now().getTime() + 60_000)]);
  // Three replies over 40 s in the last 15 minutes.
  for (let i = 0; i < 3; i++) {
    const s = await queued(c, clock);
    await query(`UPDATE agent_turns SET status = 'sent', finished_at = $2, timings = '{"from_last_inbound_ms": 45000}' WHERE id = $1`, [s.turnId, clock.now()]);
  }
  await runOnce(runtime(c, clock, { agent: null }));
  const stuck = await alerts(c, 'turn_failed');
  assert.equal(stuck.length, 1);
  assert.equal(stuck[0].detail.code, 'stuck');
  assert.equal((await alerts(c, 'slow_response')).length, 1);
});

test('sweep is scoped too: an expired turn of a client this process does not serve is left alone', async () => {
  const c = await setup();
  const clock = new ManualClock(Date.now());
  const { turnId } = await queued(c, clock);
  clock.advance(7_000);
  const t = (await claim(c, clock))!;
  await confirmBeforeOutput({ turn: t, now: clock.now(), text: 'x', nextSeq: 0, env: stagingEnv() });
  clock.advance(ENGINE_RULES.leaseMs + 1);
  assert.deepEqual(await sweepExpiredLeases({ clientIds: [c.otherClientId], now: clock.now() }), []);
  assert.equal((await turnRow(turnId)).status, 'sending');
});

test('saas-3.6 (operator): with core@2, a complaint escalated in the bot\'s FIRST reply gets the presentation and an apology before the notice; a later one only the notice', async () => {
  const { saveDraft, publishDraft } = await import('../../src/agentProfile/versions.js');
  const { TEST_CLIENT_V2_PAYLOAD, TEST_CLIENT_VERSIONS } = await import('../../src/agentProfile/testClientV1.js');
  const { presentationLine, DISCULPA_QUEJA, DEFAULT_HANDOFF_NOTICE_AFTER_PREFIX } = await import('../../src/agentProfile/core/v2.js');
  const { handoffNoticeContext } = await import('../../src/engine/handoffNotice.js');
  const c = await setup();
  const actor = { userId: null, name: 'script:engine-queue-test' };
  const saved = await saveDraft({ tenantId: c.tenantId, clientId: c.clientId, payload: TEST_CLIENT_V2_PAYLOAD, versions: TEST_CLIENT_VERSIONS, actor });
  assert.ok(saved.ok, JSON.stringify(saved));
  const published = await publishDraft({ tenantId: c.tenantId, clientId: c.clientId, versions: TEST_CLIENT_VERSIONS, actor });
  assert.ok(published.ok, JSON.stringify(published));
  const clock = new ManualClock(Date.now());
  const complaint: TurnAgent = { async run(ctx) {
    await escalateConversation({ tenantId: c.tenantId, clientId: c.clientId, conversationId: ctx.turn.conversationId, reasonCode: 'complaint', detail: 'Corte disparejo', source: 'workflow' }, { sendEmail: engineEscalationMailer });
    return { kind: 'no_reply', escalated: true, contextMessageIds: [] };
  } };
  const a = await queued(c, clock);
  assert.deepEqual(await handoffNoticeContext(c.tenantId, a.conversationId), { newConversation: true, reasonCode: null });
  clock.advance(7_000);
  const sender = recordingSender(c);
  await runOnce(runtime(c, clock, { agent: complaint, sender }));
  assert.deepEqual(sender.sent.map((x) => x.text), [`${presentationLine(TEST_CLIENT_V2_PAYLOAD.greeting)} ${DISCULPA_QUEJA} ${DEFAULT_HANDOFF_NOTICE_AFTER_PREFIX}`]);
  assert.equal((await handoffNoticeContext(c.tenantId, a.conversationId)).reasonCode, 'complaint');
});
