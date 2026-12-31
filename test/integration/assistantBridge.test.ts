import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { query } from '../../src/db/client.js';
import { encrypt } from '../../src/crypto.js';
import { issueToken } from '../../src/db/repositories/handoffTokens.js';
import { setClientModuleEnabled } from '../../src/db/repositories/clientModules.js';
import { changeAssistantMode } from '../../src/assistant/switch.js';
import { getBridgeCounters } from '../../src/assistant/bridge.js';
import { registerInboundMessage } from '../../src/messaging/register.js';
import { cleanupTenant, closeDb, seedMember, seedScenario, seedWorkflow } from './fixtures.js';

/**
 * saas-2.6 — THE N8N BRIDGE, proven against the real conditions of Gallery's n8n workflow.
 *
 * test/fixtures/n8nModeChecks.json holds the four «who is answering?» checks of «Gallery - Visto
 * y escribiendo» (QgFYQ30VWaup56zH) — and, since 3.4-0, its WhatsApp sends, replayed by
 * test/unit/n8nSendPaths.test.ts — extracted read-only from its export by
 * scripts/saas/n8n-mode-checks.mjs: each IF node's expression, operator and type validation and the
 * MAI route it reads. This file replays one n8n run per scenario through the REAL route handlers
 * (POST /messages, GET /mode, GET /context, GET /mode) and evaluates each expression exactly as
 * written in the workflow on what MAI answered:
 *   - client on n8n → every check gives exactly today's answer (reply iff the stored mode is 'bot');
 *   - client on mai → every one of the four checks says «do not reply», also for a run already in
 *     progress when the switch flips; the message is still registered; the stored mode is untouched.
 */

const FIXTURE = JSON.parse(readFileSync(new URL('../fixtures/n8nModeChecks.json', import.meta.url), 'utf8')) as {
  source: { workflow: string; id: string };
  checks: Array<{
    node: string;
    reads: { node: string; method: string; path: string; onError: string };
    typeValidation: 'loose' | 'strict';
    combinator: 'and' | 'or';
    conditions: Array<{ leftValue: string; rightValue: unknown; operator: { type: string; operation: string } }>;
  }>;
  agentThrowsUnlessContextModeIsBot: boolean;
};
const CHECK = {
  gate: 'IF gate: ¿modo == bot?',
  recheck: 'IF re-check: ¿sigue en bot?',
  context: 'Contexto listo para bot?',
  presend: 'Conserva control bot?',
} as const;
type CheckName = (typeof CHECK)[keyof typeof CHECK];
const PUSH_NODE = '① Push message + gate';

/** Evaluate an n8n expression («={{ … }}») as n8n does: plain JS over $json and $('node'). */
function evaluate(expression: string, $json: unknown, push: unknown): unknown {
  const body = expression.replace(/^=\{\{\s*/, '').replace(/\s*\}\}$/, '');
  const $ = (node: string) => {
    if (node !== PUSH_NODE) throw new Error(`fixture references an unmodelled node: ${node}`);
    return { first: () => ({ json: push }) };
  };
  return new Function('$json', '$', `return (${body});`)($json, $);
}

/** An n8n IF node (v2): true → the run continues towards the reply; false → it stops. */
function ifPasses(name: CheckName, $json: unknown, push: unknown): boolean {
  const check = FIXTURE.checks.find((c) => c.node === name);
  assert.ok(check, `fixture has no check «${name}»`);
  const results = check.conditions.map((c) => {
    const left = evaluate(c.leftValue, $json, push);
    if (c.operator.type === 'string' && c.operator.operation === 'equals') {
      return check.typeValidation === 'loose' ? String(left) === String(c.rightValue) : left === c.rightValue;
    }
    if (c.operator.type === 'boolean' && c.operator.operation === 'true') {
      if (check.typeValidation === 'strict' && typeof left !== 'boolean') throw new Error(`strict boolean check got ${typeof left}`);
      return left === true;
    }
    throw new Error(`operator not modelled: ${JSON.stringify(c.operator)}`);
  });
  return check.combinator === 'and' ? results.every(Boolean) : results.some(Boolean);
}

const { POST: pushRoute } = await import('../../web/app/api/handoff/v1/messages/route.js');
const { GET: modeRoute } = await import('../../web/app/api/handoff/v1/mode/route.js');
const { GET: contextRoute } = await import('../../web/app/api/handoff/v1/context/route.js');

