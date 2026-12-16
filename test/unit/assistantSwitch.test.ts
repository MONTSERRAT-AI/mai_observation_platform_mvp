import { strict as assert } from 'node:assert';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { assistantEnvironment, engineAvailability, engineClientIds } from '../../src/assistant/mode.js';
import { BRIDGE_MODE, afterInboundRegistered, bridgedContext, bridgedMode } from '../../src/assistant/bridge.js';
import { assistantModeConsequence } from '../../src/assistant/types.js';

/** saas-2.6 — the switch's pure rules and the source guards that keep it in one place. */

const C = '63854347-0000-4000-8000-000000000001';

test('production: no client has an engine unless it is on MAI_ENGINE_LIVE_CLIENT_IDS (saas-C2-3)', () => {
  for (const env of [
    {}, { MAI_ENV: 'production' }, { MAI_ENV: 'Production', MAI_ENGINE_TEST_CLIENT_IDS: C },
    { MAI_ENV: 'staging', RAILWAY_ENVIRONMENT_NAME: 'production', MAI_ENGINE_TEST_CLIENT_IDS: C },
    { MAI_ENV: 'stagin', MAI_ENGINE_TEST_CLIENT_IDS: C }, { RAILWAY_ENVIRONMENT_NAME: 'staging', MAI_ENGINE_TEST_CLIENT_IDS: C },
    { MAI_ENGINE_SHADOW_CLIENT_IDS: C }, { MAI_ENGINE_LIVE_CLIENT_IDS: 'not-a-uuid' }, { MAI_ENGINE_LIVE_CLIENT_IDS: '11111111-1111-4111-8111-111111111111' },
  ]) {
    assert.equal(assistantEnvironment(env), 'production', JSON.stringify(env));
    assert.deepEqual(engineAvailability(C, env).available, false, JSON.stringify(env));
    assert.equal(engineAvailability(C, env).code, 'not_live_client');
    assert.deepEqual(engineClientIds(env).includes(C), false, JSON.stringify(env));
  }
});

test('production: a client on MAI_ENGINE_LIVE_CLIENT_IDS has an engine and is in the Engine\'s claim list', () => {
  const env = { MAI_ENV: 'production', MAI_ENGINE_LIVE_CLIENT_IDS: ` ${C.toUpperCase()} , junk, 11111111-1111-4111-8111-111111111111 ` };
  assert.equal(engineAvailability(C, env).available, true);
  assert.equal(engineAvailability(C, env).code, 'live_client');
  assert.deepEqual(engineClientIds(env), [C, '11111111-1111-4111-8111-111111111111']);
  assert.equal(engineAvailability('22222222-2222-4222-8222-222222222222', env).code, 'not_live_client');
});

test('staging never reads the live list: only MAI\'s test client, so a copy of a real client cannot go live', () => {
  const env = { MAI_ENV: 'staging', RAILWAY_ENVIRONMENT_NAME: 'staging', MAI_ENGINE_LIVE_CLIENT_IDS: C };
  assert.equal(engineAvailability(C, env).code, 'not_test_client');
  assert.deepEqual(engineClientIds(env), []);
});

test('staging: only the listed test client has an engine', () => {
  const env = { MAI_ENV: 'staging', RAILWAY_ENVIRONMENT_NAME: 'staging', MAI_ENGINE_TEST_CLIENT_IDS: ` ${C.toUpperCase()} , other ` };
  assert.equal(engineAvailability(C, env).available, true);
  assert.equal(engineAvailability('11111111-1111-4111-8111-111111111111', env).code, 'not_test_client');
  assert.equal(engineAvailability(C, { MAI_ENV: 'staging' }).code, 'not_test_client');
});

test('bridge projections: only the relay changes what n8n reads, and never to an empty value', () => {
  assert.equal(BRIDGE_MODE, 'human');
  for (const m of ['bot', 'pending', 'human'] as const) {
    assert.equal(bridgedMode(m, { relay: false }), m);
    assert.equal(bridgedMode(m, { relay: true }), 'human');
  }
  const ctx = { version: 1, mode: 'bot', messages: [{ id: 'x' }], truncated: true, conversation_id: 'c' };
  assert.equal(bridgedContext(ctx, { relay: false }), ctx);
  assert.deepEqual(bridgedContext(ctx, { relay: true }), { ...ctx, mode: 'human', messages: [], truncated: false });
});

