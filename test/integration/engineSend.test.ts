import './utcProcess.js';
import { strict as assert } from 'node:assert';
import { createHmac, randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { query } from '../../src/db/client.js';
import { encrypt } from '../../src/crypto.js';
import { TEST_CLIENT_V1_PAYLOAD } from '../../src/agentProfile/testClientV1.js';
import { publishDraft, saveDraft } from '../../src/agentProfile/versions.js';
import { ManualClock } from '../../src/engine/clock.js';
import { EngineRuntime } from '../../src/engine/runtime.js';
import { EngineAgent } from '../../src/engine/engineAgent.js';
import { engineEscalationMailer } from '../../src/engine/escalate.js';
import { WhatsappReplySender } from '../../src/engine/sender.js';
import type { ModelProvider, ModelRequest, ModelResponse } from '../../src/engine/provider.js';
import { POST as WebhookPOST } from '../../web/app/api/inbox-channels/meta/route.js';
import { cleanupTenant, closeDb } from './fixtures.js';
import { BSUID, setupTools, WA, WF, type ToolCtx } from './toolsContractHarness.js';

/**
 * saas-3.4c — THE WHOLE PATH of stop C, in-process against PostgreSQL: a customer text arrives
 * through the real Meta webhook route (signed), the registration queues the turn, the engine runs the
 * agent (a scripted model — no network) and the reply goes out through the real sender to a fake
 * Graph API. Checks R4 («visto» + «escribiendo» before the answer), the Inbox row (sending → sent
 * with Meta's id), the turn log, and the staging barriers: a recipient outside
 * STAGING_ENGINE_RECIPIENT_ALLOW or a phone id outside STAGING_META_PHONE_ALLOW never reaches the
 * network. Meta's answers that prove nothing end the turn «unknown», never re-sent.
 */

const APP_SECRET = 'synthetic-meta-app-secret-for-tests';
const META = { META_APP_ID: '10000000001', META_APP_SECRET: APP_SECRET, META_GRAPH_VERSION: 'v25.0', META_WEBHOOK_VERIFY_TOKEN: 'synthetic-verify-token' };
const KEYS = ['MAI_ENV', 'RAILWAY_ENVIRONMENT_NAME', 'MAI_ENGINE_TEST_CLIENT_IDS', 'STAGING_META_PHONE_ALLOW', 'STAGING_ENGINE_RECIPIENT_ALLOW', ...Object.keys(META)];
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
const tenants: string[] = [];
const ACTOR = { userId: null, name: 'script:test' };

before(() => {
  Object.assign(process.env, META, { MAI_ENV: 'staging' });
  delete process.env.RAILWAY_ENVIRONMENT_NAME;
});
after(async () => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  for (const t of tenants) await cleanupTenant(t);
  await closeDb();
});

let n = 0;
const digits = () => `9${Date.now().toString().slice(-8)}${String(++n).padStart(4, '0')}`;

interface Ctx { c: ToolCtx; accountId: string; phoneId: string; waba: string }

/** The test client: Gallery-free configuration, mode mai, a connected WhatsApp account; the barriers open for it. */
async function setup(opts: { allowRecipient?: boolean; allowPhone?: boolean; recipient?: string; threadNamespace?: string } = {}): Promise<Ctx> {
  const c = await setupTools();
  tenants.push(c.s.tenantId);
  assert.ok((await saveDraft({ tenantId: c.s.tenantId, clientId: c.s.clientId, payload: TEST_CLIENT_V1_PAYLOAD, actor: ACTOR })).ok);
  assert.ok((await publishDraft({ tenantId: c.s.tenantId, clientId: c.s.clientId, actor: ACTOR })).ok);
  await query(`INSERT INTO client_assistant_settings (tenant_id, client_id, mode) VALUES ($1, $2, 'mai')`, [c.s.tenantId, c.s.clientId]);
  const accountId = randomUUID();
  const phoneId = digits();
  const waba = digits();
  await query(
    `INSERT INTO inbox_channel_accounts (id, tenant_id, client_id, kind, transport, label, state, external_account_id, waba_id, access_token_encrypted, last_verified_at, webhook_verified_at, thread_namespace)
     VALUES ($1, $2, $3, 'whatsapp', 'meta', 'Synthetic engine test', 'connected', $4, $5, $6, now(), now(), $7)`,
    [accountId, c.s.tenantId, c.s.clientId, phoneId, waba, encrypt('synthetic-provider-token-not-live'), opts.threadNamespace ?? null]);
  process.env.MAI_ENGINE_TEST_CLIENT_IDS = c.s.clientId;
  process.env.STAGING_META_PHONE_ALLOW = (opts.allowPhone ?? true) ? phoneId : '1';
  process.env.STAGING_ENGINE_RECIPIENT_ALLOW = (opts.allowRecipient ?? true) ? (opts.recipient ?? WA) : '573000000000';
  return { c, accountId, phoneId, waba };
}

