import { strict as assert } from 'node:assert';
import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { describe, test } from 'node:test';
import { createSignupGraph, SignupGraphUsageError } from '../../src/connections/signupGraph.js';
import { numberRouteOk, readSubscription, FINISH_COPY } from '../../src/connections/signupFinish.js';
import { evaluateNumber, evaluateWaba } from '../../src/watcher/entryWatcher.js';
import { ALERT_KINDS } from '../../src/alerts/catalog.js';

/**
 * saas-ES PR 2 — the unit half of the signup's finish (the DB + fake-Meta half, with the routing
 * guarantee as a property over every failure point, is test/integration/whatsappSignupFinish.test.ts):
 *  - signupGraph.ts: the ONLY Meta setup writes, each shaped exactly, staging-gated by the number;
 *  - the guard: no other file sets an override, registers a number, unsubscribes, or exchanges a
 *    code — and only the orchestrator imports signupGraph.ts;
 *  - reading the route back (pure) and the watcher's new 'waba_override' expectation.
 */

const APP = '1308753707747423';
const WABA = '102030405060';
const PHONE = '1079483095237999';
const OWN = 'https://mai.example/api/inbox-channels/meta';
const ENV: NodeJS.ProcessEnv = { BETTER_AUTH_URL: 'https://mai.example' };
const CONFIG = { appId: APP, appSecret: 'fake-secret', webhookVerifyToken: 'fake-verify', graphVersion: 'v25.0' };
const TOKEN = 'EAAG-fake-business-token-0000';

