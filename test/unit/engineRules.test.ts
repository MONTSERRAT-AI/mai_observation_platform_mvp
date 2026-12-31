import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  budgetDayStart, compareInbound, confirmGate, dueAtAfter, ENGINE_RULES, expiredLeaseOutcome, HISTORY_LIMITS, inboundOpensTurn, isStale,
  STALE_NOTE, TYPING_RENEW_MS, usageGate, whoAnswersGate,
} from '../../src/engine/rules.js';
import { ManualClock } from '../../src/engine/clock.js';
import { engineAvailability, engineClientIds, engineShadowClientIds, shadowAvailability } from '../../src/assistant/mode.js';
import { engineHealthBody } from '../../src/engine/health.js';
import type { EngineHealth } from '../../src/engine/runtime.js';

/**
 * saas-3.4a — the engine's rules R1–R10, D1 and D12 as pure functions, on a simulated clock
 * (design saas-1 §6.2, §6.3, §6.6, §13.5). The database half (the queue) is in
 * test/integration/engineQueue.test.ts.
 */

const C = '11111111-2222-4333-8444-555555555555';
const clock = () => new ManualClock(Date.UTC(2001, 0, 15, 15, 0, 0));

test('the numbers are the design\'s', () => {
  assert.equal(ENGINE_RULES.groupWaitMs, 7_000);
  assert.equal(ENGINE_RULES.leaseMs, 120_000);
  assert.equal(ENGINE_RULES.leaseRenewMs, 30_000);
  assert.equal(ENGINE_RULES.maxAttempts, 3);
  assert.equal(ENGINE_RULES.staleAfterMs, 60 * 60_000);
  assert.equal(ENGINE_RULES.stuckAfterMs, 3 * 60_000);
  assert.equal(ENGINE_RULES.turnsPerConversationHour, 30);
  assert.equal(ENGINE_RULES.dailyBudgetUsd, 2);
  assert.equal(ENGINE_RULES.instanceConcurrency, 10);
  assert.equal(ENGINE_RULES.clientConcurrency, 5);
  assert.deepEqual(HISTORY_LIMITS, { messages: 50, charsPerMessage: 2_000, charsTotal: 24_000 });
  assert.equal(TYPING_RENEW_MS, 20_000);
});

test('R1: the wait runs 7 s from the LAST message', () => {
  const c = clock();
  const first = c.now();
  assert.equal(dueAtAfter(first).getTime() - first.getTime(), 7_000);
  const second = c.advance(3_000);
  assert.equal(dueAtAfter(second).getTime() - first.getTime(), 10_000);
});

test('R9 + R10: only a NEW customer TEXT opens or extends a turn', () => {
  assert.deepEqual(inboundOpensTurn({ deduped: false, sender: 'user', contentType: 'text' }), { open: true });
  assert.deepEqual(inboundOpensTurn({ deduped: true, sender: 'user', contentType: 'text' }), { open: false, reason: 'duplicate' });
  for (const contentType of ['image', 'audio', 'button', 'reaction', 'sticker', 'video', 'document', 'location', 'unsupported']) {
    assert.deepEqual(inboundOpensTurn({ deduped: false, sender: 'user', contentType }), { open: false, reason: 'not_customer_text' }, contentType);
  }
  assert.deepEqual(inboundOpensTurn({ deduped: false, sender: 'bot', contentType: 'text' }), { open: false, reason: 'not_customer_text' });
  assert.deepEqual(inboundOpensTurn({ deduped: false, sender: 'human_agent', contentType: 'text' }), { open: false, reason: 'not_customer_text' });
  // A duplicate is reported as a duplicate even when it is not text (nothing moves either way).
  assert.deepEqual(inboundOpensTurn({ deduped: true, sender: 'user', contentType: 'image' }), { open: false, reason: 'duplicate' });
});

test('R8: Meta time, then arrival, then id', () => {
  const t = (ms: number) => new Date(Date.UTC(2001, 0, 1) + ms);
  const a = { id: 'b', occurredAt: t(0), createdAt: t(500) };
  const b = { id: 'a', occurredAt: t(0), createdAt: t(900) };
  const c = { id: 'c', occurredAt: t(-1_000), createdAt: t(2_000) }; // delivered late by Meta, written earlier
  const d = { id: 'a', occurredAt: t(0), createdAt: t(500) };
  assert.deepEqual([a, b, c, d].sort(compareInbound).map((x) => `${x.id}@${x.createdAt.getTime() - t(0).getTime()}`), ['c@2000', 'a@500', 'b@500', 'a@900']);
});

