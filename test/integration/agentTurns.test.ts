import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { query } from '../../src/db/client.js';
import { appendStep, capPayload, createTurn, finishTurn, getTurn, monthlyUsage, PAYLOAD_MAX_BYTES, purgeTurnPayloads, TurnScopeError } from '../../src/agentTurns/repository.js';
import { cleanupTenant, closeDb, seedScenario, seedWorkflow, type Scenario } from './fixtures.js';

/**
 * saas-2.7 — the turn log tables (design saas-1 §11.1, appendix A-4). Nothing writes them in
 * production yet (the engine, 3.4, will); this proves the shape 3.4 inherits:
 *  - a turn records who/where, the burst and history as message REFERENCES, each step with its
 *    timing and texts, the reply, the totals summed from the model calls, and how it ended;
 *  - isolation: a turn opens only on a conversation the owner resolver gives to THAT client; steps
 *    and reads are refused across clients and tenants; the database itself refuses a step pointing
 *    at another client's turn and a connection of another client;
 *  - one waiting and one running turn per conversation, at most;
 *  - 64 KB payload cap; the 90-day purge keeps the numbers;
 *  - monthly usage counts live turns only (shadow / replay excluded).
 */

let s: Scenario;
let other: Scenario;
let conv: string;
let convOther: string;
let msgIn: string;
let msgOut: string;

before(async () => {
  s = await seedScenario({});
  other = await seedScenario({});
  const wf = `wf-turns-${randomUUID().slice(0, 8)}`;
  await seedWorkflow(s.tenantId, s.clientId, wf);
  conv = (await query<{ id: string }>(`INSERT INTO conversations (tenant_id, n8n_workflow_id, conversation_ref) VALUES ($1, $2, 'c-1') RETURNING id`, [s.tenantId, wf])).rows[0].id;
  const wfB = `wf-turns-b-${randomUUID().slice(0, 8)}`;
  await seedWorkflow(s.tenantId, s.otherClientId, wfB);
  convOther = (await query<{ id: string }>(`INSERT INTO conversations (tenant_id, n8n_workflow_id, conversation_ref) VALUES ($1, $2, 'c-2') RETURNING id`, [s.tenantId, wfB])).rows[0].id;
  msgIn = (await query<{ id: string }>(`INSERT INTO handoff_messages (tenant_id, conversation_id, sender, text, status, occurred_at) VALUES ($1, $2, 'user', 'hola', 'received', now()) RETURNING id`, [s.tenantId, conv])).rows[0].id;
  msgOut = (await query<{ id: string }>(`INSERT INTO handoff_messages (tenant_id, conversation_id, sender, text, status, occurred_at) VALUES ($1, $2, 'bot', '¡Hola!', 'sent', now()) RETURNING id`, [s.tenantId, conv])).rows[0].id;
});

after(async () => {
  await cleanupTenant(s.tenantId);
  await cleanupTenant(other.tenantId);
  await closeDb();
});

const now = () => new Date();
const window = () => ({ dueAt: new Date(Date.now() + 7000), firstInboundAt: now(), lastInboundAt: now() });