const tenants: string[] = [];
const savedEnv = { MAI_ENV: process.env.MAI_ENV, RAILWAY_ENVIRONMENT_NAME: process.env.RAILWAY_ENVIRONMENT_NAME, MAI_ENGINE_TEST_CLIENT_IDS: process.env.MAI_ENGINE_TEST_CLIENT_IDS, MAI_ENGINE_SHADOW_CLIENT_IDS: process.env.MAI_ENGINE_SHADOW_CLIENT_IDS };
const engineClients = new Set<string>();
/** Staging, with the engine "available" for the clients a test lists (MAI's test client in real staging). */
function allowEngineFor(clientId: string) {
  engineClients.add(clientId);
  process.env.MAI_ENV = 'staging';
  delete process.env.RAILWAY_ENVIRONMENT_NAME;
  process.env.MAI_ENGINE_TEST_CLIENT_IDS = [...engineClients].join(',');
}
before(() => { delete process.env.MAI_ENGINE_TEST_CLIENT_IDS; });
after(async () => {
  for (const [k, v] of Object.entries(savedEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  for (const t of tenants) await cleanupTenant(t);
  await closeDb();
});

interface Ctx { tenantId: string; clientId: string; otherClientId: string; wfRef: string; token: string; staff: string }

async function setup(): Promise<Ctx> {
  const s = await seedScenario({ enableCrm: true });
  tenants.push(s.tenantId);
  const wfRef = `wf-${randomUUID()}`;
  const { connectionId } = await seedWorkflow(s.tenantId, s.clientId, wfRef);
  await setClientModuleEnabled({ tenantId: s.tenantId, clientId: s.clientId, moduleKey: 'inbox', enabled: true });
  // Gallery's token: the bot's machine token carries both capabilities.
  const token = (await issueToken(s.tenantId, connectionId, ['handoff', 'handoff.context.read'])).rawToken;
  const staff = await seedMember(s.tenantId, { role: 'owner' });
  return { tenantId: s.tenantId, clientId: s.clientId, otherClientId: s.otherClientId, wfRef, token, staff };
}

/** A WhatsApp connection «lista para enviar» for the client (saas-2.4 state). */
async function readyConnection(tenantId: string, clientId: string): Promise<void> {
  await query(
    `INSERT INTO inbox_channel_accounts (tenant_id, client_id, kind, transport, label, state, external_account_id, origin, send_verified_at)
     VALUES ($1,$2,'whatsapp','meta','Prueba','verification_pending',$3,'manual',now())`,
    [tenantId, clientId, `${Math.floor(Math.random() * 1e12)}`]);
}

async function putOnMai(c: Ctx): Promise<void> {
  await readyConnection(c.tenantId, c.clientId);
  allowEngineFor(c.clientId);
  const r = await changeAssistantMode({ tenantId: c.tenantId, clientId: c.clientId, actorUserId: c.staff, to: 'mai', reason: 'prueba del puente' });
  assert.ok(r.ok && r.changed, JSON.stringify(r));
}
async function backToN8n(c: Ctx): Promise<void> {
  const r = await changeAssistantMode({ tenantId: c.tenantId, clientId: c.clientId, actorUserId: c.staff, to: 'n8n', reason: null });
  assert.ok(r.ok && r.changed, JSON.stringify(r));
}

const auth = (c: Ctx) => ({ authorization: `Bearer ${c.token}` });

async function push(c: Ctx, ref: string, wamid: string, text = 'hola'): Promise<{ status: number; json: any }> {
  const res = await pushRoute(new Request('http://t/api/handoff/v1/messages', {
    method: 'POST', headers: { 'content-type': 'application/json', ...auth(c) },
    body: JSON.stringify({ workflow_ref: c.wfRef, conversation_ref: ref, sender: 'user', text, content_type: 'text', external_message_id: wamid, identity_label: 'whatsapp' }),
  }));
  return { status: res.status, json: await res.json() };
}
async function mode(c: Ctx, ref: string): Promise<any> {
  const res = await modeRoute(new Request(`http://t/api/handoff/v1/mode?${new URLSearchParams({ workflow_ref: c.wfRef, conversation_ref: ref })}`, { headers: auth(c) }));
  assert.equal(res.status, 200);
  return res.json();
}
async function context(c: Ctx, ref: string, throughMessageId: string): Promise<any> {
  const res = await contextRoute(new Request(`http://t/api/handoff/v1/context?${new URLSearchParams({ workflow_ref: c.wfRef, conversation_ref: ref, through_message_id: throughMessageId })}`, { headers: auth(c) }));
  assert.equal(res.status, 200);
  return res.json();
}

type Verdicts = Record<CheckName, boolean>;
/** One full n8n run, evaluating EVERY check on what MAI answered (not stopping at the first «no»). */
async function run(c: Ctx, ref: string, wamid: string, between: { afterPush?: () => Promise<void>; beforePresend?: () => Promise<void> } = {}) {
  const p = await push(c, ref, wamid);
  assert.ok(p.status === 201 || p.status === 200, JSON.stringify(p));
  const verdicts = {} as Verdicts;
  verdicts[CHECK.gate] = ifPasses(CHECK.gate, p.json, p.json);
  await between.afterPush?.();
  const m1 = await mode(c, ref);
  verdicts[CHECK.recheck] = ifPasses(CHECK.recheck, m1, p.json);
  const ctx = await context(c, ref, p.json.message_id);
  verdicts[CHECK.context] = ifPasses(CHECK.context, ctx, p.json);
  await between.beforePresend?.();
  const m2 = await mode(c, ref);
  verdicts[CHECK.presend] = ifPasses(CHECK.presend, m2, p.json);
  return { verdicts, push: p.json, mode1: m1, context: ctx, mode2: m2, replies: Object.values(verdicts).every(Boolean) };
}
const all = (v: boolean): Verdicts => ({ [CHECK.gate]: v, [CHECK.recheck]: v, [CHECK.context]: v, [CHECK.presend]: v }) as Verdicts;

const storedMode = async (c: Ctx, ref: string) =>
  (await query<{ mode: string }>(`SELECT mode FROM conversations WHERE tenant_id=$1 AND n8n_workflow_id=$2 AND conversation_ref=$3`, [c.tenantId, c.wfRef, ref])).rows[0]?.mode;
const setStoredMode = (c: Ctx, ref: string, m: string) =>
  query(`UPDATE conversations SET mode=$4 WHERE tenant_id=$1 AND n8n_workflow_id=$2 AND conversation_ref=$3`, [c.tenantId, c.wfRef, ref, m]);

// ── the fixture is the real workflow ─────────────────────────────────────────────────────────────

test('fixture: the four checks of Gallery\'s workflow, each reading a MAI route', () => {
  assert.equal(FIXTURE.source.id, 'QgFYQ30VWaup56zH');
  assert.deepEqual(FIXTURE.checks.map((c) => c.node).sort(), Object.values(CHECK).slice().sort());
  const reads = Object.fromEntries(FIXTURE.checks.map((c) => [c.node, `${c.reads.method} ${c.reads.path}`]));
  assert.deepEqual(reads, {
    [CHECK.gate]: 'POST /api/handoff/v1/messages',
    [CHECK.recheck]: 'GET /api/handoff/v1/mode',
    [CHECK.context]: 'GET /api/handoff/v1/context',
    [CHECK.presend]: 'GET /api/handoff/v1/mode',
  });
  assert.equal(FIXTURE.agentThrowsUnlessContextModeIsBot, true);
  // The asymmetry the bridge must respect: checks ① and ② read a missing/empty mode as 'bot'.
  assert.equal(ifPasses(CHECK.gate, {}, {}), true);
  assert.equal(ifPasses(CHECK.recheck, { mode: '' }, {}), true);
  assert.equal(ifPasses(CHECK.presend, { mode: '' }, {}), false);
});

// ── client on n8n: exactly today ────────────────────────────────────────────────────────────────

test('client on n8n (no settings row): bot conversation → all four checks pass, n8n replies', async () => {
  const c = await setup();
  const r = await run(c, '573001110001', 'wamid.n8n.1');
  assert.deepEqual(r.verdicts, all(true));
  assert.equal(r.push.conversation.mode, 'bot');
  assert.equal(r.mode1.mode, 'bot');
  assert.equal(r.context.mode, 'bot');
});

test('client on n8n: pending and human conversations → n8n stays silent exactly as today', async () => {
  const c = await setup();
  for (const m of ['pending', 'human'] as const) {
    const ref = `57300222${m === 'pending' ? '0001' : '0002'}`;
    await push(c, ref, `wamid.seed.${m}`);
    await setStoredMode(c, ref, m);
    const r = await run(c, ref, `wamid.${m}`);
    assert.deepEqual(r.verdicts, all(false), m);
    assert.equal(r.push.conversation.mode, m);
    assert.equal(r.mode1.mode, m);
    assert.equal(r.mode2.mode, m);
    assert.equal(r.context.mode, m);
  }
});

test('client on shadow: n8n keeps answering all four checks — not listed: no draft; listed (saas-S): a shadow turn is queued, still no «human»', async () => {
  const c = await setup();
  await query(`INSERT INTO client_assistant_settings (tenant_id, client_id, mode) VALUES ($1,$2,'shadow')`, [c.tenantId, c.clientId]);
  const r = await run(c, '573001110003', 'wamid.shadow.1');
  assert.deepEqual(r.verdicts, all(true));
  const turns = async () => (await query<{ kind: string; output_mode: string }>(`SELECT kind, output_mode FROM agent_turns WHERE tenant_id = $1`, [c.tenantId])).rows;
  assert.deepEqual(await turns(), []);

  process.env.MAI_ENGINE_SHADOW_CLIENT_IDS = c.clientId;
  try {
    const listed = await run(c, '573001110004', 'wamid.shadow.2');
    assert.deepEqual(listed.verdicts, all(true));
    assert.deepEqual(await turns(), [{ kind: 'shadow', output_mode: 'draft' }]);
  } finally {
    delete process.env.MAI_ENGINE_SHADOW_CLIENT_IDS;
  }
});

// ── client on mai: the silent relay ─────────────────────────────────────────────────────────────

test('client on mai: each of the four checks says «do not reply»; the message is registered; stored mode stays bot', async () => {
  const c = await setup();
  await putOnMai(c);
  const ref = '573003330001';
  const before = getBridgeCounters().relayed;
  const r = await run(c, ref, 'wamid.mai.1');
  assert.deepEqual(r.verdicts, all(false));
  assert.equal(r.push.conversation.mode, 'human');
  assert.equal(r.mode1.mode, 'human');
  assert.equal(r.mode2.mode, 'human');
  assert.equal(r.context.mode, 'human');
  assert.deepEqual(r.context.messages, []);
  assert.ok(getBridgeCounters().relayed > before);
  // Registered exactly as always.
  const msg = await query<{ sender: string; text: string; external_message_id: string }>(
    `SELECT sender, text, external_message_id FROM handoff_messages WHERE id=$1 AND tenant_id=$2`, [r.push.message_id, c.tenantId]);
  assert.deepEqual(msg.rows[0], { sender: 'user', text: 'hola', external_message_id: 'wamid.mai.1' });
  const conv = await query<{ contact_id: string | null; last_user_message_at: Date | null; client_id: string }>(
    `SELECT contact_id, last_user_message_at, client_id FROM conversations WHERE id=$1`, [r.push.conversation.id]);
  assert.ok(conv.rows[0].contact_id, 'the CRM effects still ran');
  assert.ok(conv.rows[0].last_user_message_at);
  assert.equal(conv.rows[0].client_id, c.clientId);
  // The bridge never writes the conversation's mode: the Inbox shows the real one.
  assert.equal(await storedMode(c, ref), 'bot');
  assert.equal((await query(`SELECT 1 FROM conversation_mode_transitions WHERE conversation_id=$1`, [r.push.conversation.id])).rowCount, 0);
});

test('a run already in progress when the switch flips to mai stops at its next check', async () => {
  const c = await setup();
  await readyConnection(c.tenantId, c.clientId);
  allowEngineFor(c.clientId);
  // Flip right after n8n's push said «bot» (during the 7 s wait).
  const early = await run(c, '573004440001', 'wamid.inflight.1', {
    afterPush: async () => { assert.ok((await changeAssistantMode({ tenantId: c.tenantId, clientId: c.clientId, actorUserId: c.staff, to: 'mai', reason: 'en curso' })).ok); },
  });
  assert.deepEqual(early.verdicts, { ...all(false), [CHECK.gate]: true });
  assert.equal(early.replies, false);
  await backToN8n(c);
  // Flip while the agent is generating: only the strict pre-send check remains, and it stops the run.
  const late = await run(c, '573004440002', 'wamid.inflight.2', {
    beforePresend: async () => { assert.ok((await changeAssistantMode({ tenantId: c.tenantId, clientId: c.clientId, actorUserId: c.staff, to: 'mai', reason: 'en curso' })).ok); },
  });
  assert.deepEqual(late.verdicts, { ...all(true), [CHECK.presend]: false });
  assert.equal(late.replies, false);
});

test('rollback: mai → n8n is instant and n8n replies again on the very next run', async () => {
  const c = await setup();
  await putOnMai(c);
  assert.equal((await run(c, '573005550001', 'wamid.rb.1')).replies, false);
  await backToN8n(c);
  const r = await run(c, '573005550001', 'wamid.rb.2');
  assert.deepEqual(r.verdicts, all(true));
});

test('a repeated wamid on mai is still «not bot», and the engine hook sees it as a duplicate', async () => {
  const c = await setup();
  await putOnMai(c);
  const first = await push(c, '573006660001', 'wamid.dup.1');
  const again = await push(c, '573006660001', 'wamid.dup.1');
  assert.equal(first.status, 201);
  assert.equal(again.status, 200);
  assert.equal(again.json.message_id, first.json.message_id);
  assert.equal(ifPasses(CHECK.gate, again.json, again.json), false);
});

test('engine hook: queues the engine turn only on mai, never for a duplicate or a bot message', async () => {
  const c = await setup();
  const base = { tenantId: c.tenantId, clientId: c.clientId, threadNamespace: c.wfRef, text: 'hola', contentType: 'text', contentDetail: null, occurredAt: new Date(), metadata: null } as const;
  const onN8n = await registerInboundMessage({ ...base, conversationRef: '573007770001', sender: 'user', externalMessageId: 'wamid.hook.0' });
  assert.ok(onN8n.ok);
  assert.deepEqual(onN8n.assistant.engine, { triggered: false, reason: 'not_on_mai' });
  assert.equal(onN8n.assistant.routing.relay, false);
  await putOnMai(c);
  const fresh = await registerInboundMessage({ ...base, conversationRef: '573007770001', sender: 'user', externalMessageId: 'wamid.hook.1' });
  const dup = await registerInboundMessage({ ...base, conversationRef: '573007770001', sender: 'user', externalMessageId: 'wamid.hook.1' });
  const bot = await registerInboundMessage({ ...base, conversationRef: '573007770001', sender: 'bot', externalMessageId: 'wamid.hook.2' });
  assert.ok(fresh.ok && dup.ok && bot.ok);
  assert.deepEqual(fresh.assistant.routing, { clientId: c.clientId, mode: 'mai', relay: true });
  // saas-3.4a: the hook now queues the engine's turn (src/engine/queue.ts).
  assert.equal(fresh.assistant.engine.triggered, true);
  assert.deepEqual(dup.assistant.engine, { triggered: false, reason: 'duplicate' });
  assert.deepEqual(bot.assistant.engine, { triggered: false, reason: 'not_customer_text' });
});

test('mode check before any conversation exists: answers for the client that would own it', async () => {
  const c = await setup();
  assert.equal((await mode(c, '573008880001')).mode, 'bot');
  await putOnMai(c);
  assert.equal((await mode(c, '573008880002')).mode, 'human');
});

// ── isolation and safety ────────────────────────────────────────────────────────────────────────

test('isolation: only the switched client is relayed — another client of the tenant and another tenant keep n8n', async () => {
  const a = await setup();
  const b = await setup();
  // Same tenant as a, other client, its own workflow and token.
  const wfOther = `wf-${randomUUID()}`;
  const { connectionId } = await seedWorkflow(a.tenantId, a.otherClientId, wfOther);
  await setClientModuleEnabled({ tenantId: a.tenantId, clientId: a.otherClientId, moduleKey: 'inbox', enabled: true });
  const sibling: Ctx = { ...a, clientId: a.otherClientId, wfRef: wfOther, token: (await issueToken(a.tenantId, connectionId, ['handoff', 'handoff.context.read'])).rawToken };
  await putOnMai(a);
  assert.equal((await run(a, '573009990001', 'wamid.iso.a')).replies, false);
  assert.deepEqual((await run(sibling, '573009990001', 'wamid.iso.sib')).verdicts, all(true));
  assert.deepEqual((await run(b, '573009990001', 'wamid.iso.b')).verdicts, all(true));
});

test('a stored mai without an available engine (only by hand-editing the table) never silences n8n', async () => {
  const c = await setup();
  // A stored mode without a verified production connection cannot take over.
  process.env.RAILWAY_ENVIRONMENT_NAME = 'production';
  process.env.MAI_ENV = 'production';
  process.env.MAI_ENGINE_TEST_CLIENT_IDS = c.clientId;
  try {
    await query(`INSERT INTO client_assistant_settings (tenant_id, client_id, mode) VALUES ($1,$2,'mai')`, [c.tenantId, c.clientId]);
    assert.deepEqual((await run(c, '573001010001', 'wamid.noengine.1')).verdicts, all(true));
  } finally {
    process.env.MAI_ENV = 'staging';
    delete process.env.RAILWAY_ENVIRONMENT_NAME;
    process.env.MAI_ENGINE_TEST_CLIENT_IDS = [...engineClients].join(',');
  }
});

test('ambiguous ownership (a workflow id under two clients) is never relayed', async () => {
  const c = await setup();
  await putOnMai(c);
  await seedWorkflow(c.tenantId, c.otherClientId, c.wfRef); // same n8n workflow id, second client
  const p = await push(c, '573001020001', 'wamid.amb.1');
  assert.equal(p.json.conversation.mode, 'bot');
  assert.equal((await mode(c, '573001020001')).mode, 'bot');
});

test('fail-safe: if the switch cannot be read, n8n answers and the message still registers', async () => {
  const c = await setup();
  await putOnMai(c);
  const failures = getBridgeCounters().readFailures;
  // The integration suite runs one file at a time, so hiding the table for a moment is safe.
  await query(`ALTER TABLE client_assistant_settings RENAME TO client_assistant_settings_hidden`);
  try {
    const p = await push(c, '573001030001', 'wamid.failsafe.1');
    assert.equal(p.status, 201);
    assert.equal(p.json.conversation.mode, 'bot');
    assert.equal((await mode(c, '573001030001')).mode, 'bot');
  } finally {
    await query(`ALTER TABLE client_assistant_settings_hidden RENAME TO client_assistant_settings`);
  }
  assert.ok(getBridgeCounters().readFailures > failures);
});

async function prepareHandover(c: Ctx) {
  await putOnMai(c);
  await query(`UPDATE inbox_channel_accounts SET thread_namespace=$1, last_verified_at=now(), waba_id=$4, access_token_encrypted=$5
    WHERE tenant_id=$2 AND client_id=$3`, [c.wfRef, c.tenantId, c.clientId, '1000000000088', encrypt('synthetic-not-usable')]);
}

test('pending shared entry: all four n8n gates keep answering, no engine turn, including a new thread', async () => {
  const c = await setup();
  await prepareHandover(c);
  const ref = '573000001100';
  assert.equal((await mode(c, ref)).mode, 'bot');
  assert.deepEqual((await run(c, ref, 'wamid.pending.1')).verdicts, all(true));
  assert.equal((await push(c, ref, 'wamid.pending.1')).json.conversation.mode, 'human', 'retry cannot authorize another answer');
  assert.equal((await query('SELECT 1 FROM agent_turns WHERE tenant_id=$1', [c.tenantId])).rowCount, 0);
});

test('an in-flight n8n run finishes across verification, the next user message switches and rollback restores n8n', async () => {
  const c = await setup();
  await prepareHandover(c);
  const ref = '573000001101';
  const r = await run(c, ref, 'wamid.pending.2', {
    afterPush: async () => {
      await query(`UPDATE inbox_channel_accounts SET state='connected', webhook_verified_at=now(), connected_at=now()
        WHERE tenant_id=$1`, [c.tenantId]);
    },
  });
  assert.deepEqual(r.verdicts, all(true));
  assert.deepEqual((await run(c, ref, 'wamid.pending.3')).verdicts, all(false));
  await backToN8n(c);
  assert.deepEqual((await run(c, ref, 'wamid.pending.4')).verdicts, all(true));
});

test('a pending account in another workflow never changes this bridge and callers cannot forge its marker', async () => {
  const c = await setup();
  await prepareHandover(c);
  await query("UPDATE inbox_channel_accounts SET thread_namespace=$1 WHERE tenant_id=$2", [randomUUID(), c.tenantId]);
  const ref = '573000001102';
  const r = await registerInboundMessage({
    tenantId: c.tenantId, clientId: c.clientId, threadNamespace: c.wfRef, conversationRef: ref, sender: 'user',
    contentType: 'text', contentDetail: null, text: 'Hola', occurredAt: new Date(), externalMessageId: 'wamid.pending.5',
    metadata: { mai_waiting_for_entry: true, retained: true },
  });
  assert.ok(r.ok);
  assert.deepEqual(r.message.metadata, { retained: true });
  assert.equal(r.assistant.routing.relay, true);
  assert.equal((await mode(c, ref)).mode, 'human');
});