test('R5: strict — anything unreadable, not the bot\'s, or not the expected switch means «do not answer»', () => {
  const ok = { kind: 'live' as const, owned: true, conversationMode: 'bot', switchMode: 'mai', engineAvailable: true };
  assert.deepEqual(whoAnswersGate(ok), { ok: true });
  assert.deepEqual(whoAnswersGate({ ...ok, conversationMode: 'pending' }), { ok: false, code: 'not_bot' });
  assert.deepEqual(whoAnswersGate({ ...ok, conversationMode: 'human' }), { ok: false, code: 'not_bot' });
  // n8n's two lenient checks treated an empty mode as 'bot'; the engine does not.
  assert.deepEqual(whoAnswersGate({ ...ok, conversationMode: '' }), { ok: false, code: 'not_bot' });
  assert.deepEqual(whoAnswersGate({ ...ok, conversationMode: null }), { ok: false, code: 'unreadable' });
  assert.deepEqual(whoAnswersGate({ ...ok, switchMode: null }), { ok: false, code: 'unreadable' });
  assert.deepEqual(whoAnswersGate({ ...ok, engineAvailable: null }), { ok: false, code: 'unreadable' });
  assert.deepEqual(whoAnswersGate({ ...ok, owned: null }), { ok: false, code: 'unreadable' });
  assert.deepEqual(whoAnswersGate({ ...ok, owned: false }), { ok: false, code: 'not_owner' });
  assert.deepEqual(whoAnswersGate({ ...ok, switchMode: 'n8n' }), { ok: false, code: 'switch_off' });
  assert.deepEqual(whoAnswersGate({ ...ok, switchMode: 'shadow' }), { ok: false, code: 'switch_off' });
  assert.deepEqual(whoAnswersGate({ ...ok, engineAvailable: false }), { ok: false, code: 'engine_unavailable' });
  // Shadow turns draft only while the client is on shadow.
  assert.deepEqual(whoAnswersGate({ ...ok, kind: 'shadow', switchMode: 'shadow' }), { ok: true });
  assert.deepEqual(whoAnswersGate({ ...ok, kind: 'shadow', switchMode: 'mai' }), { ok: false, code: 'switch_off' });
  // Replays never read the live switch.
  assert.deepEqual(whoAnswersGate({ ...ok, kind: 'replay', switchMode: null, engineAvailable: null }), { ok: true });
});

test('R6: lease first, then who answers, then «a newer text?»', () => {
  const yes = { ok: true } as const;
  assert.deepEqual(confirmGate({ leaseHeld: true, whoAnswers: yes, newerInbound: false }), { action: 'proceed' });
  assert.deepEqual(confirmGate({ leaseHeld: true, whoAnswers: yes, newerInbound: true }), { action: 'superseded' });
  assert.deepEqual(confirmGate({ leaseHeld: true, whoAnswers: { ok: false, code: 'not_bot' }, newerInbound: true }), { action: 'skipped_mode', code: 'not_bot' });
  assert.deepEqual(confirmGate({ leaseHeld: false, whoAnswers: yes, newerInbound: false }), { action: 'lost_lease' });
});

test('§6.3: a dead running turn is retried up to 3 attempts; a dead SENDING turn is never resent', () => {
  assert.equal(expiredLeaseOutcome({ status: 'running', attemptNo: 1 }), 'retry');
  assert.equal(expiredLeaseOutcome({ status: 'running', attemptNo: 2 }), 'retry');
  assert.equal(expiredLeaseOutcome({ status: 'running', attemptNo: 3 }), 'failed');
  for (const attemptNo of [1, 2, 3]) assert.equal(expiredLeaseOutcome({ status: 'sending', attemptNo }), 'unknown');
});

test('D1: older than 60 minutes goes to a person, with a note a person reads', () => {
  const c = clock();
  const last = c.now();
  c.advance(60 * 60_000);
  assert.equal(isStale(last, c.now()), false);
  c.advance(1);
  assert.equal(isStale(last, c.now()), true);
  assert.match(STALE_NOTE, /no pudo responder a tiempo/);
});

test('D12: 30 turns an hour per conversation, a daily budget per client (2 USD by default)', () => {
  const base = { turnsLastHour: 0, turnsPerHour: 30, spentTodayUsd: 0, dailyBudgetUsd: 2 };
  assert.deepEqual(usageGate(base), { ok: true });
  assert.deepEqual(usageGate({ ...base, turnsLastHour: 29 }), { ok: true });
  const hour = usageGate({ ...base, turnsLastHour: 30 });
  assert.ok(!hour.ok && hour.code === 'conversation_hourly_cap' && /30 turnos en una hora/.test(hour.note));
  assert.deepEqual(usageGate({ ...base, spentTodayUsd: 1.99 }), { ok: true });
  const day = usageGate({ ...base, spentTodayUsd: 2 });
  assert.ok(!day.ok && day.code === 'client_daily_budget' && /2 USD/.test(day.note));
  assert.equal(budgetDayStart(new Date(Date.UTC(2001, 4, 2, 23, 59))).toISOString(), '2001-05-02T00:00:00.000Z');
});