type Call = { url: URL; method: string; headers: Record<string, string>; body: string | null };
function recorder(response: unknown = { success: true }, status = 200) {
  const calls: Call[] = [];
  const fetcher = (async (input: URL | string, init?: RequestInit) => {
    calls.push({ url: new URL(String(input)), method: init?.method ?? 'GET', headers: (init?.headers ?? {}) as Record<string, string>, body: (init?.body as string) ?? null });
    return new Response(JSON.stringify(response), { status, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return { calls, fetcher };
}

describe('signupGraph: the four writes', () => {
  test('exchangeCode: a form POST to oauth/access_token with the app credentials; the code never in the URL', async () => {
    const r = recorder({ access_token: TOKEN });
    const g = createSignupGraph({ config: CONFIG, phoneNumberId: PHONE, fetcher: r.fetcher });
    assert.deepEqual(await g.exchangeCode('AQ-one-time'), { ok: true, token: TOKEN });
    const [c] = r.calls;
    assert.equal(c.method, 'POST');
    assert.equal(c.url.href, 'https://graph.facebook.com/v25.0/oauth/access_token');
    assert.deepEqual(Object.fromEntries(new URLSearchParams(c.body!)), { client_id: APP, client_secret: 'fake-secret', code: 'AQ-one-time' });
  });
  test('exchangeCode: Meta refusing, a bad token shape, the network, or staging → never ok', async () => {
    const refused = recorder({ error: { code: 100 } }, 400);
    assert.deepEqual(await createSignupGraph({ config: CONFIG, phoneNumberId: PHONE, fetcher: refused.fetcher }).exchangeCode('x'), { ok: false, kind: 'rejected' });
    const odd = recorder({ access_token: 'short' });
    assert.deepEqual(await createSignupGraph({ config: CONFIG, phoneNumberId: PHONE, fetcher: odd.fetcher }).exchangeCode('x'), { ok: false, kind: 'rejected' });
    const down = (async () => { throw new Error('down'); }) as typeof fetch;
    assert.deepEqual(await createSignupGraph({ config: CONFIG, phoneNumberId: PHONE, fetcher: down }).exchangeCode('x'), { ok: false, kind: 'network' });
    await assert.rejects(createSignupGraph({ config: CONFIG, phoneNumberId: PHONE, fetcher: down }).exchangeCode(''), SignupGraphUsageError);
  });
  test('subscribeWithRoute: POST {waba}/subscribed_apps with ONLY the override + verify token, token in the header, appsecret_proof', async () => {
    const r = recorder();
    const g = createSignupGraph({ config: CONFIG, phoneNumberId: PHONE, token: TOKEN, fetcher: r.fetcher });
    assert.equal((await g.subscribeWithRoute(WABA, OWN, 'fake-verify')).ok, true);
    const [c] = r.calls;
    assert.equal(`${c.method} ${c.url.pathname}`, `POST /v25.0/${WABA}/subscribed_apps`);
    assert.deepEqual(JSON.parse(c.body!), { override_callback_uri: OWN, verify_token: 'fake-verify' });
    assert.equal(c.headers.Authorization, `Bearer ${TOKEN}`);
    assert.match(c.url.searchParams.get('appsecret_proof') ?? '', /^[0-9a-f]{64}$/);
    assert.ok(!c.url.href.includes(TOKEN), 'the token never travels in the URL');
  });
  test('subscribeWithRoute refuses a non-https or overlong callback, a missing verify token, a bad id — before the network', () => {
    const r = recorder();
    const g = createSignupGraph({ config: CONFIG, phoneNumberId: PHONE, token: TOKEN, fetcher: r.fetcher });
    assert.throws(() => g.subscribeWithRoute(WABA, 'http://mai.example/api/inbox-channels/meta', 'v'), SignupGraphUsageError);
    assert.throws(() => g.subscribeWithRoute(WABA, `https://mai.example/${'x'.repeat(200)}`, 'v'), SignupGraphUsageError);
    assert.throws(() => g.subscribeWithRoute(WABA, OWN, ''), SignupGraphUsageError);
    assert.throws(() => g.subscribeWithRoute('../app', OWN, 'v'), SignupGraphUsageError);
    assert.equal(r.calls.length, 0);
  });
  test('unsubscribe: DELETE {waba}/subscribed_apps; registerNumber: only the number chosen in Meta\'s window, a 6-digit PIN', async () => {
    const r = recorder();
    const g = createSignupGraph({ config: CONFIG, phoneNumberId: PHONE, token: TOKEN, fetcher: r.fetcher });
    await g.unsubscribe(WABA);
    await g.registerNumber(PHONE, '123456');
    assert.deepEqual(r.calls.map((c) => `${c.method} ${c.url.pathname}`), [`DELETE /v25.0/${WABA}/subscribed_apps`, `POST /v25.0/${PHONE}/register`]);
    assert.deepEqual(JSON.parse(r.calls[1].body!), { messaging_product: 'whatsapp', pin: '123456' });
    assert.throws(() => g.registerNumber('1329841990217604', '123456'), SignupGraphUsageError, 'never another number (e.g. Gallery\'s)');
    assert.throws(() => g.registerNumber(PHONE, '12345'), SignupGraphUsageError);
    assert.throws(() => createSignupGraph({ config: CONFIG, phoneNumberId: PHONE, fetcher: r.fetcher }).unsubscribe(WABA), SignupGraphUsageError, 'no token yet');
  });
  test('staging: a number outside STAGING_META_PHONE_ALLOW is blocked before Meta, for every write', async () => {
    const prev = { MAI_ENV: process.env.MAI_ENV, STAGING_META_PHONE_ALLOW: process.env.STAGING_META_PHONE_ALLOW };
    process.env.MAI_ENV = 'staging';
    process.env.STAGING_META_PHONE_ALLOW = '1079483095237963';
    try {
      const r = recorder({ access_token: TOKEN });
      const g = createSignupGraph({ config: CONFIG, phoneNumberId: PHONE, token: TOKEN, fetcher: r.fetcher });
      assert.deepEqual(await g.exchangeCode('x'), { ok: false, kind: 'blocked' });
      assert.deepEqual(await g.subscribeWithRoute(WABA, OWN, 'v'), { ok: false, kind: 'blocked' });
      assert.deepEqual(await g.unsubscribe(WABA), { ok: false, kind: 'blocked' });
      assert.deepEqual(await g.registerNumber(PHONE, '123456'), { ok: false, kind: 'blocked' });
      assert.equal(r.calls.length, 0);
    } finally {
      for (const [k, v] of Object.entries(prev)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }
  });
});

describe('the guard: Meta setup writes live in ONE file', () => {
  const root = new URL('../../', import.meta.url);
  const code = (p: string) => readFileSync(new URL(p, root), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const files = execSync('git ls-files --cached --others --exclude-standard -- src web/app web/lib web/components scripts', { cwd: root })
    .toString().trim().split('\n').filter((p) => /\.(ts|tsx|mjs|js)$/.test(p));

  test('only signupGraph.ts sets an account override, registers a number, unsubscribes the app or exchanges a code', () => {
    const offenders: string[] = [];
    for (const p of files) {
      if (p === 'src/connections/signupGraph.ts') continue;
      const s = code(p);
      // The test-number script (2.4, staff-run, its own guard) sets a NUMBER override on MAI's test number only;
      // entryGraph.ts (saas-C2-4, its own guard in whatsappConnectionEntry.test.ts) moves a connection's own number.
      if (/override_callback_uri['"]?\s*:/.test(s) && p !== 'src/saas/testNumberOverride.ts' && p !== 'src/connections/entryGraph.ts') offenders.push(`${p}: override`);
      if (/[`'"/]\}?\/register['"`]/.test(s) || /\$\{[^}]+\}\/register/.test(s)) offenders.push(`${p}: /register`);
      if (/subscribed_apps[\s\S]{0,200}'DELETE'|'DELETE'[\s\S]{0,200}subscribed_apps/.test(s)) offenders.push(`${p}: DELETE subscribed_apps`);
      // The archived wizard's helper stays in meta.ts but nothing may import it (checked below).
      if (/oauth\/access_token/.test(s) && p !== 'src/inboxChannels/meta.ts') offenders.push(`${p}: code exchange`);
    }
    assert.deepEqual(offenders, []);
    const s = code('src/connections/signupGraph.ts');
    assert.ok(!/\/subscriptions/.test(s), 'never the app\'s general webhook');
    assert.ok(!/logger\.|console\./.test(s), 'nothing logged');
  });
  test('only the orchestrator imports signupGraph.ts; nothing imports the archived code exchange', () => {
    const importers = files.filter((p) => p !== 'src/connections/signupGraph.ts' && /from ['"][^'"]*signupGraph\.js['"]/.test(code(p)));
    assert.deepEqual(importers, ['src/connections/signupFinish.ts']);
    assert.deepEqual(files.filter((p) => p !== 'src/inboxChannels/meta.ts' && /exchangeMetaCode/.test(code(p))), []);
  });
  test('the orchestrator registers only after recording a confirmed route, and never logs', () => {
    const s = code('src/connections/signupFinish.ts');
    const route = s.indexOf('recordSignupRoute(db, row)');
    const register = s.indexOf('writes.registerNumber(');
    assert.ok(route > 0 && register > route, 'registerNumber comes after recordSignupRoute');
    assert.ok(s.lastIndexOf('if (!routed) return await undoRoute', route) > 0, 'an unconfirmed route is undone before the record');
    assert.ok(!/logger\.|console\./.test(s));
  });
});

describe('reading the route back (pure)', () => {
  test('readSubscription finds MAI\'s app and its override, ignoring other apps', () => {
    const body = { data: [
      { whatsapp_business_api_data: { id: '999' }, override_callback_uri: 'https://other.example/hook' },
      { whatsapp_business_api_data: { id: APP }, override_callback_uri: OWN },
    ] };
    assert.deepEqual(readSubscription(body, APP), { subscribed: true, override: OWN, others: 1 });
    assert.deepEqual(readSubscription({ data: [{ whatsapp_business_api_data: { id: APP } }] }, APP), { subscribed: true, override: null, others: 0 });
    assert.deepEqual(readSubscription({ data: [] }, APP), { subscribed: false, override: null, others: 0 });
  });
  test('numberRouteOk: no foreign number override and the account level, when shown, is MAI', () => {
    assert.equal(numberRouteOk({ webhook_configuration: { application: 'https://n8n.example/webhook', whatsapp_business_account: OWN } }, ENV), true);
    assert.equal(numberRouteOk({ webhook_configuration: { application: 'https://n8n.example/webhook' } }, ENV), true);
    assert.equal(numberRouteOk({ webhook_configuration: { phone_number: 'https://n8n.example/x', whatsapp_business_account: OWN } }, ENV), false);
    assert.equal(numberRouteOk({ webhook_configuration: { whatsapp_business_account: 'https://n8n.example/x' } }, ENV), false);
    assert.equal(numberRouteOk({ webhook_configuration: { phone_number: OWN, whatsapp_business_account: OWN } }, ENV), true);
  });
});

describe('the entry watcher expects the signup\'s account route', () => {
  const wc = (w: Record<string, unknown>) => ({ webhook_configuration: w });
  test('waba_override: MAI at the account level, no foreign number override', () => {
    assert.equal(evaluateNumber(wc({ whatsapp_business_account: OWN }), 'waba_override', ENV).reason, null);
    assert.equal(evaluateNumber(wc({}), 'waba_override', ENV).reason, 'waba_override_removed');
    assert.equal(evaluateNumber(wc({ whatsapp_business_account: 'https://n8n.example/w' }), 'waba_override', ENV).reason, 'waba_override_elsewhere');
    assert.equal(evaluateNumber(wc({ phone_number: 'https://n8n.example/w', whatsapp_business_account: OWN }), 'waba_override', ENV).reason, 'override_unexpected');
    // The 2.4 routes keep their rules: a WABA override is still unexpected there.
    assert.equal(evaluateNumber(wc({ whatsapp_business_account: OWN }), 'app', ENV).reason, 'waba_override_present');
  });
  test('waba_override: the subscription must carry MAI\'s override', () => {
    const sub = (override?: string) => ({ data: [{ whatsapp_business_api_data: { id: APP }, ...(override ? { override_callback_uri: override } : {}) }] });
    assert.equal(evaluateWaba(sub(OWN), APP, ENV, 'waba_override').reason, null);
    assert.equal(evaluateWaba(sub(), APP, ENV, 'waba_override').reason, 'waba_override_removed');
    assert.equal(evaluateWaba(sub('https://n8n.example/w'), APP, ENV, 'waba_override').reason, 'waba_override_elsewhere');
    assert.equal(evaluateWaba({ data: [] }, APP, ENV, 'waba_override').reason, 'app_unsubscribed');
    assert.equal(evaluateWaba(sub(), APP, ENV).reason, null, 'the 2.4 rule is unchanged');
  });
});

describe('owner words and the alert', () => {
  test('no Meta jargon in the signup\'s owner words', () => {
    for (const t of Object.values(FINISH_COPY)) assert.ok(!/\b(token|WABA|API|CLOUD_API|webhook|OAuth|SDK|override|n8n)\b/i.test(t), t);
  });
  test('signup_attention is a critical alert', () => {
    assert.equal(ALERT_KINDS.signup_attention.severity, 'critical');
  });
});
