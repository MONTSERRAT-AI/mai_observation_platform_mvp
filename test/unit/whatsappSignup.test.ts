import { strict as assert } from 'node:assert';
import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { extrasFor, parseSignupEvent, SIGNUP_EXTRAS_V4, SIGNUP_EXTRAS_V4_COEXISTENCE, SIGNUP_MESSAGE_ORIGINS } from '../../src/connections/signupMessage.js';
import {
  cancelWhatsappSignup, completeWhatsappSignup, openSignupState, sealSignupState, signupLaunch, SIGNUP_COPY, SIGNUP_SESSION_MS,
} from '../../src/connections/signup.js';
import { encryptVersioned } from '../../src/crypto.js';

/**
 * saas-ES — the «Conectar WhatsApp» button's server half and Meta's popup messages:
 *  - the popup parser: only facebook.com origins, v4 FINISH / CANCEL / ERROR, coexistence refused;
 *  - Embedded Signup is off unless every signup variable is set (META_CHANNELS_ENABLED, config id, HTTPS);
 *  - the session state: sealed, bound to actor + tenant + client + session row, 15 minutes, unforgeable
 *    (the single use itself is a DB row: test/integration/whatsappSignup.test.ts);
 *  - refusals before the session is consumed: NO network call;
 *  - source contracts: the session layer never logs or reaches Meta itself; only the orchestrator
 *    (signupFinish.ts) does, through signupGraph.ts (test/unit/whatsappSignupFinish.test.ts).
 */

const T = '11111111-1111-4111-8111-111111111111';
const C = '22222222-2222-4222-8222-222222222222';
const U = 'user-owner-1';
const P = { tenantId: T, clientId: C, actorUserId: U };
const FB = 'https://www.facebook.com';
const WABA = '102030405060';
const PHONE = '1079483095237999';
const NOW = new Date(Date.now() + 60 * 60_000); // an injected clock, relative so it never becomes a time-bomb

const SIGNUP_ENV: NodeJS.ProcessEnv = {
  META_APP_ID: '1308753707747423', META_APP_SECRET: 'fake-secret', META_WEBHOOK_VERIFY_TOKEN: 'fake-verify', META_GRAPH_VERSION: 'v25.0',
  ENCRYPTION_KEY: '0'.repeat(64), META_CHANNELS_ENABLED: 'true', META_SIGNUP_CONFIG_ID: '1465903522188679', BETTER_AUTH_URL: 'https://mai.example',
};

// ── Meta's popup messages ───────────────────────────────────────────────────────────────────────