test('missing Railway context cannot serve live clients; staging serves only the designated test client', async () => {
  const prod = { MAI_ENV: 'production', MAI_ENGINE_TEST_CLIENT_IDS: C };
  assert.deepEqual(await engineClientIds(prod), []);
  assert.deepEqual(await engineClientIds({ MAI_ENGINE_TEST_CLIENT_IDS: C }), []); // unset MAI_ENV = production for the engine
  assert.deepEqual(await engineClientIds({ MAI_ENV: 'staging', RAILWAY_ENVIRONMENT_NAME: 'production', MAI_ENGINE_TEST_CLIENT_IDS: C }), []);
  assert.deepEqual(await engineClientIds({ MAI_ENV: 'staging', MAI_ENGINE_TEST_CLIENT_IDS: ` ${C.toUpperCase()}, not-a-uuid,` }), [C]);
  assert.deepEqual(await engineClientIds({ MAI_ENV: 'staging' }), []);
  // Same answer as the switch's guard.
  assert.equal(engineAvailability(C, prod).available, false);
  assert.equal(engineAvailability(C, { MAI_ENV: 'staging', MAI_ENGINE_TEST_CLIENT_IDS: C }).available, true);
});

const health = (over: Partial<EngineHealth> = {}): EngineHealth => ({
  status: 'idle', idleReason: 'agent_not_built', startedAt: new Date(0).toISOString(), lastTickAt: new Date(Date.UTC(2001, 0, 1, 0, 0, 0)).toISOString(),
  lastTickOk: true, consecutiveTickErrors: 0, inFlight: 0, clients: 0, oldestDueAgeMs: 0, counts: {}, ...over,
});
const at = new Date(Date.UTC(2001, 0, 1, 0, 0, 5));

test('/health: idle on purpose is healthy; a stalled loop, a dead database or a queue 2 minutes behind is not', async () => {
  const ok = await engineHealthBody(health(), at, {}, async () => 1);
  assert.equal(ok.ok, true);
  assert.equal(ok.service, 'engine');
  assert.equal(ok.idleReason, 'agent_not_built');
  assert.deepEqual((await engineHealthBody(health(), at, {}, async () => { throw new Error('down'); })).problems, ['database']);
  assert.deepEqual((await engineHealthBody(health({ lastTickAt: new Date(at.getTime() - 31_000).toISOString() }), at, {}, async () => 1)).problems, ['loop_stalled']);
  assert.deepEqual((await engineHealthBody(health({ lastTickAt: null }), at, {}, async () => 1)).problems, ['loop_stalled']);
  assert.deepEqual((await engineHealthBody(health({ oldestDueAgeMs: 120_001 }), at, {}, async () => 1)).problems, ['queue_behind']);
  assert.deepEqual((await engineHealthBody(health({ status: 'error' }), at, {}, async () => 1)).problems, ['tick_errors']);
  assert.deepEqual((await engineHealthBody(health({ status: 'stopping' }), at, {}, async () => 1)).problems, ['stopping']);
  // Codes and counts only.
  assert.doesNotMatch(JSON.stringify(ok), /token|phone|text/i);
});

// ── source guards ───────────────────────────────────────────────────────────────────────────────

const read = (p: string) => readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8');

