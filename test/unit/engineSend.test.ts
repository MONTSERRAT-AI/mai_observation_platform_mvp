import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { assemblePrompt, assembleTools } from '../../src/agentProfile/assemble.js';
import type { BusinessSnapshot } from '../../src/agentProfile/business.js';
import { CORE_V1 } from '../../src/agentProfile/core/v1.js';
import { BARBERIA_V1 } from '../../src/agentProfile/packs/barberia.js';
import { parseProfilePayload } from '../../src/agentProfile/schema.js';
import { TEST_CLIENT_STAFF, TEST_CLIENT_V1_PAYLOAD } from '../../src/agentProfile/testClientV1.js';
import { engineModelEgressDecision, engineRecipientAllowed, fetchForEngineModel, stagingEngineClientList, stagingEngineRecipientList } from '../../src/egress.js';
import { ModelCallError, OpenAIResponsesProvider } from '../../src/engine/provider.js';

/**
 * saas-3.4c — the send piece's pure parts: the two staging rules of the engine (the model only for
 * the test clients, WhatsApp only to test phones), the test client's configuration (its own
 * fictional values, nothing of Gallery's), and source guards.
 */

const ROOT = new URL('../../', import.meta.url).pathname;
const read = (p: string) => readFileSync(`${ROOT}${p}`, 'utf8');
const TEST = '63854347-ad5b-44b4-be56-19355b54ba60';
const OTHER = '11111111-1111-4111-8111-111111111111';
const staging = { MAI_ENV: 'staging', MAI_ENGINE_TEST_CLIENT_IDS: `${TEST}, not-a-uuid`, STAGING_ENGINE_RECIPIENT_ALLOW: '+573001112233, 573004445566 ,CO.123' };

// ── staging: the model ─────────────────────────────────────────────────────────────────────────

test('model door: only https://api.openai.com; in staging only for a client in MAI_ENGINE_TEST_CLIENT_IDS', () => {
  assert.deepEqual(stagingEngineClientList(staging), [TEST]);
  assert.deepEqual(engineModelEgressDecision('https://api.openai.com/v1/responses', TEST, staging), { allowed: true });
  assert.deepEqual(engineModelEgressDecision('https://api.openai.com/v1/responses', TEST.toUpperCase(), staging), { allowed: true });
  assert.deepEqual(engineModelEgressDecision('https://api.openai.com/v1/responses', OTHER, staging), { allowed: false, host: 'api.openai.com' });
  assert.deepEqual(engineModelEgressDecision('https://api.openai.com/v1/responses', TEST, { MAI_ENV: 'staging' }), { allowed: false, host: 'api.openai.com' });
  // Production: the host is still pinned (the engine takes no turn there anyway).
  assert.deepEqual(engineModelEgressDecision('https://api.openai.com/v1/responses', OTHER, {}), { allowed: true });
  assert.deepEqual(engineModelEgressDecision('https://evil.example/v1/responses', TEST, {}), { allowed: false, host: 'evil.example' });
  assert.deepEqual(engineModelEgressDecision('http://api.openai.com/v1/responses', TEST, {}), { allowed: false, host: 'api.openai.com' });
  assert.deepEqual(engineModelEgressDecision('not a url', TEST, {}), { allowed: false, host: null });
});