test('a full turn: references, steps, reply, totals from the model calls, and how it ended', async () => {
  const { id } = await createTurn({ tenantId: s.tenantId, clientId: s.clientId, conversationId: conv, siteId: s.siteId, ...window(), inboundMessageIds: [msgIn] });
  await appendStep({
    tenantId: s.tenantId, clientId: s.clientId, turnId: id, seq: 0, kind: 'model_call', name: 'responses.create', startedAt: now(), durationMs: 1200, ok: true,
    payload: { input: 'prompt armado…', output: '¡Hola!' },
    model: { provider: 'openai', model: 'gpt-x', requestId: 'req_1', tokensIn: 1000, tokensCached: 800, tokensOut: 50, tokensReasoning: 10, tariff: { in: 1.25e-6, out: 1e-5 }, costUsd: 0.0021 },
  });
  await appendStep({ tenantId: s.tenantId, clientId: s.clientId, turnId: id, seq: 1, kind: 'tool_call', name: 'consultar_disponibilidad', startedAt: now(), durationMs: 80, ok: false, errorCode: 'tool_timeout', payload: { input: { fecha: 'mañana' } } });
  await appendStep({
    tenantId: s.tenantId, clientId: s.clientId, turnId: id, seq: 2, kind: 'model_call', name: 'responses.create', startedAt: now(), durationMs: 900, ok: true,
    model: { provider: 'openai', model: 'gpt-x', tokensIn: 500, tokensCached: 0, tokensOut: 20, tokensReasoning: 0, tariff: { in: 1.25e-6, out: 1e-5 }, costUsd: 0.0008 },
  });
  await appendStep({ tenantId: s.tenantId, clientId: s.clientId, turnId: id, seq: 3, kind: 'send', name: 'whatsapp.send', startedAt: now(), durationMs: 300, ok: true });
  assert.equal(await finishTurn({
    tenantId: s.tenantId, clientId: s.clientId, turnId: id, status: 'sent', replyMessageId: msgOut, contextMessageIds: [msgIn],
    versions: { core: 'core@1', pack: 'barberia@1', promptHash: 'a'.repeat(64) },
    timings: { from_first_inbound_ms: 9500, from_last_inbound_ms: 9500, wait_ms: 7000, model_ms: 2100, tools_ms: 80, send_ms: 300 },
  }), true);
  const row = (await query<Record<string, any>>(`SELECT * FROM agent_turns WHERE id=$1`, [id])).rows[0];
  assert.equal(row.status, 'sent');
  assert.deepEqual([row.tokens_in, row.tokens_cached, row.tokens_out, row.tokens_reasoning], [1500, 800, 70, 10]);
  assert.equal(Number(row.cost_usd), 0.0029);
  assert.deepEqual(row.inbound_message_ids, [msgIn]);
  assert.deepEqual(row.context_message_ids, [msgIn]);
  assert.equal(row.reply_message_id, msgOut);
  assert.equal(row.timings.wait_ms, 7000);
  assert.ok(row.finished_at);
  const t = await getTurn(s.tenantId, s.clientId, id);
  assert.deepEqual(t!.steps.map((x) => [x.seq, x.kind, x.ok]), [[0, 'model_call', true], [1, 'tool_call', false], [2, 'model_call', true], [3, 'send', true]]);
  const usage = await monthlyUsage(s.tenantId, s.clientId);
  assert.equal(usage[0].turns, 1);
  assert.equal(usage[0].replies, 1);
  assert.equal(Number(usage[0].cost_usd), 0.0029);
});

test('isolation: only the owning client opens, reads or extends a turn; the database refuses cross-client links', async () => {
  await assert.rejects(createTurn({ tenantId: s.tenantId, clientId: s.clientId, conversationId: convOther, ...window() }), TurnScopeError, 'another client\'s conversation');
  await assert.rejects(createTurn({ tenantId: other.tenantId, clientId: other.clientId, conversationId: conv, ...window() }), TurnScopeError, 'another tenant');
  const { id } = await createTurn({ tenantId: s.tenantId, clientId: s.otherClientId, conversationId: convOther, ...window() });
  assert.equal(await getTurn(s.tenantId, s.clientId, id), null);
  assert.equal(await getTurn(other.tenantId, other.clientId, id), null);
  await assert.rejects(appendStep({ tenantId: s.tenantId, clientId: s.clientId, turnId: id, seq: 0, kind: 'error', name: 'x', startedAt: now(), ok: false }), TurnScopeError);
  assert.equal(await finishTurn({ tenantId: s.tenantId, clientId: s.clientId, turnId: id, status: 'failed' }), false);
  // Below the repository: the composite foreign keys.
  await assert.rejects(query(`INSERT INTO agent_turn_steps (tenant_id, client_id, turn_id, seq, kind, name, started_at, ok) VALUES ($1, $2, $3, 0, 'error', 'x', now(), false)`, [s.tenantId, s.clientId, id]), /agent_turn_steps_turn_fk/);
  const acct = (await query<{ id: string }>(`INSERT INTO inbox_channel_accounts (tenant_id, client_id, kind, label) VALUES ($1, $2, 'whatsapp', 'B') RETURNING id`, [s.tenantId, s.otherClientId])).rows[0].id;
  await assert.rejects(query(`INSERT INTO agent_turns (tenant_id, client_id, conversation_id, channel_account_id, due_at, first_inbound_at, last_inbound_at) VALUES ($1, $2, $3, $4, now(), now(), now())`, [s.tenantId, s.clientId, conv, acct]), /agent_turns_channel_account_fk/);
  await assert.rejects(query(`INSERT INTO agent_turns (tenant_id, client_id, conversation_id, due_at, first_inbound_at, last_inbound_at) VALUES ($1, $2, $3, now(), now(), now())`, [other.tenantId, other.clientId, conv]), /agent_turns_conversation_fk/);
  await query(`DELETE FROM agent_turns WHERE id=$1`, [id]);
});

