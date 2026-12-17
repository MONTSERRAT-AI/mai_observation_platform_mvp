import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { describe, test } from 'node:test';
import { createConnectionGraph, GraphUsageError, readGraphResponse } from '../../src/connections/graph.js';
import { syncOutcome } from '../../src/inboxChannels/coexistence.js';
import { parseMetaCoexistenceEvents } from '../../src/inboxChannels/coexistenceWebhook.js';
import { ON_PHONE_ONLY_TEXT, parseMetaWebhookEvents } from '../../src/inboxChannels/webhook.js';
import { evaluateApp } from '../../src/watcher/entryWatcher.js';

/**
 * saas-ES PR 3a — the coexistence receiving rules that need no database: Meta's sync answers, the one
 * new Graph POST, the watcher's coexistence-fields alarm, the parsing of the recorded payload
 * shapes, and the guard that keeps the receiver away from every trigger.
 */

const dir = new URL('../fixtures/meta-coexistence/', import.meta.url);
const fill = (raw: string) => raw.replace(/\{\{([A-Z0-9_]+)\}\}/g, (_, k: string) => ({
  WABA: '102030405060', PHONE_ID: '1079483095237963', BUSINESS: '573001112233', CUSTOMER: '573004445566', CUSTOMER2: '573007778899',
  TS: '1700000000', TS_LATER: '1700000005', TS_OLD: '1690000000', ID: 'fixture', ORIGINAL: 'wamid.original',
} as Record<string, string>)[k] ?? k);
const fixture = (name: string): unknown => JSON.parse(fill(readFileSync(new URL(`${name}.json`, dir), 'utf8')));
const answers = JSON.parse(readFileSync(new URL('sync-answers.json', dir), 'utf8')) as Record<string, { status: number; body: unknown }>;
const answer = (name: string) => readGraphResponse(new Response(JSON.stringify(answers[name].body), { status: answers[name].status }));
const NOW = new Date(1_700_000_100_000);

describe('sync answers', () => {
  test('accepted → requested with its id; 2593107 → done; 135000 → done unconfirmed; 2593108 → expired; no id or no answer → unknown', async () => {
    assert.deepEqual(syncOutcome(await answer('accepted')), { state: 'requested', code: null, requestId: 'sync-request-test' });
    assert.deepEqual(syncOutcome(await answer('already_requested')), { state: 'requested', code: 2593107, requestId: null });
    assert.deepEqual(syncOutcome(await answer('generic_135000')), { state: 'unconfirmed', code: 135000, requestId: null });
    assert.deepEqual(syncOutcome(await answer('window_ended')), { state: 'expired', code: 2593108, requestId: null });
    assert.deepEqual(syncOutcome(await answer('ok_without_request_id')), { state: 'unknown', code: null, requestId: null });
    assert.deepEqual(syncOutcome({ ok: false, kind: 'network' }), { state: 'unknown', code: null, requestId: null });
    assert.deepEqual(syncOutcome({ ok: false, kind: 'graph', status: 400, code: 100, subcode: null }), { state: 'error', code: 100, requestId: null });
  });
});

describe('the sync request POST', () => {
  const g = createConnectionGraph({ config: { appId: '1', appSecret: 's', graphVersion: 'v25.0', webhookVerifyToken: 'v' }, token: 't', phoneNumberId: '1079483095237963', fetcher: (async () => Response.json({ request_id: 'x' })) as typeof fetch });
  test('only {phone}/smb_app_data with exactly messaging_product + a known sync_type', async () => {
    assert.equal((await g.post('1079483095237963/smb_app_data', { messaging_product: 'whatsapp', sync_type: 'history' })).ok, true);
    assert.equal((await g.post('1079483095237963/smb_app_data', { messaging_product: 'whatsapp', sync_type: 'smb_app_state_sync' })).ok, true);
    for (const body of [undefined, {}, { messaging_product: 'whatsapp' }, { messaging_product: 'whatsapp', sync_type: 'everything' },
      { messaging_product: 'whatsapp', sync_type: 'history', override_callback_uri: 'https://x' }, { messaging_product: 'sms', sync_type: 'history' }]) {
      assert.throws(() => g.post('1079483095237963/smb_app_data', body as Record<string, unknown>), GraphUsageError, JSON.stringify(body));
    }
    assert.throws(() => g.post('1079483095237963/register', { pin: '123456' }), GraphUsageError, 'a coexistence number is never registered');
  });
});