/** A customer text through the real Meta webhook route, signed with the app secret. */
async function receive(x: Ctx, text: string, sender: 'phone' | 'bsuid' = 'phone'): Promise<{ wamid: string; turnId: string; conversationId: string }> {
  const wamid = `wamid.engine-${randomUUID()}`;
  // saas-B: a BSUID-only sender as Meta documents it — `from` and `wa_id` omitted, the BSUID in
  // messages[].from_user_id and contacts[].user_id (business-scoped user ids, «Webhooks»).
  const who = sender === 'phone'
    ? { contact: { wa_id: WA, user_id: BSUID, profile: { name: 'Cliente Prueba' } }, from: { from: WA } }
    : { contact: { user_id: BSUID, profile: { name: 'Cliente Prueba', username: 'cliente.prueba' } }, from: { from_user_id: BSUID } };
  const payload = { object: 'whatsapp_business_account', entry: [{ id: x.waba, changes: [{ field: 'messages', value: {
    messaging_product: 'whatsapp', metadata: { phone_number_id: x.phoneId },
    contacts: [who.contact],
    messages: [{ id: wamid, ...who.from, type: 'text', text: { body: text }, timestamp: String(Math.floor(Date.now() / 1000)) }],
  } }] }] };
  const body = JSON.stringify(payload);
  const res = await WebhookPOST(new Request('https://mai.example.test/api/inbox-channels/meta', {
    method: 'POST', body, headers: { 'x-hub-signature-256': `sha256=${createHmac('sha256', APP_SECRET).update(body).digest('hex')}` },
  }));
  assert.equal(res.status, 200);
  const t = (await query<{ id: string; conversation_id: string }>(
    `SELECT id, conversation_id FROM agent_turns WHERE tenant_id = $1 AND client_id = $2 AND status = 'waiting' ORDER BY created_at DESC LIMIT 1`,
    [x.c.s.tenantId, x.c.s.clientId])).rows[0];
  assert.ok(t, 'the native entry queued a turn');
  return { wamid, turnId: t.id, conversationId: t.conversation_id };
}

class ScriptedModel implements ModelProvider {
  readonly id = 'openai' as const;
  readonly model = 'gpt-5.6-luna';
  readonly requests: ModelRequest[] = [];
  constructor(private readonly texts: string[]) {}
  async respond(req: ModelRequest): Promise<ModelResponse> {
    this.requests.push(req);
    return { items: [], text: this.texts.shift() ?? null, toolCalls: [], usage: { input: 900, cached: 0, output: 30, reasoning: 10 }, requestId: 'req_1', retries: 0 };
  }
}

type Call = { url: URL; body: Record<string, any> };
function fakeGraph(send: () => Response | Promise<Response>): typeof fetch & { calls: Call[] } {
  const calls: Call[] = [];
  const f = (async (input: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, any>;
    calls.push({ url: new URL(String(input)), body });
    if (body.status === 'read') return new Response(JSON.stringify({ success: true }), { status: 200 });
    return send();
  }) as typeof fetch & { calls: Call[] };
  f.calls = calls;
  return f;
}
const metaOk = (id = `wamid.out-${randomUUID()}`) => () => new Response(JSON.stringify({ messaging_product: 'whatsapp', messages: [{ id }] }), { status: 200 });

async function runTurn(x: Ctx, graph: typeof fetch, model = new ScriptedModel(['¡Hola! Soy Mai. ¿Qué servicio te gustaría?'])) {
  const clock = new ManualClock(Date.now());
  const rt = new EngineRuntime({
    clock, agent: new EngineAgent({ provider: model, sendEmail: engineEscalationMailer }),
    sender: new WhatsappReplySender({ fetcher: graph }), sendEmail: engineEscalationMailer,
    clientIds: () => [x.c.s.clientId], env: process.env, sweepMs: 0,
  });
  clock.advance(8_000);
  await rt.tick();
  await rt.drain();
  return model;
}