test('model door blocks before the network; the provider reports it as model_blocked (never retried)', async () => {
  let called = 0;
  const fetcher = (async () => { called += 1; return new Response('{}'); }) as typeof fetch;
  await assert.rejects(fetchForEngineModel('https://api.openai.com/v1/responses', {}, OTHER, fetcher, staging), /Bloqueado/);
  assert.equal(called, 0);

  const saved = { ...process.env };
  try {
    Object.assign(process.env, { MAI_ENV: 'staging', MAI_ENGINE_TEST_CLIENT_IDS: TEST });
    const p = new OpenAIResponsesProvider({ apiKey: 'sk-test' });
    await assert.rejects(
      p.respond({ instructions: 'S', input: [], tools: [], timeoutMs: 5_000, clientId: OTHER }),
      (e: unknown) => e instanceof ModelCallError && e.code === 'blocked' && !e.rateLimited && e.retries === 0,
    );
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
});

// ── staging: the recipients ────────────────────────────────────────────────────────────────────

test('recipient rule: in staging only STAGING_ENGINE_RECIPIENT_ALLOW (phones without «+», or BSUIDs); everyone outside staging', () => {
  assert.deepEqual(stagingEngineRecipientList(staging), ['573001112233', '573004445566', 'CO.123']);
  assert.equal(engineRecipientAllowed('573001112233', staging), true);
  assert.equal(engineRecipientAllowed('+573004445566', staging), true);
  assert.equal(engineRecipientAllowed('CO.123', staging), true);
  assert.equal(engineRecipientAllowed('573009999999', staging), false);
  assert.equal(engineRecipientAllowed('', staging), false);
  assert.equal(engineRecipientAllowed('573001112233', { MAI_ENV: 'staging' }), false, 'empty list = nobody');
  assert.equal(engineRecipientAllowed('573009999999', {}), true);
  // A staging service that forgot MAI_ENV is still staging (Railway's own name).
  assert.equal(engineRecipientAllowed('573009999999', { RAILWAY_ENVIRONMENT_NAME: 'staging' }), false);
});

// ── the test client's configuration ────────────────────────────────────────────────────────────

const testBusiness: BusinessSnapshot = {
  clientName: 'MONTSERRAT_AI', siteId: '00000000-0000-4000-8000-000000000009', siteAddress: null, timeZone: 'America/Bogota', activeSites: 1,
  sites: { sites: [], closures_window_days: 14 },
};
const testProfile = { versionId: null, payload: TEST_CLIENT_V1_PAYLOAD, coreVersion: 'core@1', packVersion: 'barberia@1' };

test('the test client\'s configuration is valid for core@1 and carries none of Gallery\'s values', () => {
  assert.ok(parseProfilePayload(TEST_CLIENT_V1_PAYLOAD).ok);
  assert.deepEqual(CORE_V1.support(TEST_CLIENT_V1_PAYLOAD, { activeSites: 1, pack: BARBERIA_V1 }), []);
  const out = assemblePrompt({
    profile: testProfile, business: testBusiness,
    turn: { context: { version: 1, mode: 'bot', conversation_id: 'c', through_message_id: 'm', history_is_authorization: false, messages: [], truncated: false }, currentText: 'hola', conversationId: 'c', messageId: 'm', now: new Date() },
  });
  const tools = JSON.stringify(assembleTools({ profile: testProfile, business: testBusiness }).tools);
  const all = `${out.system}\n${out.user}\n${tools}`;
  assert.match(out.system, /Eres Mai, el recepcionista virtual de MONTSERRAT_AI/);
  assert.match(out.system, /Calle de Prueba #1-23, Bogotá \(dirección ficticia\)/);
  for (const name of TEST_CLIENT_STAFF) assert.ok(all.includes(name), name);
  for (const gallery of ['Gallery', 'Nick', 'Falla', 'Fede', 'Padre G', 'Calle 77a', 'casa de los creadores', 'thisisgallery']) {
    assert.ok(!all.includes(gallery), `«${gallery}» must not appear`);
  }
});

// ── source guards ──────────────────────────────────────────────────────────────────────────────

test('the engine sends through the WhatsApp connection door, checks the recipient first and shares the Inbox\'s Graph call', () => {
  const sender = read('src/engine/sender.ts');
  assert.match(sender, /fetchForWhatsappConnection\(/);
  assert.match(sender, /engineRecipientAllowed\(/);
  assert.match(sender, /metaTextBody\(/);
  assert.match(sender, /readMetaTextResponse\(/);
  assert.doesNotMatch(sender, /\bfetch\(/, 'no raw fetch: only the egress door');
  assert.doesNotMatch(sender, /console\.|logger\./, 'the sender never logs (tokens, phones, text)');
  // The prepare step (recipient rule) runs before the Inbox row is stored and before any call.
  assert.ok(sender.indexOf('const p = await this.prepare(turn);') < sender.indexOf('await insertMessage('));
  const provider = read('src/engine/provider.ts');
  assert.match(provider, /fetchForEngineModel\(url, init, req\.clientId\)/);
  assert.doesNotMatch(provider, /\?\? fetch\b/, 'no fallback to the global fetch');
  const sendText = read('src/inboxChannels/sendText.ts');
  assert.match(sendText, /body:metaTextBody\(recipient,input\.text,input\.messageId\)/);
  assert.match(sendText, /return await readMetaTextResponse\(response\);/);
});

test('the test-client script refuses outside staging and outside MAI_ENGINE_TEST_CLIENT_IDS, and never touches the switch', () => {
  const mod = read('src/saas/engineTestClient.ts');
  assert.match(mod, /assistantEnvironment\(env\) !== 'staging'/);
  assert.match(mod, /engineTestClientIds\(env\)\.includes\(/);
  assert.doesNotMatch(mod, /(INSERT INTO|UPDATE|DELETE FROM)\s+(client_assistant_settings|inbox_channel_accounts|sites|clients)\b/);
  const pkg = JSON.parse(read('package.json')) as { scripts: Record<string, string> };
  assert.equal(pkg.scripts['saas:engine-test-client'], 'tsx src/scripts/engineTestClient.ts');
});