test('the Engine service takes turns only for engineClientIds(); its agent needs its own key; its sender needs Meta\'s base variables', () => {
  const main = read('src/engineMain.ts');
  assert.match(main, /clientIds: \(\) => engineClientIds\(\)/);
  // saas-3.4b: the agent exists only with the engine's own key (never the meetings OPENAI_API_KEY).
  assert.match(main, /process\.env\.ENGINE_OPENAI_API_KEY/);
  assert.doesNotMatch(main, /process\.env\.OPENAI_API_KEY/);
  assert.match(main, /const agent = apiKey\s*\?\s*new EngineAgent\(/);
  assert.match(main, /:\s*null;/);
  // saas-3.4c: the sender exists only with Meta's base configuration (else every turn is a draft).
  assert.match(main, /const sender = readMetaBaseConfiguration\(\) \? new WhatsappReplySender\(\) : null;/);
  assert.match(main, /\n  sender,\n/);
  assert.match(main, /installFetchGuard\(\);[\s\S]*initSentry\(\{ service: 'engine' \}\)/);
  const pkg = JSON.parse(read('package.json')) as { scripts: Record<string, string> };
  assert.equal(pkg.scripts['start:engine'], 'node dist/engineMain.js');
});

test('only the queue writes the queue: no other module moves a turn to running or sending', () => {
  const runtime = read('src/engine/runtime.ts');
  assert.doesNotMatch(runtime, /status\s*=\s*'(running|sending)'/);
  const queue = read('src/engine/queue.ts');
  assert.match(queue, /SET status = 'running'/);
  assert.match(queue, /SET status = 'sending'/);
});

test('a turn that started sending is never resent or aborted', () => {
  const runtime = read('src/engine/runtime.ts');
  assert.match(runtime, /if \(!r\.sending\) r\.abort\.abort/);
  const queue = read('src/engine/queue.ts');
  // Recovery only ever re-claims 'running' turns.
  assert.match(queue, /OR \(t\.status = 'running' AND t\.lease_until < \$2 AND t\.attempt_no < \$4\)/);
  assert.doesNotMatch(queue, /t\.status = 'sending' AND t\.lease_until < \$2 AND t\.attempt_no/);
});

test('saas-3.6 R5 for the handoff notice: only an escalated conversation nobody took (exactly pending) passes', () => {
  const ok = { kind: 'live' as const, owned: true, conversationMode: 'pending', switchMode: 'mai', engineAvailable: true, expectMode: 'pending' as const };
  assert.deepEqual(whoAnswersGate(ok), { ok: true });
  assert.deepEqual(whoAnswersGate({ ...ok, conversationMode: 'human' }), { ok: false, code: 'not_bot' }, 'a person handles it: no notice');
  assert.deepEqual(whoAnswersGate({ ...ok, conversationMode: 'bot' }), { ok: false, code: 'not_bot' }, 'no escalation happened: no notice');
  assert.deepEqual(whoAnswersGate({ ...ok, switchMode: 'n8n' }), { ok: false, code: 'switch_off' });
  assert.deepEqual(whoAnswersGate({ ...ok, owned: false }), { ok: false, code: 'not_owner' });
});

// ── saas-S: shadow ──────────────────────────────────────────────────────────────────────────────

test('saas-S: shadow is allowed by MAI_ENGINE_SHADOW_CLIENT_IDS in production and staging; the staging test client too; production eligibility does not grant shadow access', () => {
  const C = '22222222-2222-4222-8222-222222222222';
  const prod = { RAILWAY_ENVIRONMENT_NAME: 'production', MAI_ENGINE_SHADOW_CLIENT_IDS: ` ${C.toUpperCase()} , not-a-uuid`, MAI_ENGINE_TEST_CLIENT_IDS: C };
  assert.deepEqual(engineShadowClientIds(prod), [C]);
  assert.equal(shadowAvailability(C, prod).available, true);
  assert.equal(engineAvailability(C, prod).available, true);
  assert.equal(shadowAvailability(C, { RAILWAY_ENVIRONMENT_NAME: 'production' }).available, false);
  assert.equal(shadowAvailability(C, { RAILWAY_ENVIRONMENT_NAME: 'production', MAI_ENGINE_TEST_CLIENT_IDS: C }).available, false, 'the staging variable means nothing in production');
  assert.equal(shadowAvailability(C, { MAI_ENV: 'staging', MAI_ENGINE_TEST_CLIENT_IDS: C }).code, 'staging_test_client');
  assert.equal(shadowAvailability(C, { MAI_ENV: 'staging' }).code, 'not_shadow_client');
});

test('saas-S: a shadow turn checks the conversation mode only when it is taken; the switch, the owner and the list always', () => {
  const base = { kind: 'shadow' as const, owned: true, switchMode: 'shadow', engineAvailable: true };
  assert.deepEqual(whoAnswersGate({ ...base, conversationMode: 'human', atClaim: true }), { ok: false, code: 'not_bot' });
  assert.deepEqual(whoAnswersGate({ ...base, conversationMode: 'pending' }), { ok: true });
  assert.deepEqual(whoAnswersGate({ ...base, conversationMode: 'human' }), { ok: true });
  assert.deepEqual(whoAnswersGate({ ...base, conversationMode: 'bot', switchMode: 'n8n' }), { ok: false, code: 'switch_off' });
  assert.deepEqual(whoAnswersGate({ ...base, conversationMode: 'bot', switchMode: 'mai' }), { ok: false, code: 'switch_off' });
  assert.deepEqual(whoAnswersGate({ ...base, conversationMode: 'bot', engineAvailable: false }), { ok: false, code: 'engine_unavailable' });
  assert.deepEqual(whoAnswersGate({ ...base, conversationMode: 'bot', owned: false }), { ok: false, code: 'not_owner' });
  assert.deepEqual(whoAnswersGate({ ...base, conversationMode: null }), { ok: false, code: 'unreadable' });
  // A live turn keeps the strict rule at every check.
  assert.deepEqual(whoAnswersGate({ ...base, kind: 'live', switchMode: 'mai', conversationMode: 'pending' }), { ok: false, code: 'not_bot' });
});