const turnRow = async (id: string) => (await query<Record<string, any>>(`SELECT * FROM agent_turns WHERE id = $1`, [id])).rows[0];
const stepsOf = async (id: string) => (await query<Record<string, any>>(`SELECT * FROM agent_turn_steps WHERE turn_id = $1 ORDER BY seq`, [id])).rows;
const botMessages = async (conversationId: string) => (await query<Record<string, any>>(
  `SELECT id, status, external_message_id, failure_code, text, metadata FROM handoff_messages WHERE conversation_id = $1 AND sender = 'bot' ORDER BY created_at`, [conversationId])).rows;
const lastTransition = async (conversationId: string) => (await query<{ to_mode: string; reason_code: string | null }>(
  `SELECT to_mode, reason_code FROM conversation_mode_transitions WHERE conversation_id = $1 ORDER BY created_at DESC LIMIT 1`, [conversationId])).rows[0];
const alertCount = async (x: Ctx, kind: string) => (await query(`SELECT 1 FROM ops_alerts WHERE tenant_id = $1 AND kind = $2`, [x.c.s.tenantId, kind])).rowCount;

// ── the path ───────────────────────────────────────────────────────────────────────────────────

test('stop C, in-process: native entry → turn → «visto» + «escribiendo» → the answer is sent and in the Inbox with Meta\'s id', async () => {
  const x = await setup();
  const { wamid, turnId, conversationId } = await receive(x, 'hola');
  const graph = fakeGraph(metaOk('wamid.out-ok'));
  await runTurn(x, graph);

  const t = await turnRow(turnId);
  assert.equal(t.status, 'sent');
  assert.equal(t.error_code, null);

  assert.equal(graph.calls.length, 2);
  const [read, send] = graph.calls;
  // R4 first: the customer's newest message, read + typing.
  assert.deepEqual(read.body, { messaging_product: 'whatsapp', status: 'read', message_id: wamid, typing_indicator: { type: 'text' } });
  assert.equal(read.url.pathname, `/v25.0/${x.phoneId}/messages`);
  // Then the answer, through the client's own number, with appsecret_proof.
  assert.equal(send.url.origin, 'https://graph.facebook.com');
  assert.equal(send.url.pathname, `/v25.0/${x.phoneId}/messages`);
  assert.equal(send.url.searchParams.get('appsecret_proof'), createHmac('sha256', APP_SECRET).update('synthetic-provider-token-not-live').digest('hex'));
  assert.equal(send.body.to, WA);
  assert.equal(send.body.type, 'text');
  assert.equal(send.body.text.body, [
    '¡Hola! Soy Mai.', '', 'Tenemos:',
    '* Beard trim | 30 min | $15',
    '* Color | 90 min | $80',
    '* Haircut | 60 min | $30',
    '', '¿Qué servicio quieres reservar?',
  ].join('\n'));

  const bot = await botMessages(conversationId);
  assert.equal(bot.length, 1);
  assert.equal(bot[0].status, 'sent');
  assert.equal(bot[0].external_message_id, 'wamid.out-ok');
  assert.equal(bot[0].metadata.engine_turn_id, turnId);
  assert.equal(send.body.biz_opaque_callback_data, bot[0].id, 'our id travels with the send (reconciles an uncertain outcome)');
  assert.equal(t.reply_message_id, bot[0].id);

  const steps = await stepsOf(turnId);
  const names = steps.map((s) => s.name);
  assert.equal(names[0], 'whatsapp.read_typing');
  assert.ok(names.includes('whatsapp.send'));
  assert.ok(steps.find((s) => s.name === 'whatsapp.read_typing')?.ok);
});

test('the answer comes after R4: the model is called only after «visto» + «escribiendo» went out', async () => {
  const x = await setup();
  await receive(x, 'hola');
  const order: string[] = [];
  const graph = fakeGraph(metaOk());
  const model = new (class extends ScriptedModel {
    override async respond(req: ModelRequest) { order.push(`model after ${graph.calls.length} graph call(s)`); return super.respond(req); }
  })(['¡Hola!']);
  await runTurn(x, graph, model);
  assert.deepEqual(order, ['model after 1 graph call(s)']);
});

// ── the staging barriers ───────────────────────────────────────────────────────────────────────

test('staging: a recipient outside STAGING_ENGINE_RECIPIENT_ALLOW gets nothing — no «visto», no answer, no Inbox row; a person takes it', async () => {
  const x = await setup({ allowRecipient: false });
  const { turnId, conversationId } = await receive(x, 'hola');
  const graph = fakeGraph(metaOk());
  await runTurn(x, graph);

  assert.equal(graph.calls.length, 0);
  const t = await turnRow(turnId);
  assert.equal(t.status, 'failed');
  assert.equal(t.error_code, 'recipient_not_allowed');
  assert.deepEqual(await botMessages(conversationId), []);
  const r4 = (await stepsOf(turnId)).find((s) => s.name === 'whatsapp.read_typing');
  assert.equal(r4?.ok, false);
  assert.equal(r4?.error_code, 'recipient_not_allowed');
  const tr = await lastTransition(conversationId);
  assert.equal(tr.to_mode, 'pending');
  assert.equal(tr.reason_code, 'error_tecnico');
  assert.equal(await alertCount(x, 'bot_send_failed'), 1);
});