test('one waiting and one running-or-sending turn per conversation, at most (index widened in 3.4a)', async () => {
  const a = await createTurn({ tenantId: s.tenantId, clientId: s.clientId, conversationId: conv, ...window() });
  await assert.rejects(createTurn({ tenantId: s.tenantId, clientId: s.clientId, conversationId: conv, ...window() }), /agent_turns_one_waiting/);
  await query(`UPDATE agent_turns SET status='running' WHERE id=$1`, [a.id]);
  const b = await createTurn({ tenantId: s.tenantId, clientId: s.clientId, conversationId: conv, ...window() });
  await assert.rejects(query(`UPDATE agent_turns SET status='running' WHERE id=$1`, [b.id]), /agent_turns_one_active/);
  await query(`UPDATE agent_turns SET status='sending' WHERE id=$1`, [a.id]);
  await assert.rejects(query(`UPDATE agent_turns SET status='running' WHERE id=$1`, [b.id]), /agent_turns_one_active/);
  await query(`DELETE FROM agent_turns WHERE id = ANY($1::uuid[])`, [[a.id, b.id]]);
});

test('payloads: cut to 64 KB; the 90-day purge empties the texts and keeps the numbers', async () => {
  const big = { input: 'x'.repeat(200_000), output: 'y'.repeat(10) };
  const capped = capPayload(big)!;
  assert.ok(Buffer.byteLength(JSON.stringify(capped)) <= PAYLOAD_MAX_BYTES);
  assert.equal(capped.truncated, true);
  const { id } = await createTurn({ tenantId: s.tenantId, clientId: s.clientId, conversationId: conv, kind: 'shadow', ...window() });
  await appendStep({ tenantId: s.tenantId, clientId: s.clientId, turnId: id, seq: 0, kind: 'model_call', name: 'm', startedAt: now(), ok: true, payload: big,
    model: { provider: 'openai', model: 'gpt-x', tokensIn: 10, tokensCached: 0, tokensOut: 1, tokensReasoning: 0, tariff: {}, costUsd: 0.5 } });
  await finishTurn({ tenantId: s.tenantId, clientId: s.clientId, turnId: id, status: 'skipped_mode' });
  await query(`UPDATE agent_turn_steps SET created_at = now() - interval '91 days' WHERE turn_id=$1`, [id]);
  assert.ok((await purgeTurnPayloads()) >= 1);
  const step = (await query<{ payload: unknown; payload_purged_at: Date | null; tokens_in: number; cost_usd: string }>(`SELECT payload, payload_purged_at, tokens_in, cost_usd FROM agent_turn_steps WHERE turn_id=$1`, [id])).rows[0];
  assert.equal(step.payload, null);
  assert.ok(step.payload_purged_at);
  assert.equal(step.tokens_in, 10);
  assert.equal(Number(step.cost_usd), 0.5);
  // A shadow turn is never billed.
  const usage = await monthlyUsage(s.tenantId, s.clientId);
  assert.equal(usage[0].turns, 1, 'only the live turn of the first test');
  assert.equal(Number(usage[0].cost_usd), 0.0029);
});