describe('popup messages (Embedded Signup v4, session info v3)', () => {
  const finish = (data: Record<string, unknown>) => ({ type: 'WA_EMBEDDED_SIGNUP', event: 'FINISH', data });

  test('FINISH gives the chosen account and number, from either facebook.com host, object or JSON string', () => {
    for (const origin of SIGNUP_MESSAGE_ORIGINS) {
      assert.deepEqual(parseSignupEvent(origin, finish({ waba_id: WABA, phone_number_id: PHONE })), { kind: 'finish', wabaId: WABA, phoneNumberId: PHONE, businessApp: false, event: 'FINISH' });
    }
    assert.deepEqual(parseSignupEvent(FB, JSON.stringify(finish({ waba_id: WABA, phone_number_id: PHONE }))), { kind: 'finish', wabaId: WABA, phoneNumberId: PHONE, businessApp: false, event: 'FINISH' });
  });

  test('any other origin is ignored, even a perfect FINISH', () => {
    for (const origin of ['https://evil.example', 'http://www.facebook.com', 'https://facebook.com.evil.example', 'https://m.facebook.com', '', 'null']) {
      assert.equal(parseSignupEvent(origin, finish({ waba_id: WABA, phone_number_id: PHONE })), null, origin);
    }
  });

  test('the phone\'s WhatsApp Business app (coexistence, saas-ES 3b) finishes with businessApp; the number may be missing', () => {
    const app = (data: Record<string, unknown>) => ({ type: 'WA_EMBEDDED_SIGNUP', event: 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING', data });
    assert.deepEqual(parseSignupEvent(FB, finish({ waba_id: WABA, phone_number_id: PHONE, is_on_biz_app: true })), { kind: 'finish', wabaId: WABA, phoneNumberId: PHONE, businessApp: true, event: 'FINISH' });
    assert.deepEqual(parseSignupEvent(FB, app({ waba_id: WABA, phone_number_id: PHONE })), { kind: 'finish', wabaId: WABA, phoneNumberId: PHONE, businessApp: true, event: 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING' });
    // Meta's own example carries only the account: the server reads the number.
    assert.deepEqual(parseSignupEvent(FB, app({ waba_id: WABA })), { kind: 'finish', wabaId: WABA, phoneNumberId: null, businessApp: true, event: 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING' });
    // A bad number is dropped (never trusted), a bad or missing account is an error.
    assert.deepEqual(parseSignupEvent(FB, app({ waba_id: WABA, phone_number_id: 'x1' })), { kind: 'finish', wabaId: WABA, phoneNumberId: null, businessApp: true, event: 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING' });
    for (const data of [{}, { phone_number_id: PHONE }, { waba_id: '12a' }, { waba_id: PHONE, phone_number_id: PHONE }]) {
      assert.deepEqual(parseSignupEvent(FB, app(data)), { kind: 'error', message: null, code: null, sessionId: null }, JSON.stringify(data));
    }
  });

  test('a FINISH without a usable account + number is an error (v5 ids, only an account, letters, same id)', () => {
    const bad: Record<string, unknown>[] = [
      { messaging_account_ids: [WABA], phone_number_id: PHONE },
      { waba_id: WABA },
      { phone_number_id: PHONE },
      { waba_id: '12a', phone_number_id: PHONE },
      { waba_id: WABA, phone_number_id: 1079483095237999 },
      { waba_id: PHONE, phone_number_id: PHONE },
      { waba_id: '1'.repeat(81), phone_number_id: PHONE },
    ];
    const none = { kind: 'error', message: null, code: null, sessionId: null };
    for (const data of bad) assert.deepEqual(parseSignupEvent(FB, finish(data)), none, JSON.stringify(data));
    assert.deepEqual(parseSignupEvent(FB, { type: 'WA_EMBEDDED_SIGNUP', event: 'FINISH_ONLY_WABA', data: { waba_id: WABA } }), none);
  });

  test('CANCEL carries the step where the person left; ERROR carries Meta\'s message (trimmed and capped)', () => {
    assert.deepEqual(parseSignupEvent(FB, { type: 'WA_EMBEDDED_SIGNUP', event: 'CANCEL', data: { current_step: 'PHONE_NUMBER_SETUP' } }), { kind: 'cancel', step: 'PHONE_NUMBER_SETUP' });
    assert.deepEqual(parseSignupEvent(FB, { type: 'WA_EMBEDDED_SIGNUP', event: 'CANCEL', data: {} }), { kind: 'cancel', step: null });
    const e = parseSignupEvent(FB, { type: 'WA_EMBEDDED_SIGNUP', event: 'ERROR', data: { error_message: `  ${'x'.repeat(500)} ` } });
    assert.equal(e?.kind, 'error');
    assert.equal(e?.kind === 'error' ? e.message?.length : 0, 200);
  });

  test('session logging (saas-ES 3b): ERROR keeps Meta\'s error code and session id, as short codes only', () => {
    const e = parseSignupEvent(FB, { type: 'WA_EMBEDDED_SIGNUP', event: 'ERROR', data: { error_message: 'x', error_code: 524126, session_id: 'f34b51dab5e0498', timestamp: 1 } });
    assert.deepEqual(e, { kind: 'error', message: 'x', code: '524126', sessionId: 'f34b51dab5e0498' });
    const bad = parseSignupEvent(FB, { type: 'WA_EMBEDDED_SIGNUP', event: 'ERROR', data: { error_code: 'a b <script>', session_id: 'x'.repeat(200) } });
    assert.deepEqual(bad, { kind: 'error', message: null, code: null, sessionId: null });
    assert.deepEqual(parseSignupEvent(FB, { type: 'WA_EMBEDDED_SIGNUP', event: 'CANCEL', data: { current_step: 'bad step!' } }), { kind: 'cancel', step: null });
  });

  test('anything else is not a signup message', () => {
    for (const raw of [null, undefined, 42, [], 'not json', '{"type":"OTHER"}', { type: 'WA_EMBEDDED_SIGNUP', event: 'SOMETHING_NEW' }, { type: 'WA_EMBEDDED_SIGNUP' }, `{"type":"WA_EMBEDDED_SIGNUP","pad":"${'x'.repeat(10_001)}"}`]) {
      assert.equal(parseSignupEvent(FB, raw), null, String(raw).slice(0, 40));
    }
  });

  test('the launch extras are v4, session info v3, with no coexistence feature', () => {
    assert.deepEqual({ ...SIGNUP_EXTRAS_V4 }, { version: 'v4', setup: {}, sessionInfoVersion: '3' });
    assert.ok(!('featureType' in SIGNUP_EXTRAS_V4) && !('features' in SIGNUP_EXTRAS_V4));
    assert.ok(Object.isFrozen(SIGNUP_EXTRAS_V4));
    assert.equal(extrasFor('new_number'), SIGNUP_EXTRAS_V4);
  });

  test('the coexistence path adds only Meta\'s Business-app switch (still v4: v5 would offer the app on every path)', () => {
    assert.deepEqual({ ...SIGNUP_EXTRAS_V4_COEXISTENCE }, { version: 'v4', setup: {}, sessionInfoVersion: '3', featureType: 'whatsapp_business_app_onboarding' });
    assert.equal(extrasFor('coexistence'), SIGNUP_EXTRAS_V4_COEXISTENCE);
    assert.ok(Object.isFrozen(SIGNUP_EXTRAS_V4_COEXISTENCE));
  });
});

// ── switched off unless fully configured ────────────────────────────────────────────────────────

describe('Embedded Signup is off by default', () => {
  test('every signup variable is required; the base alone (2.4) does not switch it on', () => {
    assert.deepEqual(signupLaunch(SIGNUP_ENV), { appId: '1308753707747423', configId: '1465903522188679', graphVersion: 'v25.0', extras: SIGNUP_EXTRAS_V4 });
    const off: Array<[string, string | undefined]> = [
      ['META_CHANNELS_ENABLED', undefined], ['META_CHANNELS_ENABLED', 'false'], ['META_CHANNELS_ENABLED', '1'],
      ['META_SIGNUP_CONFIG_ID', undefined], ['META_SIGNUP_CONFIG_ID', 'abc'],
      ['BETTER_AUTH_URL', 'http://mai.example'], ['BETTER_AUTH_URL', undefined],
      ['META_APP_SECRET', undefined], ['ENCRYPTION_KEY', undefined],
    ];
    for (const [k, v] of off) {
      const env = { ...SIGNUP_ENV, [k]: v };
      if (v === undefined) delete env[k];
      assert.equal(signupLaunch(env), null, `${k}=${v}`);
    }
  });
  test('the launch holds only public values (never the app secret or the verify token)', () => {
    const s = JSON.stringify(signupLaunch(SIGNUP_ENV));
    assert.ok(!s.includes('fake-secret') && !s.includes('fake-verify'));
  });
});

// ── the session state ───────────────────────────────────────────────────────────────────────────

const SID = '55555555-5555-4555-8555-555555555555';
const NONCE = 'n'.repeat(32);
const seal = (over: Partial<{ sessionId: string; nonce: string; expiresAt: Date }> = {}) =>
  sealSignupState({ ...P, sessionId: SID, nonce: NONCE, expiresAt: new Date(NOW.getTime() + SIGNUP_SESSION_MS), ...over });

describe('the signup session state', () => {
  test('sealed for this person, business and session row, 15 minutes; only the nonce HASH comes out', () => {
    const state = seal();
    const ok = openSignupState(state, P, NOW);
    assert.equal(ok.kind, 'ok');
    assert.ok(ok.kind === 'ok' && ok.sessionId === SID && /^[0-9a-f]{64}$/.test(ok.nonceHash) && ok.nonceHash !== NONCE);
    assert.equal(openSignupState(state, P, new Date(NOW.getTime() + SIGNUP_SESSION_MS - 1)).kind, 'ok');
    assert.equal(openSignupState(state, P, new Date(NOW.getTime() + SIGNUP_SESSION_MS)).kind, 'expired');
    assert.ok(!state.includes(U) && !state.includes(C) && !state.includes(SID) && !state.includes(NONCE), 'the state reveals nothing');
  });
  test('another person, business or tenant cannot use it', () => {
    const state = seal();
    assert.equal(openSignupState(state, { ...P, actorUserId: 'someone-else' }, NOW).kind, 'invalid');
    assert.equal(openSignupState(state, { ...P, clientId: '33333333-3333-4333-8333-333333333333' }, NOW).kind, 'invalid');
    assert.equal(openSignupState(state, { ...P, tenantId: '44444444-4444-4444-8444-444444444444' }, NOW).kind, 'invalid');
  });
  test('a tampered, forged, PR 1 (v1), foreign or oversized state is invalid', () => {
    const state = seal();
    const parts = state.split(':');
    const flipped = [...parts.slice(0, -1), Buffer.from(Buffer.from(parts.at(-1)!, 'base64').map((b, i) => (i === 0 ? b ^ 1 : b))).toString('base64')].join(':');
    const v1 = encryptVersioned(JSON.stringify({ v: 1, t: T, c: C, u: U, exp: NOW.getTime() + 60_000, n: NONCE }));
    const noSession = encryptVersioned(JSON.stringify({ v: 2, t: T, c: C, u: U, exp: NOW.getTime() + 60_000, n: NONCE }));
    const shortNonce = encryptVersioned(JSON.stringify({ v: 2, t: T, c: C, u: U, s: SID, exp: NOW.getTime() + 60_000, n: 'x' }));
    for (const s of [flipped, v1, noSession, shortNonce, 'k1:abc:def:ghi', '', 'x'.repeat(1025), null, 42, {}]) {
      assert.equal(openSignupState(s, P, NOW).kind, 'invalid', String(s).slice(0, 30));
    }
  });
});

// ── completion: everything refused BEFORE the session is consumed never reaches the DB or Meta ──

describe('completion: refusals before the session', () => {
  const realFetch = globalThis.fetch;
  let fetches = 0;
  beforeEach(() => {
    fetches = 0;
    globalThis.fetch = (async () => { fetches++; throw new Error('no network expected'); }) as typeof fetch;
  });
  afterEach(() => { globalThis.fetch = realFetch; });

  const good = () => ({ ...P, state: seal(), code: 'AQ-one-time-code', wabaId: WABA, phoneNumberId: PHONE, now: NOW });

  test('switched off → not available, before anything else', async () => {
    const r = await completeWhatsappSignup(good(), { ...SIGNUP_ENV, META_CHANNELS_ENABLED: 'false' });
    assert.equal(r.ok ? 'ok' : r.code, 'signup_not_enabled');
  });
  test('an expired session (the person took longer than 15 minutes)', async () => {
    const r = await completeWhatsappSignup({ ...good(), now: new Date(NOW.getTime() + SIGNUP_SESSION_MS + 1) }, SIGNUP_ENV);
    assert.deepEqual(r.ok ? null : [r.code, r.error], ['session_expired', SIGNUP_COPY.expired]);
  });
  test('a session of another person, or a bad code / account / number', async () => {
    const cases: Array<Record<string, unknown>> = [
      { actorUserId: 'someone-else' }, { state: 'forged' }, { state: undefined },
      { code: '' }, { code: 'x'.repeat(4097) }, { code: 42 },
      { wabaId: 'abc' }, { phoneNumberId: undefined }, { wabaId: PHONE },
    ];
    for (const over of cases) {
      const r = await completeWhatsappSignup({ ...good(), ...over } as never, SIGNUP_ENV);
      assert.equal(r.ok ? 'ok' : r.code, 'invalid_input', JSON.stringify(over));
    }
    assert.equal(fetches, 0);
  });
  test('cancel refuses a forged state without touching anything', async () => {
    assert.equal((await cancelWhatsappSignup({ ...P, state: 'forged', now: NOW }) as { code: string }).code, 'invalid_input');
    assert.equal(fetches, 0);
  });
});

// ── owner words + source contracts ──────────────────────────────────────────────────────────────

describe('source contracts', () => {
  const read = (p: string) => readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8');
  const code = (p: string) => read(p).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const SIGNUP_FILES = ['src/connections/signup.ts', 'src/connections/signupMessage.ts'];
  const ROUTES = ['begin', 'complete', 'cancel'].map((r) => `web/app/api/whatsapp-connection/[clientId]/signup/${r}/route.ts`);

  test('the session layer never reaches Meta itself: no fetch, no subscription, no route, no registration, no code exchange, no log', () => {
    for (const p of [...SIGNUP_FILES, ...ROUTES]) {
      const s = code(p);
      assert.ok(!/[^.\w]fetch\(|fetchForWhatsappConnection|createConnectionGraph|metaGraphRequest|exchangeMetaCode/.test(s), `${p} reaches the network`);
      assert.ok(!/subscribed_apps|\/subscriptions|override_callback_uri|webhook_configuration|\/register|oauth\/access_token/.test(s), `${p} touches Meta setup`);
      assert.ok(!/logger\.|console\./.test(s), `${p} logs`);
      assert.ok(!/n8n/i.test(s), `${p} mentions n8n in code`);
    }
  });
  test('the signup flow\'s only log lines are the staging-block note: ids only, nothing else', () => {
    const s = code('src/connections/signupStagingNote.ts');
    // Two lines: with the number, and without it (a coexistence popup may name only the account).
    assert.equal([...s.matchAll(/(logger|console)\.\w+\(/g)].length, 2);
    assert.match(s, /logger\.warn\(\{ event: 'signup_staging_blocked', clientId, wabaId, phoneNumberId \},/);
    assert.match(s, /logger\.warn\(\{ event: 'signup_staging_blocked', clientId, wabaId, phoneNumberId: null \},/);
    assert.match(s, /export function noteStagingBlocked\(clientId: string, wabaId: string, phoneNumberId: string\): void/);
    assert.ok(!/code|state|token|secret/i.test(s.replace(/STAGING_META_PHONE_ALLOW/g, '')), 'never the code, the state or a token');
    assert.match(code('src/connections/signup.ts'), /if \(r\.outcome === 'staging_blocked'\) noteStagingBlocked\(input\.clientId, input\.wabaId, r\.phoneNumberId \?\? phoneNumberId \?\? ''\);/);
  });
  test('every signup route goes through the owner-only gate', () => {
    for (const p of ROUTES) assert.match(read(p), /withSignupAccess\(req, clientId,/, p);
    const gate = read('web/lib/whatsappConnectionAccess.ts');
    assert.match(gate, /ctx\.viewer !== "owner" \|\| readMetaSignupConfiguration\(\) === null\) return refuse\(404\)/);
  });
  test('the button reads Meta\'s messages only through the shared parser, and posts the code only to MAI', () => {
    const s = code('web/components/whatsapp/ConnectWhatsappButton.tsx');
    assert.match(s, /parseSignupEvent\(e\.origin, e\.data\)/);
    assert.match(s, /config_id: launch\.configId, response_type: "code", override_default_response_type: true, extras: \{ \.\.\.launch\.extras, \.\.\.extrasFor\(path\) \}/);
    assert.ok(!/accessToken|access_token|localStorage|sessionStorage|document\.cookie/.test(s), 'the browser never handles a token or stores anything');
    assert.ok(!/logger\.|console\./.test(s));
    const fetches = [...s.matchAll(/fetch\(([^,)]+)/g)].map((m) => m[1].trim());
    assert.deepEqual(fetches, ['`/api/whatsapp-connection/${clientId}/signup/${step}`']);
  });
  test('Meta\'s SDK is loaded only by the signup button', () => {
    const hits = execSync('git grep --untracked -l "connect.facebook.net" -- web src', { cwd: new URL('../../', import.meta.url) }).toString().trim().split('\n');
    assert.deepEqual(hits, ['web/components/whatsapp/ConnectWhatsappButton.tsx']);
  });
  test('the owner never reads token / WABA / API in the button or the signup copy', () => {
    const strings = [
      ...Object.values(SIGNUP_COPY),
      ...[...code('web/components/whatsapp/ConnectWhatsappButton.tsx').matchAll(/"([^"]*)"|>([^<>{}]+)</g)].map((m) => (m[1] ?? m[2]).trim()),
    ].filter((t) => /[a-záéíóúñ]{3}/i.test(t) && /\s/.test(t));
    assert.ok(strings.length > 12, `found ${strings.length} strings`);
    for (const t of strings) assert.ok(!/\b(token|WABA|API|CLOUD_API|webhook|OAuth|SDK)\b/i.test(t), t);
  });
});
