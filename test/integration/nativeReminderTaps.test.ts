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
import { engineEscalationMailer, escalateConversation } from '../../src/engine/escalate.js';
import { WhatsappReplySender } from '../../src/engine/sender.js';
import type { ModelProvider, ModelRequest, ModelResponse } from '../../src/engine/provider.js';
import { createAppointmentTool } from '../../src/tools/scheduling/appointments.js';
import { POST as WebhookPOST } from '../../web/app/api/inbox-channels/meta/route.js';
import { cleanupTenant, closeDb } from './fixtures.js';
import { setupTools, WA, WF, type ToolCtx } from './toolsContractHarness.js';

/**
 * saas-B PR 2 — reminder button taps that arrive through MAI's NATIVE entry, end to end against
 * PostgreSQL: a signed Meta `button` message (recorded shape, synthetic ids) through the real webhook
 * route → the registration hook records the tap → the engine confirms through the shared
 * confirmation and answers through the real sender to a fake Graph API.
 *
 *   «Confirmar» (confirm:<id>) → confirmed + n8n's fixed text, no model.
 *   «Reprogramar» (change:<id>) → the agent gets THAT appointment's context.
 *   A person handling the conversation → confirmed, no text, the note.
 *   A repeated «Confirmar» → nothing, unless the first text failed to send (then it goes again).
 *   Any other `button` → registered as before, no turn.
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

async function setup(): Promise<Ctx> {
  const c = await setupTools();
  tenants.push(c.s.tenantId);
  assert.ok((await saveDraft({ tenantId: c.s.tenantId, clientId: c.s.clientId, payload: TEST_CLIENT_V1_PAYLOAD, actor: ACTOR })).ok);
  assert.ok((await publishDraft({ tenantId: c.s.tenantId, clientId: c.s.clientId, actor: ACTOR })).ok);
  await query(`INSERT INTO client_assistant_settings (tenant_id, client_id, mode) VALUES ($1, $2, 'mai')`, [c.s.tenantId, c.s.clientId]);
  const accountId = randomUUID(), phoneId = digits(), waba = digits();
  await query(
    `INSERT INTO inbox_channel_accounts (id, tenant_id, client_id, kind, transport, label, state, external_account_id, waba_id, access_token_encrypted, last_verified_at, webhook_verified_at)
     VALUES ($1, $2, $3, 'whatsapp', 'meta', 'Synthetic taps test', 'connected', $4, $5, $6, now(), now())`,
    [accountId, c.s.tenantId, c.s.clientId, phoneId, waba, encrypt('synthetic-provider-token-not-live')]);
  Object.assign(process.env, { MAI_ENGINE_TEST_CLIENT_IDS: c.s.clientId, STAGING_META_PHONE_ALLOW: phoneId, STAGING_ENGINE_RECIPIENT_ALLOW: WA });
  return { c, accountId, phoneId, waba };
}

/** The customer's appointment, tomorrow at 10:00 (booked through the shared tool, as the bot would). */
async function book(x: Ctx): Promise<string> {
  const day = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
  const r = await createAppointmentTool({ tenantId: x.c.s.tenantId, clientId: x.c.s.clientId, workflowRef: WF }, {
    idempotencyKey: `setup-${randomUUID()}`,
    body: { site_id: x.c.s.siteId, service: 'Haircut', day, time: '10:00', staff: 'Ana', channel: 'whatsapp', channel_user_id: WA, conversation_ref: WA, customer_name: 'Ana' },
  });
  assert.ok(r.ok, JSON.stringify(r.body));
  return (r.body.appointment as { id: string }).id;
}