test('staging: a phone id outside STAGING_META_PHONE_ALLOW is blocked before the network — the Inbox row says so', async () => {
  const x = await setup({ allowPhone: false });
  const { turnId, conversationId } = await receive(x, 'hola');
  const graph = fakeGraph(metaOk());
  await runTurn(x, graph);

  assert.equal(graph.calls.length, 0);
  const t = await turnRow(turnId);
  assert.equal(t.status, 'failed');
  assert.equal(t.error_code, 'staging_blocked');
  const bot = await botMessages(conversationId);
  assert.equal(bot.length, 1);
  assert.equal(bot[0].status, 'failed');
  assert.equal(bot[0].failure_code, 'staging_blocked');
});

// ── Meta's answers ─────────────────────────────────────────────────────────────────────────────

test('Meta rejects (4xx with an error) → the turn failed with the reason, the row failed, a person takes it', async () => {
  const x = await setup();
  const { turnId, conversationId } = await receive(x, 'hola');
  const graph = fakeGraph(() => new Response(JSON.stringify({ error: { code: 100, message: 'Invalid parameter' } }), { status: 400 }));
  await runTurn(x, graph);
  assert.equal((await turnRow(turnId)).error_code, 'meta_rejected');
  assert.equal((await botMessages(conversationId))[0].failure_code, 'meta_rejected');
  assert.equal((await lastTransition(conversationId)).reason_code, 'error_tecnico');
});

test('an answer that proves nothing (5xx / cut connection) → turn «unknown», row failed/send_outcome_unknown, never re-sent', async () => {
  const x = await setup();
  const { turnId, conversationId } = await receive(x, 'hola');
  const graph = fakeGraph(() => { throw new TypeError('socket hang up'); });
  await runTurn(x, graph);
  const t = await turnRow(turnId);
  assert.equal(t.status, 'unknown');
  assert.equal(t.error_code, 'send_outcome_unknown');
  const bot = await botMessages(conversationId);
  assert.equal(bot.length, 1);
  assert.equal(bot[0].failure_code, 'send_outcome_unknown');
  assert.equal(graph.calls.filter((c) => c.body.type === 'text').length, 1, 'one attempt only');
  assert.equal(t.reply_message_id, bot[0].id);
});

test('revoked authorization (Graph 190) puts the connection in «attention»', async () => {
  const x = await setup();
  await receive(x, 'hola');
  const graph = fakeGraph(() => new Response(JSON.stringify({ error: { code: 190, message: 'expired' } }), { status: 401 }));
  await runTurn(x, graph);
  const a = await query<{ state: string }>(`SELECT state FROM inbox_channel_accounts WHERE id = $1`, [x.accountId]);
  assert.equal(a.rows[0].state, 'attention');
});

test('without Meta\'s base variables the service builds no sender; the same turn is a draft', async () => {
  const x = await setup();
  const { turnId } = await receive(x, 'hola');
  const clock = new ManualClock(Date.now());
  const rt = new EngineRuntime({
    clock, agent: new EngineAgent({ provider: new ScriptedModel(['hola']), sendEmail: engineEscalationMailer }), sender: null,
    sendEmail: engineEscalationMailer, clientIds: () => [x.c.s.clientId], env: process.env, sweepMs: 0,
  });
  clock.advance(8_000);
  await rt.tick();
  await rt.drain();
  assert.equal((await turnRow(turnId)).status, 'drafted');
});