describe('watcher: the coexistence fields', () => {
  const sub = (fields: string[]) => ({ data: [{ object: 'whatsapp_business_account', active: true, callback_url: 'https://n8n.example.test/webhook', fields: fields.map((name) => ({ name })) }] });
  const all = ['messages', 'history', 'smb_app_state_sync', 'smb_message_echoes'];
  test('missing fields raise a level alert only while a coexistence connection exists', () => {
    assert.equal(evaluateApp(sub(['messages']), null, {}, true).level, 'coexistence_fields_missing');
    assert.equal(evaluateApp(sub(['messages', 'history']), null, {}, true).level, 'coexistence_fields_missing');
    assert.equal(evaluateApp(sub(all), null, {}, true).level, null);
    assert.equal(evaluateApp(sub(['messages']), null, {}, false).level, null, 'no coexistence connection: messages alone is fine');
    assert.equal(evaluateApp(sub([]), null, {}, true).level, 'messages_field_missing', 'the messages field still comes first');
  });
  test('n8n rewriting the fields to messages only is also an edge change from the baseline', () => {
    const baseline = evaluateApp(sub(all), null, {}, true).observed;
    const r = evaluateApp(sub(['messages']), baseline, {}, true);
    assert.equal(r.changed, true);
    assert.equal(r.level, 'coexistence_fields_missing');
  });
});

describe('recorded payload shapes', () => {
  test('history and contacts are one queued event each; echoes one per message; none is a live message', () => {
    for (const [name, field] of [['history-phase0-chunk1', 'history'], ['history-declined', 'history'], ['contacts-add', 'smb_app_state_sync'], ['contacts-remove', 'smb_app_state_sync'],
      ['echo-text', 'smb_message_echoes'], ['echo-image', 'smb_message_echoes'], ['echo-edit', 'smb_message_echoes'], ['echo-revoke', 'smb_message_echoes']] as const) {
      const payload = fixture(name);
      const events = parseMetaCoexistenceEvents(payload, NOW);
      assert.equal(events.length, 1, name);
      assert.equal(events[0].field, field, name);
      assert.equal(events[0].phoneNumberId, '1079483095237963');
      assert.deepEqual(parseMetaWebhookEvents(payload, NOW), [], `${name} never enters the live entry`);
    }
    assert.match(parseMetaCoexistenceEvents(fixture('echo-text'), NOW)[0].key, /^smb_message_echoes:wamid\.echo\.text\./, 'echoes dedup by message id');
  });
  test('131060 is a live unsupported message whose Inbox text says it is only on the phone', () => {
    const [e] = parseMetaWebhookEvents(fixture('unsupported-131060'), NOW);
    assert.equal(e.kind, 'message');
    if (e.kind === 'message') {
      assert.equal(e.type, 'unsupported');
      assert.equal(e.text, ON_PHONE_ONLY_TEXT);
    }
    assert.deepEqual(parseMetaCoexistenceEvents(fixture('unsupported-131060'), NOW), []);
  });
});

describe('guard: the coexistence receiver never reaches a trigger', () => {
  const src = (p: string) => readFileSync(new URL(`../../src/${p}`, import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  for (const file of ['inboxChannels/coexistenceIngress.ts', 'inboxChannels/coexistence.ts', 'inboxChannels/coexistenceBatch.ts', 'inboxChannels/coexistenceWebhook.ts']) {
    test(file, () => {
      const code = src(file);
      for (const forbidden of ['registerInboundMessage', 'pipelineOnInboundMessage', 'afterInboundRegistered', 'enqueueInbound', 'outbound/emit', 'markWebhookVerified',
        'promoteToConnected', 'webhook_verified_at', 'last_user_message_at', 'raiseAlert', 'sendText', 'engine/']) {
        assert.ok(!code.includes(forbidden), `${file} must not use ${forbidden}`);
      }
      assert.ok(!/UPDATE conversations SET mode/.test(code.replace(/pauseForManual[\s\S]*?\n}\n/, '')), 'mode changes go through the chokepoint (the legacy manual-review pause excepted)');
    });
  }
});