/** A signed Meta payload through the real route. `message` is the type-specific part. */
async function deliver(x: Ctx, message: Record<string, unknown>): Promise<string> {
  const wamid = `wamid.tap-${randomUUID()}`;
  const payload = { object: 'whatsapp_business_account', entry: [{ id: x.waba, changes: [{ field: 'messages', value: {
    messaging_product: 'whatsapp', metadata: { phone_number_id: x.phoneId },
    contacts: [{ wa_id: WA, profile: { name: 'Ana' } }],
    messages: [{ id: wamid, from: WA, timestamp: String(Math.floor(Date.now() / 1000)), ...message }],
  } }] }] };
  const body = JSON.stringify(payload);
  const res = await WebhookPOST(new Request('https://mai.example.test/api/inbox-channels/meta', {
    method: 'POST', body, headers: { 'x-hub-signature-256': `sha256=${createHmac('sha256', APP_SECRET).update(body).digest('hex')}` },
  }));
  assert.equal(res.status, 200);
  return wamid;
}
/** Meta's shape for a quick-reply tap on a template: `type: button`, `button: { payload, text }`. */
const tap = (x: Ctx, payload: string, text: string) => deliver(x, { type: 'button', button: { payload, text }, context: { from: '573000000000', id: `wamid.reminder-${randomUUID()}` } });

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
type Call = { body: Record<string, any> };
function fakeGraph(send: () => Response): typeof fetch & { sends: Call[] } {
  const sends: Call[] = [];
  const f = (async (_input: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, any>;
    if (body.status === 'read') return new Response(JSON.stringify({ success: true }), { status: 200 });
    sends.push({ body });
    return send();
  }) as typeof fetch & { sends: Call[] };
  f.sends = sends;
  return f;
}
const metaOk = () => new Response(JSON.stringify({ messaging_product: 'whatsapp', messages: [{ id: `wamid.out-${randomUUID()}` }] }), { status: 200 });
const metaRejects = () => new Response(JSON.stringify({ error: { code: 131000, message: 'Something went wrong' } }), { status: 400 });