test('R4 renewal: while the agent works, «escribiendo» is sent again every typingRenewMs (20 s in the service) and stops with the turn', async () => {
  const x = await setup();
  const { turnId } = await receive(x, 'hola');
  const graph = fakeGraph(metaOk());
  const clock = new ManualClock(Date.now());
  const slowAgent = {
    async run(ctx: Parameters<EngineAgent['run']>[0]) {
      await new Promise((r) => setTimeout(r, 200));
      return { kind: 'reply' as const, text: 'Listo', contextMessageIds: ctx.turn.inboundMessageIds };
    },
  };
  const rt = new EngineRuntime({
    clock, agent: slowAgent, sender: new WhatsappReplySender({ fetcher: graph }), sendEmail: engineEscalationMailer,
    clientIds: () => [x.c.s.clientId], env: process.env, sweepMs: 0, typingRenewMs: 40,
  });
  clock.advance(8_000);
  await rt.tick();
  await rt.drain();
  const reads = graph.calls.filter((c) => c.body.status === 'read').length;
  assert.ok(reads >= 2 && reads <= 7, `reads=${reads}`); // timing-tolerant: 1 at start + renewals
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(graph.calls.filter((c) => c.body.status === 'read').length, reads, 'no renewal after the turn');
  assert.equal((await turnRow(turnId)).status, 'sent');
});

// ── saas-B: customers known only by a BSUID, and Gallery's namespace ─────────────────────────────

test('saas-B: a BSUID-only customer gets the answer through `recipient` (no `to`), «visto» by message id', async () => {
  const x = await setup({ recipient: BSUID });
  const { wamid, turnId, conversationId } = await receive(x, 'hola', 'bsuid');
  const conv = (await query<{ conversation_ref: string }>(`SELECT conversation_ref FROM conversations WHERE id = $1`, [conversationId])).rows[0];
  assert.equal(conv.conversation_ref, BSUID, "the thread is keyed by the BSUID (n8n's rule)");
  const graph = fakeGraph(() => new Response(JSON.stringify({ messaging_product: 'whatsapp', contacts: [{ input: BSUID, user_id: BSUID }], messages: [{ id: 'wamid.out-bsuid' }] }), { status: 200 }));
  await runTurn(x, graph);

  assert.equal((await turnRow(turnId)).status, 'sent');
  const [read, send] = graph.calls;
  assert.deepEqual(read.body, { messaging_product: 'whatsapp', status: 'read', message_id: wamid, typing_indicator: { type: 'text' } });
  assert.equal(send.body.recipient, BSUID);
  assert.equal('to' in send.body, false, 'Meta: with both, `to` wins — it must be absent');
  assert.equal(send.body.recipient_type, 'individual');
  const bot = await botMessages(conversationId);
  assert.equal(bot[0].status, 'sent');
  assert.equal(bot[0].external_message_id, 'wamid.out-bsuid');
});

test('saas-B: staging keeps a BSUID outside STAGING_ENGINE_RECIPIENT_ALLOW off the network', async () => {
  const x = await setup({ recipient: 'CO.9999999999999999' });
  const { turnId } = await receive(x, 'hola', 'bsuid');
  const graph = fakeGraph(metaOk());
  await runTurn(x, graph);
  assert.equal(graph.calls.length, 0);
  assert.equal((await turnRow(turnId)).error_code, 'recipient_not_allowed');
});

test('saas-B: Meta refusing the message for a BSUID (131062) → definite «not sent», recipient_unsupported', async () => {
  const x = await setup({ recipient: BSUID });
  const { turnId, conversationId } = await receive(x, 'hola', 'bsuid');
  const graph = fakeGraph(() => new Response(JSON.stringify({ error: { code: 131062, message: 'Business-scoped User ID (BSUID) recipients are not supported for this message.' } }), { status: 400 }));
  await runTurn(x, graph);
  const t = await turnRow(turnId);
  assert.equal(t.error_code, 'recipient_unsupported');
  assert.equal((await botMessages(conversationId))[0].failure_code, 'recipient_unsupported');
});

test("saas-B: a connection threaded in its client's n8n workflow namespace (Gallery after C2) links the thread — the engine answers", async () => {
  const x = await setup({ threadNamespace: WF });
  const { turnId, conversationId } = await receive(x, 'hola');
  const conv = (await query<{ n8n_workflow_id: string; client_id: string; channel_account_id: string | null }>(
    `SELECT n8n_workflow_id, client_id, channel_account_id FROM conversations WHERE id = $1`, [conversationId])).rows[0];
  assert.equal(conv.n8n_workflow_id, WF, 'the n8n thread continues');
  assert.equal(conv.client_id, x.c.s.clientId);
  const link = (await query<{ account_id: string; recipient_address: string }>(
    `SELECT account_id, recipient_address FROM inbox_channel_conversations WHERE conversation_id = $1`, [conversationId])).rows[0];
  assert.deepEqual(link, { account_id: x.accountId, recipient_address: WA });
  const graph = fakeGraph(metaOk('wamid.out-wf'));
  await runTurn(x, graph);
  assert.equal((await turnRow(turnId)).status, 'sent');
  assert.equal(graph.calls[1].body.to, WA);
});