test('engine hook: off the bridge it queues nothing; on it, a queue failure never throws (saas-3.4a)', async () => {
  const base = { tenantId: 't', conversationId: 'c', messageId: 'm', sender: 'user' as const, contentType: 'text', deduped: false };
  assert.deepEqual(await afterInboundRegistered({ ...base, routing: { clientId: C, mode: 'n8n', relay: false } }), { triggered: false, reason: 'not_on_mai' });
  assert.deepEqual(await afterInboundRegistered({ ...base, deduped: true, routing: { clientId: C, mode: 'mai', relay: true } }), { triggered: false, reason: 'duplicate' });
  assert.deepEqual(await afterInboundRegistered({ ...base, contentType: 'image', routing: { clientId: C, mode: 'mai', relay: true } }), { triggered: false, reason: 'not_customer_text' });
  // The unit job has no database: queuing fails, and the hook says so instead of throwing.
  const r = await afterInboundRegistered({ ...base, routing: { clientId: C, mode: 'mai', relay: true } });
  assert.equal(r.triggered, false);
  assert.equal(!r.triggered && r.reason, 'enqueue_failed');
});

test('the confirmation says what happens to the messages, by name', () => {
  assert.ok(assistantModeConsequence('mai', 'Gallery').some((l) => /n8n deja de contestar los mensajes de Gallery/.test(l)));
  assert.ok(assistantModeConsequence('mai', 'Gallery').some((l) => /modo de cada conversación no cambia/.test(l)));
  assert.ok(assistantModeConsequence('n8n', 'Gallery').some((l) => /n8n vuelve a contestar/.test(l)));
});

// ── source guards ───────────────────────────────────────────────────────────────────────────────

const ROOT = new URL('../../', import.meta.url).pathname;
const read = (p: string) => readFileSync(join(ROOT, p), 'utf8');
function files(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(join(ROOT, dir))) {
    if (name === 'node_modules' || name === '.next' || name.startsWith('.')) continue;
    const rel = join(dir, name);
    if (statSync(join(ROOT, rel)).isDirectory()) files(rel, out);
    else if (/\.(ts|tsx)$/.test(name)) out.push(rel);
  }
  return out;
}

test('the switch is written ONLY by src/assistant/switch.ts (and the audit only inserted there)', () => {
  const writers = [...files('src'), ...files('web')].filter((f) => /(INSERT INTO|UPDATE|DELETE FROM)\s+client_assistant_settings/.test(read(f)));
  assert.deepEqual(writers, ['src/assistant/switch.ts']);
});

test('the bridge never writes a conversation (the Inbox keeps the real mode)', () => {
  const bridge = read('src/assistant/bridge.ts');
  assert.doesNotMatch(bridge, /\b(INSERT|UPDATE|DELETE)\b/);
  assert.doesNotMatch(bridge, /transitionMode|setMode/);
});

test('the three n8n routes answer through the bridge', () => {
  assert.match(read('web/app/api/handoff/v1/messages/route.ts'), /bridgedMode\(conversation\.mode, result\.assistant\.routing\)/);
  assert.match(read('web/app/api/handoff/v1/mode/route.ts'), /bridgedMode\(mode, routing\)/);
  assert.match(read('web/app/api/handoff/v1/context/route.ts'), /bridgedContext\(context, routing\)/);
});

test('the Dueño never gets the switch: the page builds it only for MAI staff, the route is staff-only', () => {
  const page = read('web/app/clients/[clientId]/whatsapp/page.tsx');
  assert.match(page, /staffViewer\s*\?\s*getClientById[\s\S]*buildAssistantSwitchView[\s\S]*:\s*Promise\.resolve\(null\)/);
  const route = read('web/app/api/whatsapp-connection/[clientId]/assistant-mode/route.ts');
  assert.equal((route.match(/staffOnly: true/g) ?? []).length, 2);
  assert.doesNotMatch(route, /staffOnly: false/);
});