async function runTurns(x: Ctx, graph: typeof fetch, model = new ScriptedModel([])) {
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

const statusOf = async (id: string) => (await query<{ status: string }>(`SELECT status FROM appointments WHERE id = $1`, [id])).rows[0].status;
const confirmEvents = async (id: string) => Number((await query<{ n: string }>(`SELECT count(*) n FROM appointment_events WHERE appointment_id = $1 AND event_type = 'appointment_confirmed'`, [id])).rows[0].n);
const messageOf = async (x: Ctx, wamid: string) => (await query<{ id: string; conversation_id: string; content_type: string; text: string; metadata: Record<string, any> }>(
  `SELECT id, conversation_id, content_type, text, metadata FROM handoff_messages WHERE tenant_id = $1 AND external_message_id = $2`, [x.c.s.tenantId, wamid])).rows[0];
const lastTurn = async (x: Ctx) => (await query<Record<string, any>>(`SELECT * FROM agent_turns WHERE tenant_id = $1 ORDER BY created_at DESC LIMIT 1`, [x.c.s.tenantId])).rows[0];
const stepsOf = async (id: string) => (await query<Record<string, any>>(`SELECT * FROM agent_turn_steps WHERE turn_id = $1 ORDER BY seq`, [id])).rows;

test('«Confirmar» through the native entry: confirmed through the shared confirmation, n8n\'s fixed text goes out, no model', async () => {
  const x = await setup();
  const appointmentId = await book(x);
  const wamid = await tap(x, `confirm:${appointmentId}`, 'Confirmar');

  // Registered the way n8n registers a tap: its label as the customer's text; the button is kept.
  const m = await messageOf(x, wamid);
  assert.equal(m.content_type, 'text');
  assert.equal(m.text, 'Confirmar');
  assert.equal(m.metadata.whatsapp.type, 'button');
  assert.equal(m.metadata.whatsapp.button.payload, `confirm:${appointmentId}`);
  const row = (await query<Record<string, any>>(`SELECT * FROM assistant_reminder_taps WHERE linked_message_id = $1`, [m.id])).rows[0];
  assert.equal(row.source, 'native'); assert.equal(row.action, 'confirm'); assert.equal(row.outcome, 'deferred'); assert.equal(row.appointment_id, appointmentId);

  const graph = fakeGraph(metaOk);
  const model = await runTurns(x, graph);
  assert.equal(model.requests.length, 0, 'no model for the fixed text');
  assert.equal(graph.sends.length, 1);
  assert.match(graph.sends[0].body.text.body, /^¡Gracias, Ana! Te esperamos a las /);
  assert.equal(await statusOf(appointmentId), 'confirmed');
  assert.equal((await lastTurn(x)).status, 'sent');
});

test('a repeated «Confirmar» does nothing — no second confirmation, no second text', async () => {
  const x = await setup();
  const appointmentId = await book(x);
  await tap(x, `confirm:${appointmentId}`, 'Confirmar');
  await runTurns(x, fakeGraph(metaOk));
  const again = fakeGraph(metaOk);
  const wamid2 = await tap(x, `confirm:${appointmentId}`, 'Confirmar');
  await runTurns(x, again);
  assert.equal(again.sends.length, 0);
  assert.equal(await confirmEvents(appointmentId), 1);
  const t = await lastTurn(x);
  assert.equal(t.status, 'skipped_mode'); assert.equal(t.error_code, 'no_reply');
  assert.ok((await stepsOf(t.id)).some((s) => s.name === 'reminder_tap' && s.payload.repeated === true));
  // The same wamid delivered again (Meta retries) is a duplicate: no tap row, no turn.
  const turns = Number((await query<{ n: string }>(`SELECT count(*) n FROM agent_turns WHERE tenant_id = $1`, [x.c.s.tenantId])).rows[0].n);
  await deliver(x, { id: wamid2, type: 'button', button: { payload: `confirm:${appointmentId}`, text: 'Confirmar' } }).catch(() => undefined);
  assert.equal(Number((await query<{ n: string }>(`SELECT count(*) n FROM agent_turns WHERE tenant_id = $1`, [x.c.s.tenantId])).rows[0].n), turns);
});

test('a repeated «Confirmar» after the first text FAILED to send: the text goes out again (the appointment is not confirmed twice)', async () => {
  const x = await setup();
  const appointmentId = await book(x);
  await tap(x, `confirm:${appointmentId}`, 'Confirmar');
  const first = fakeGraph(metaRejects);
  await runTurns(x, first);
  assert.equal(first.sends.length, 1, 'tried once and Meta refused');
  assert.equal(await statusOf(appointmentId), 'confirmed');
  // The failed send handed the conversation to a person (3.4c): back to the bot for this test.
  const conv = (await lastTurn(x)).conversation_id;
  await query(`UPDATE conversations SET mode = 'bot' WHERE id = $1`, [conv]);
  const second = fakeGraph(metaOk);
  await tap(x, `confirm:${appointmentId}`, 'Confirmar');
  await runTurns(x, second);
  assert.equal(second.sends.length, 1);
  assert.match(second.sends[0].body.text.body, /^¡Gracias, Ana! Te esperamos a las /);
  assert.equal(await confirmEvents(appointmentId), 1, 'already confirmed: nothing written again');
});

test('«Reprogramar» through the native entry: the agent gets THAT appointment\'s context (from the payload, no guessing)', async () => {
  const x = await setup();
  const appointmentId = await book(x);
  await tap(x, `change:${appointmentId}`, 'Reprogramar');
  const row = (await query<Record<string, any>>(`SELECT action FROM assistant_reminder_taps WHERE tenant_id = $1`, [x.c.s.tenantId])).rows[0];
  assert.equal(row.action, 'change');
  const model = await runTurns(x, fakeGraph(metaOk), new ScriptedModel(['¿Para qué día te queda mejor?']));
  const current = JSON.parse(String(model.requests[0].input[0].content)).mensaje_actual.text as string;
  assert.match(current, /^El cliente tocó "Reprogramar" en el recordatorio de su cita de Haircut con Ana/);
  assert.equal(await statusOf(appointmentId), 'scheduled', 'a change tap never confirms');
});

test('a person handling the conversation: «Confirmar» is confirmed, no automatic text, the note is logged', async () => {
  const x = await setup();
  const appointmentId = await book(x);
  const wamid = await tap(x, `confirm:${appointmentId}`, 'Confirmar');
  const m = await messageOf(x, wamid);
  await escalateConversation({ tenantId: x.c.s.tenantId, clientId: x.c.s.clientId, conversationId: m.conversation_id, reasonCode: null, detail: null, source: 'workflow' }, { sendEmail: engineEscalationMailer });
  const graph = fakeGraph(metaOk);
  await runTurns(x, graph);
  assert.equal(graph.sends.length, 0);
  assert.equal(await statusOf(appointmentId), 'confirmed');
  const t = await lastTurn(x);
  assert.equal(t.status, 'skipped_mode');
  assert.match((await stepsOf(t.id)).find((s) => s.name === 'reminder_tap')?.payload.note, /No se envió respuesta automática/);
});

test('a `button` that is not a reminder tap (no confirm:/change: payload, or a non-UUID id) keeps today\'s path: stored as a button, no turn', async () => {
  const x = await setup();
  for (const payload of ['Sin acción', 'confirm:not-a-uuid']) {
    const wamid = await tap(x, payload, 'Otra cosa');
    assert.equal((await messageOf(x, wamid)).content_type, 'button');
  }
  assert.equal(Number((await query<{ n: string }>(`SELECT count(*) n FROM agent_turns WHERE tenant_id = $1`, [x.c.s.tenantId])).rows[0].n), 0);
  assert.equal(Number((await query<{ n: string }>(`SELECT count(*) n FROM assistant_reminder_taps WHERE tenant_id = $1`, [x.c.s.tenantId])).rows[0].n), 0);
});

test('«Reprogramar» as plain text (how n8n registers the tap): the label comes from the client\'s reminder buttons, not a fixed text', async () => {
  const x = await setup();
  await book(x);
  // Without a configured «change» button, «Reprogramar» is just the customer's words.
  await deliver(x, { type: 'text', text: { body: 'Reprogramar' } });
  let model = await runTurns(x, fakeGraph(metaOk), new ScriptedModel(['¿Qué necesitas cambiar?']));
  assert.equal(JSON.parse(String(model.requests[0].input[0].content)).mensaje_actual.text, 'Reprogramar');
  // The client's reminder template labels its «change» button «Reprogramar» (Gallery's real label).
  const dst = (await query<{ id: string }>(`INSERT INTO outbound_destinations (tenant_id, client_id, name, url, secret_encrypted) VALUES ($1, $2, 'n8n', 'https://hooks.example.com/mai', $3) RETURNING id`,
    [x.c.s.tenantId, x.c.s.clientId, encrypt('synthetic-hook-secret')])).rows[0].id;
  await query(
    `INSERT INTO outbound_triggers (tenant_id, client_id, name, enabled, kind, schedule, filters, fields, destination_id, whatsapp_template)
     VALUES ($1, $2, 'Recordatorio', true, 'scheduled', $3, '{}', '{appointment.id}', $4, $5)`,
    [x.c.s.tenantId, x.c.s.clientId, JSON.stringify({ anchor: 'appointment.starts_at', offset_minutes: -60, skip_if_created_after_fire: true, quiet_hours: null }), dst,
      JSON.stringify({ template_name: 'recordatorio', language: 'es', buttons: [{ index: 0, type: 'QUICK_REPLY', text: 'Confirmar', action: 'confirm' }, { index: 1, type: 'QUICK_REPLY', text: 'Reprogramar', action: 'change' }] })]);
  await query(`UPDATE conversations SET mode = 'bot' WHERE tenant_id = $1`, [x.c.s.tenantId]);
  await deliver(x, { type: 'text', text: { body: 'Reprogramar' } });
  model = await runTurns(x, fakeGraph(metaOk), new ScriptedModel(['¿Para qué día te queda mejor?']));
  assert.match(JSON.parse(String(model.requests[0].input[0].content)).mensaje_actual.text, /^El cliente tocó "Reprogramar" en el recordatorio de su cita de Haircut con Ana/);
});


// Shared workflow and native entry, with the real database, routes and engine. Only external sends are faked.
async function waitingEntry() {
  const x = await setup();
  await query(`UPDATE inbox_channel_accounts SET thread_namespace=$2, state='verification_pending',
    last_verified_at=now()-interval '1 minute', send_verified_at=now(), webhook_verified_at=NULL
    WHERE id=$1`, [x.accountId, WF]);
  return x;
}

async function relayMessage(x: Ctx, id: string) {
  const { POST } = await import('../../web/app/api/handoff/v1/messages/route.js');
  const r = await POST(new Request('https://mai.example.test/api/handoff/v1/messages', {
    method: 'POST', headers: { authorization: `Bearer ${x.c.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ workflow_ref: WF, conversation_ref: WA, sender: 'user', text: 'Hola', external_message_id: id }),
  }));
  assert.ok([200, 201].includes(r.status), String(r.status));
  return (await r.json()).conversation.mode;
}

const connectionState = async (x: Ctx) =>
  (await query<{ state: string }>('SELECT state FROM inbox_channel_accounts WHERE id=$1', [x.accountId])).rows[0].state;

test('first signed text after a workflow message: one reply on the existing thread with a verified connection', async () => {
  const x = await waitingEntry();
  const before = 'wamid.prior-' + randomUUID();
  assert.equal(await relayMessage(x, before), 'bot');
  assert.equal(await lastTurn(x), undefined);
  const direct = await deliver(x, { type: 'text', text: { body: 'Hola' } });
  assert.equal(await connectionState(x), 'connected');
  assert.equal((await messageOf(x, before)).conversation_id, (await messageOf(x, direct)).conversation_id);
  const graph = fakeGraph(metaOk);
  await runTurns(x, graph, new ScriptedModel(['Hola, ¿en qué te ayudo?']));
  assert.equal(graph.sends.length, 1);
  assert.equal((await lastTurn(x)).status, 'sent');
});

for (const order of ['workflow first', 'direct first', 'simultaneous'] as const) {
  test(`first signed delivery shared by both paths (${order}): one owner and at most one send`, async () => {
    const x = await waitingEntry();
    const id = 'wamid.shared-' + randomUUID();
    const direct = () => deliver(x, { id, type: 'text', text: { body: 'Hola' } });
    let mode: string;
    if (order === 'workflow first') {
      mode = await relayMessage(x, id);
      assert.equal(mode, 'bot');
      await direct();
    } else if (order === 'direct first') {
      await direct();
      mode = await relayMessage(x, id);
      assert.equal(mode, 'human');
    } else {
      [mode] = await Promise.all([relayMessage(x, id), direct()]);
    }
    await direct();
    assert.equal(await relayMessage(x, id), 'human', 'n8n must ignore a repeat');
    assert.equal(await connectionState(x), 'connected');
    const { assistantRoutingFor } = await import('../../src/assistant/bridge.js');
    const recheck = await assistantRoutingFor(x.c.s.tenantId, WF, WA);
    assert.equal(recheck.relay, mode !== 'bot', 'the original gate still owns the reply');
    const graph = fakeGraph(metaOk);
    await runTurns(x, graph, new ScriptedModel(['Hola, ¿en qué te ayudo?']));
    assert.equal(Number(mode === 'bot') + graph.sends.length, 1);
    assert.equal((await query("SELECT 1 FROM handoff_messages WHERE tenant_id=$1 AND sender='user'", [x.c.s.tenantId])).rowCount, 1);
  });
}

test('a pending first button can confirm and send once after verification', async () => {
  const x = await waitingEntry();
  const appointmentId = await book(x);
  await tap(x, `confirm:${appointmentId}`, 'Confirmar');
  const graph = fakeGraph(metaOk);
  await runTurns(x, graph);
  assert.equal(await connectionState(x), 'connected');
  assert.equal(graph.sends.length, 1);
  assert.equal(await confirmEvents(appointmentId), 1);
});

test('a late old message does not prove the entry, nor does a fresh one without confirmed send', async () => {
  const x = await waitingEntry();
  await deliver(x, { type: 'text', text: { body: 'Hola' }, timestamp: String(Math.floor(Date.now()/1000) - 600) });
  assert.equal(await connectionState(x), 'verification_pending');
  await query('UPDATE inbox_channel_accounts SET send_verified_at=NULL WHERE id=$1', [x.accountId]);
  await deliver(x, { type: 'text', text: { body: 'Hola' } });
  assert.equal(await connectionState(x), 'verification_pending');
  assert.equal(await lastTurn(x), undefined);
});

test('person takes the existing conversation before the first direct text: no automatic send', async () => {
  const x = await waitingEntry();
  const id = 'wamid.person-' + randomUUID();
  await relayMessage(x, id);
  const conv = (await messageOf(x, id)).conversation_id;
  await escalateConversation({ tenantId: x.c.s.tenantId, clientId: x.c.s.clientId, conversationId: conv,
    reasonCode: null, detail: null, source: 'workflow' }, { sendEmail: engineEscalationMailer });
  assert.equal(await relayMessage(x, 'wamid.person2-' + randomUUID()), 'pending');
  await deliver(x, { type: 'text', text: { body: 'Hola' } });
  const graph = fakeGraph(metaOk);
  await runTurns(x, graph);
  assert.equal(await connectionState(x), 'connected');
  assert.equal(graph.sends.length, 0);
});

test('a direct confirmation between the workflow confirmation and its push does not answer twice', async () => {
  const x = await waitingEntry();
  await relayMessage(x, 'wamid.start-' + randomUUID());
  const appointmentId = await book(x);
  const { confirmFromN8nTool } = await import('../../src/tools/scheduling/confirm.js');
  const r = await confirmFromN8nTool({ tenantId: x.c.s.tenantId, clientId: x.c.s.clientId, workflowRef: WF },
    { appointmentId, bodyText: '{"source":"reminder"}' });
  assert.ok(r.ok && !r.accepted);
  const id = await tap(x, `confirm:${appointmentId}`, 'Confirmar');
  assert.equal(await relayMessage(x, id), 'human');
  assert.equal(await connectionState(x), 'connected');
  assert.equal(await confirmEvents(appointmentId), 1);
  assert.equal(await lastTurn(x), undefined);
  await deliver(x, { type: 'text', text: { body: 'Hola' } });
  const graph = fakeGraph(metaOk);
  await runTurns(x, graph, new ScriptedModel(['Hola, ¿en qué te ayudo?']));
  assert.equal(graph.sends.length, 1, 'the next unrelated message gets its own answer');
});
