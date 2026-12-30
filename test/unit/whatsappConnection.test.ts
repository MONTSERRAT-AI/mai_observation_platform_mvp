import { strict as assert } from 'node:assert';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, test } from 'node:test';
import { buildKeyring, ciphertextKeyVersion, decrypt, encrypt, encryptVersioned } from '../../src/crypto.js';
import { installFetchGuard, uninstallFetchGuardForTests, fetchForWhatsappConnection, whatsappConnectionEgressDecision } from '../../src/egress.js';
import { readMetaBaseConfiguration, readMetaConfiguration, readMetaSignupConfiguration } from '../../src/inboxChannels/meta.js';
import { createConnectionGraph, GraphUsageError } from '../../src/connections/graph.js';
import { maskRecipient, normalizeTestRecipient, runChecksOneToFive, sendTestMessage } from '../../src/connections/checks.js';
import { CHECK_FIX, ownerAttention, ownerPhase, plural, qualityView, type ConnectionStatus } from '../../src/connections/types.js';

/**
 * saas-2.4 — unit proof of the manual WhatsApp connection: key-versioned encryption (old values
 * still open), the Meta configuration split, the staging egress rule, the Graph client's safety
 * rules, and the six checks against a mocked Meta — every failure the design lists.
 */

const ZERO = '0'.repeat(64);
const APP = '1308753707747423';
const SECRET = 'fake-app-secret-for-tests';
const TOKEN = 'EAAfakeSystemUserTokenForTests0123456789WXYZ';
const WABA = '102030405060';
const PHONE = '1079483095237963';
const CONFIG = { appId: APP, appSecret: SECRET, graphVersion: 'v25.0', webhookVerifyToken: 'fake-verify' };
const proof = (t: string) => createHmac('sha256', SECRET).update(t).digest('hex');

// ── encryption ──────────────────────────────────────────────────────────────────────────────────

describe('key-versioned encryption', () => {
  // Sealed by the PRE-2.4 src/crypto.ts (git HEAD before this piece) with the CI zero key.
  const LEGACY = 'd6Rjd5ccFd4PbXoF:FVmRW3dRJ4pvH1e9X0vRqA==:RDcGZLHh5IXjYatoEVOzDKZ+93rgK49rctE=';

  test('a value encrypted by the old code still decrypts (legacy = key version 1)', () => {
    assert.equal(decrypt(LEGACY), 'legacy-n8n-api-key-ñ-0001');
    assert.equal(ciphertextKeyVersion(LEGACY), 1);
  });

  test('encrypt() keeps the legacy format (readable by the previous deploy); encryptVersioned names the key', () => {
    const legacy = encrypt('x');
    assert.equal(legacy.split(':').length, 3);
    const v = encryptVersioned('secreto');
    assert.match(v, /^k1:[^:]+:[^:]+:[^:]+$/);
    assert.equal(ciphertextKeyVersion(v), 1);
    assert.equal(decrypt(v), 'secreto');
    assert.equal(decrypt(legacy), 'x');
  });

  test('after a rotation: new values use the new key, old (legacy and k1) values open with the previous key', () => {
    const v1 = buildKeyring({ ENCRYPTION_KEY: ZERO });
    const old1 = encryptVersioned('uno', v1);
    const rotated = buildKeyring({ ENCRYPTION_KEY: 'a'.repeat(64), ENCRYPTION_KEY_VERSION: '2', ENCRYPTION_KEYS_PREVIOUS: `1:${ZERO}` });
    const v2 = encryptVersioned('dos', rotated);
    assert.match(v2, /^k2:/);
    assert.equal(decrypt(v2, rotated), 'dos');
    assert.equal(decrypt(old1, rotated), 'uno');
    assert.equal(decrypt(LEGACY, rotated), 'legacy-n8n-api-key-ñ-0001');
    assert.throws(() => decrypt(v2, v1), /no key configured for key version 2/);
  });

  test('a wrong key or a tampered value fails; a malformed keyring setting never echoes the key', () => {
    const other = buildKeyring({ ENCRYPTION_KEY: 'b'.repeat(64) });
    assert.throws(() => decrypt(LEGACY, other));
    const v = encryptVersioned('x');
    const parts = v.split(':');
    parts[3] = Buffer.from('tampered').toString('base64');
    assert.throws(() => decrypt(parts.join(':')));
    assert.throws(() => buildKeyring({ ENCRYPTION_KEY: ZERO, ENCRYPTION_KEYS_PREVIOUS: 'cafebabe-not-a-key' }), (e: Error) => !e.message.includes('cafebabe'));
    assert.throws(() => buildKeyring({ ENCRYPTION_KEY: ZERO, ENCRYPTION_KEY_VERSION: '0' }));
  });
});

// ── Meta configuration ──────────────────────────────────────────────────────────────────────────

describe('Meta configuration: base and Embedded Signup', () => {
  const base = { META_APP_ID: APP, META_APP_SECRET: SECRET, META_WEBHOOK_VERIFY_TOKEN: 'v', META_GRAPH_VERSION: 'v25.0', ENCRYPTION_KEY: ZERO };
  test('the base alone is enough for the manual connection, and leaves Embedded Signup (and the old readers) off', () => {
    assert.deepEqual(readMetaBaseConfiguration(base), { appId: APP, appSecret: SECRET, graphVersion: 'v25.0', webhookVerifyToken: 'v' });
    assert.equal(readMetaSignupConfiguration(base), null);
    assert.equal(readMetaConfiguration(base), null);
  });
  test('each base variable is required', () => {
    for (const k of ['META_APP_ID', 'META_APP_SECRET', 'META_WEBHOOK_VERIFY_TOKEN', 'META_GRAPH_VERSION'] as const) {
      assert.equal(readMetaBaseConfiguration({ ...base, [k]: '' }), null, k);
    }
    assert.equal(readMetaBaseConfiguration({ ...base, META_GRAPH_VERSION: '25' }), null);
  });
  test('Embedded Signup = base + its own variables, exactly as before', () => {
    const full = { ...base, META_CHANNELS_ENABLED: 'true', META_SIGNUP_CONFIG_ID: '42', BETTER_AUTH_URL: 'https://app.example' };
    assert.equal(readMetaConfiguration(full)?.configId, '42');
    assert.equal(readMetaConfiguration({ ...full, BETTER_AUTH_URL: 'http://app.example' }), null);
    assert.equal(readMetaConfiguration({ ...full, META_CHANNELS_ENABLED: 'false' }), null);
  });
});

// ── staging egress ──────────────────────────────────────────────────────────────────────────────

describe('staging egress for the connection', () => {
  const graph = new URL(`https://graph.facebook.com/v25.0/${PHONE}`);
  const staging = { MAI_ENV: 'staging', STAGING_META_PHONE_ALLOW: PHONE };
  test('production: only graph.facebook.com over https', () => {
    assert.equal(whatsappConnectionEgressDecision(graph, PHONE, {}).allowed, true);
    assert.equal(whatsappConnectionEgressDecision(new URL('https://api.openai.com/v1'), PHONE, {}).allowed, false);
    assert.equal(whatsappConnectionEgressDecision(new URL(`http://graph.facebook.com/x`), PHONE, {}).allowed, false);
  });
  test('staging: only the listed phone-number ids, and still only Graph', () => {
    assert.equal(whatsappConnectionEgressDecision(graph, PHONE, staging).allowed, true);
    assert.equal(whatsappConnectionEgressDecision(graph, '1329841990217604', staging).allowed, false);
    assert.equal(whatsappConnectionEgressDecision(graph, PHONE, { MAI_ENV: 'staging' }).allowed, false);
    assert.equal(whatsappConnectionEgressDecision(new URL('https://api.openai.com/v1'), PHONE, staging).allowed, false);
  });
  test('with the staging fetch guard on: a plain fetch to Graph stays blocked; the connection door passes only for the listed number', async () => {
    const realFetch = globalThis.fetch;
    const seen: string[] = [];
    globalThis.fetch = (async (u: string | URL) => { seen.push(String(u)); return new Response('{}'); }) as typeof fetch;
    const prev = { MAI_ENV: process.env.MAI_ENV, ALLOW: process.env.STAGING_META_PHONE_ALLOW };
    process.env.MAI_ENV = 'staging';
    process.env.STAGING_META_PHONE_ALLOW = PHONE;
    const warn = console.warn; const info = console.info;
    console.warn = () => {}; console.info = () => {};
    try {
      assert.equal(installFetchGuard(), true);
      await assert.rejects(fetch(graph), /Bloqueado/);
      const ok = await fetchForWhatsappConnection(graph, { method: 'GET' }, PHONE);
      assert.equal(ok.status, 200);
      await assert.rejects(fetchForWhatsappConnection(graph, { method: 'GET' }, '1329841990217604'), /Bloqueado/);
      assert.deepEqual(seen, [graph.toString()]);
    } finally {
      uninstallFetchGuardForTests();
      globalThis.fetch = realFetch;
      console.warn = warn; console.info = info;
      if (prev.MAI_ENV === undefined) delete process.env.MAI_ENV; else process.env.MAI_ENV = prev.MAI_ENV;
      if (prev.ALLOW === undefined) delete process.env.STAGING_META_PHONE_ALLOW; else process.env.STAGING_META_PHONE_ALLOW = prev.ALLOW;
    }
  });
});

// ── a fake Meta ─────────────────────────────────────────────────────────────────────────────────

type Call = { method: string; path: string; params: URLSearchParams; auth: string | null; body: string | null };
type Scene = {
  debug?: Record<string, unknown> | 'app_error';
  waba?: 'ok' | 'denied';
  numbers?: string[];
  phone?: Record<string, unknown> | 'error';
  bizApp?: boolean | 'unsupported';
  subscribed?: boolean;
  templates?: Record<string, unknown>[] | 'error';
  send?: { status: number; body: unknown } | 'network';
};
// The checks get this clock explicitly; relative to today so it never turns into a past date.
const NOW = new Date();
const goodDebug = (over: Record<string, unknown> = {}) => ({
  is_valid: true, app_id: APP, type: 'SYSTEM_USER', expires_at: 0, data_access_expires_at: 0,
  scopes: ['whatsapp_business_management', 'whatsapp_business_messaging', 'public_profile'],
  granular_scopes: [{ scope: 'whatsapp_business_management', target_ids: [WABA] }, { scope: 'whatsapp_business_messaging', target_ids: [WABA] }],
  ...over,
});
const goodPhone = (over: Record<string, unknown> = {}) => ({
  id: PHONE, display_phone_number: '+57 300 123 4567', verified_name: 'Barbería de Prueba', quality_rating: 'GREEN',
  platform_type: 'CLOUD_API', status: 'CONNECTED', code_verification_status: 'VERIFIED', messaging_limit_tier: 'TIER_250', ...over,
});
const HELLO = { name: 'hello_world', language: 'en_US', status: 'APPROVED', category: 'UTILITY', components: [{ type: 'BODY', text: 'Hello World' }] };
const WITH_VARS = { name: 'recordatorio', language: 'es', status: 'APPROVED', category: 'UTILITY', components: [{ type: 'BODY', text: 'Hola {{1}}' }] };

function fakeMeta(scene: Scene) {
  const calls: Call[] = [];
  let subscribed = scene.subscribed ?? true;
  const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
  const fetcher = (async (input: string | URL, init?: RequestInit) => {
    const u = new URL(String(input));
    const path = u.pathname.replace(/^\/v25\.0\//, '');
    const auth = (init?.headers as Record<string, string> | undefined)?.Authorization ?? null;
    calls.push({ method: init?.method ?? 'GET', path, params: u.searchParams, auth, body: typeof init?.body === 'string' ? init.body : null });
    if (path === 'debug_token') {
      if (scene.debug === 'app_error') return reply(400, { error: { code: 190, message: 'Invalid OAuth access token - Cannot parse access token' } });
      return reply(200, { data: scene.debug ?? goodDebug() });
    }
    if (auth !== `Bearer ${TOKEN}`) return reply(401, { error: { code: 190 } });
    if (path === WABA) return scene.waba === 'denied' ? reply(400, { error: { code: 100, error_subcode: 33 } }) : reply(200, { id: WABA, name: 'Barbería de Prueba' });
    if (path === `${WABA}/phone_numbers`) return reply(200, { data: (scene.numbers ?? [PHONE]).map((id) => ({ id })) });
    if (path === PHONE) {
      if (u.searchParams.get('fields') === 'is_on_biz_app') {
        return scene.bizApp === 'unsupported' ? reply(400, { error: { code: 100 } }) : reply(200, { id: PHONE, is_on_biz_app: scene.bizApp === true });
      }
      return scene.phone === 'error' ? reply(400, { error: { code: 100 } }) : reply(200, scene.phone ?? goodPhone());
    }
    if (path === `${WABA}/subscribed_apps`) {
      if ((init?.method ?? 'GET') === 'POST') { subscribed = true; return reply(200, { success: true }); }
      return reply(200, { data: subscribed ? [{ whatsapp_business_api_data: { id: APP, name: 'MontserratAI Demos' } }] : [] });
    }
    if (path === `${WABA}/message_templates`) return scene.templates === 'error' ? reply(400, { error: { code: 200 } }) : reply(200, { data: scene.templates ?? [HELLO, WITH_VARS] });
    if (path === `${PHONE}/messages`) {
      if (scene.send === 'network') throw new TypeError('fetch failed');
      const s = scene.send ?? { status: 200, body: { messages: [{ id: 'wamid.TEST123' }] } };
      return reply(s.status, s.body);
    }
    return reply(400, { error: { code: 100 } });
  }) as typeof fetch;
  return { calls, fetcher };
}

async function runScene(scene: Scene, subscribe = false) {
  const meta = fakeMeta(scene);
  const graph = createConnectionGraph({ config: CONFIG, token: TOKEN, phoneNumberId: PHONE, fetcher: meta.fetcher });
  const out = await runChecksOneToFive({ graph, appId: APP, wabaId: WABA, phoneNumberId: PHONE, subscribe, now: NOW });
  return { ...out, calls: meta.calls };
}
const statusOf = (r: { results: { step: number; status: string; code: string }[] }) => r.results.map((x) => `${x.step}:${x.status}:${x.code}`);

// ── Graph client safety ─────────────────────────────────────────────────────────────────────────

describe('Graph client', () => {
  test('appsecret_proof on every call; the token only in the Authorization header (and input_token of debug_token)', async () => {
    const r = await runScene({});
    assert.equal(r.passed, true);
    assert.ok(r.calls.length >= 7);
    for (const c of r.calls) {
      const expected = c.path === 'debug_token' ? proof(`${APP}|${SECRET}`) : proof(TOKEN);
      assert.equal(c.params.get('appsecret_proof'), expected, c.path);
      const urlWithoutInput = new URLSearchParams(c.params); urlWithoutInput.delete('input_token');
      assert.ok(!urlWithoutInput.toString().includes(TOKEN), `token in URL of ${c.path}`);
    }
    assert.equal(r.calls.find((c) => c.path === 'debug_token')!.params.get('input_token'), TOKEN);
  });
  test('only the three allowed POSTs; subscribing takes no body; no callback/override field can be sent', () => {
    const g = createConnectionGraph({ config: CONFIG, token: TOKEN, phoneNumberId: PHONE, fetcher: (async () => new Response('{}')) as typeof fetch });
    assert.throws(() => g.post(PHONE, { webhook_configuration: { override_callback_uri: 'https://x' } }), GraphUsageError);
    assert.throws(() => g.post(`${APP}/subscriptions`), GraphUsageError);
    assert.throws(() => g.post(`${WABA}/subscribed_apps`, { override_callback_uri: 'https://x' }), GraphUsageError);
    assert.throws(() => g.post(`${PHONE}/messages`, { to: '1', override_callback_uri: 'x' }), GraphUsageError);
    assert.throws(() => g.get('../me'), GraphUsageError);
    assert.throws(() => g.get(WABA, { access_token: 'x' }), GraphUsageError);
  });
});

// ── the six checks ──────────────────────────────────────────────────────────────────────────────

describe('checks 1–5', () => {
  test('all green; nothing is written to Meta when the app is already subscribed', async () => {
    const r = await runScene({});
    assert.deepEqual(statusOf(r), ['1:ok:token_ok', '2:ok:permissions_ok', '3:ok:number_ok', '4:ok:subscribed', '5:ok:read_ok']);
    assert.equal(r.calls.filter((c) => c.method !== 'GET').length, 0);
    assert.deepEqual(r.facts.sendableTemplates, [{ name: 'hello_world', language: 'en_US' }]);
    assert.equal(r.facts.address, '+573001234567');
    assert.match(r.results[0].reason, /No caduca/);
  });

  test('1: invalid / revoked token', async () => {
    const r = await runScene({ debug: goodDebug({ is_valid: false }) });
    assert.deepEqual(statusOf(r), ['1:fail:token_invalid', '2:skipped:skipped', '3:skipped:skipped', '4:skipped:skipped', '5:skipped:skipped']);
    assert.equal(r.calls.length, 1);
  });
  test('1: expired token (60-day token past its date)', async () => {
    const r = await runScene({ debug: goodDebug({ is_valid: false, expires_at: Math.floor(NOW.getTime() / 1000) - 3600 }) });
    assert.equal(r.results[0].code, 'token_expired');
    assert.match(r.results[0].reason, /venció el/);
  });
  test('1: a token of another app', async () => {
    const r = await runScene({ debug: goodDebug({ app_id: '999' }) });
    assert.equal(r.results[0].code, 'token_other_app');
    assert.match(r.results[0].reason, /otra app/);
  });
  test('1: a person token, not a system user', async () => {
    const r = await runScene({ debug: goodDebug({ type: 'USER' }) });
    assert.equal(r.results[0].code, 'token_not_system_user');
  });
  test('1: MAI app credentials rejected by Meta', async () => {
    const r = await runScene({ debug: 'app_error' });
    assert.equal(r.results[0].code, 'app_credentials_rejected');
  });
  test('1: a 60-day token is accepted, its expiry kept, and a warning within 7 days', async () => {
    const soon = Math.floor(NOW.getTime() / 1000) + 3 * 86400;
    const r = await runScene({ debug: goodDebug({ expires_at: soon }) });
    assert.equal(r.results[0].code, 'token_expiring');
    assert.equal(r.facts.token?.expiresAt?.getTime(), soon * 1000);
  });

  test('2: missing permission (the read-only token: management + public_profile only)', async () => {
    const r = await runScene({ debug: goodDebug({ scopes: ['whatsapp_business_management', 'public_profile'] }) });
    assert.equal(r.results[1].code, 'missing_permission');
    assert.match(r.results[1].reason, /whatsapp_business_messaging/);
  });
  test('2: permissions that do not cover this WABA', async () => {
    const r = await runScene({ debug: goodDebug({ granular_scopes: [{ scope: 'whatsapp_business_management', target_ids: ['777'] }, { scope: 'whatsapp_business_messaging', target_ids: [WABA] }] }) });
    assert.equal(r.results[1].code, 'waba_not_covered');
  });
  test('2: omitted target ids mean "all assets", but the WABA must still open with the token', async () => {
    const ok = await runScene({ debug: goodDebug({ granular_scopes: [{ scope: 'whatsapp_business_management' }, { scope: 'whatsapp_business_messaging' }] }) });
    assert.equal(ok.results[1].status, 'ok');
    const denied = await runScene({ waba: 'denied' });
    assert.equal(denied.results[1].code, 'waba_unreadable');
  });

  test('3: a number of another WABA', async () => {
    const r = await runScene({ numbers: ['1329841990217604'] });
    assert.equal(r.results[2].code, 'number_other_waba');
  });
  test('3: a coexistence number (WhatsApp Business app) is refused with a clear message', async () => {
    const r = await runScene({ bizApp: true });
    assert.equal(r.results[2].code, 'coexistence');
    assert.match(r.results[2].reason, /coexistencia/);
  });
  test('3: an unsupported is_on_biz_app field does not turn the check red', async () => {
    const r = await runScene({ bizApp: 'unsupported' });
    assert.equal(r.results[2].status, 'ok');
  });
  test('3: not on the Cloud API, or not CONNECTED', async () => {
    assert.equal((await runScene({ phone: goodPhone({ platform_type: 'ON_PREMISE' }) })).results[2].code, 'number_not_cloud_api');
    const off = await runScene({ phone: goodPhone({ status: 'DISCONNECTED' }) });
    assert.equal(off.results[2].code, 'number_not_connected');
    assert.equal(off.results[2].detail.status, 'DISCONNECTED', 'Meta\'s raw value stays in the detail');
    assert.ok(!/DISCONNECTED/.test(off.results[2].reason), 'the reason is plain words');
  });
  test('3: quality RED passes with a warning', async () => {
    const r = await runScene({ phone: goodPhone({ quality_rating: 'RED' }) });
    assert.equal(r.results[2].code, 'number_quality_red');
    assert.equal(r.results[2].detail.warning, true);
  });

  test('4: not subscribed → red with «Suscribir», and nothing was POSTed', async () => {
    const r = await runScene({ subscribed: false });
    assert.equal(r.results[3].code, 'not_subscribed');
    assert.equal(r.results[3].action, 'subscribe');
    assert.equal(r.calls.filter((c) => c.method === 'POST').length, 0);
  });
  test('4: «Suscribir» POSTs subscribed_apps with NO body, then confirms', async () => {
    const r = await runScene({ subscribed: false }, true);
    assert.equal(r.results[3].code, 'subscribed_now');
    const posts = r.calls.filter((c) => c.method === 'POST');
    assert.equal(posts.length, 1);
    assert.equal(posts[0].path, `${WABA}/subscribed_apps`);
    assert.equal(posts[0].body, null);
    assert.equal(r.passed, true);
  });
  test('4: already subscribed + «Suscribir» requested → still no POST', async () => {
    const r = await runScene({ subscribed: true }, true);
    assert.equal(r.results[3].code, 'subscribed');
    assert.equal(r.calls.filter((c) => c.method === 'POST').length, 0);
  });

  test('5: the template list cannot be read', async () => {
    const r = await runScene({ templates: 'error' });
    assert.equal(r.results[4].code, 'no_permission');
    assert.equal(r.passed, false);
  });

  test('no result ever carries the token', async () => {
    for (const scene of [{}, { debug: goodDebug({ is_valid: false }) }, { waba: 'denied' as const }, { bizApp: true }, { templates: 'error' as const }]) {
      const r = await runScene(scene);
      assert.ok(!JSON.stringify(r.results).includes(TOKEN));
      assert.ok(!JSON.stringify(r.facts).includes(TOKEN));
    }
  });
});

describe('check 6: the send test', () => {
  const send = async (s: Scene['send'], input: Parameters<typeof sendTestMessage>[2] = { kind: 'text', to: '573001112233' }) => {
    const meta = fakeMeta({ send: s });
    const graph = createConnectionGraph({ config: CONFIG, token: TOKEN, phoneNumberId: PHONE, fetcher: meta.fetcher });
    return { out: await sendTestMessage(graph, PHONE, input), calls: meta.calls };
  };
  test('text: accepted with Meta\'s message id; exactly one POST to {phone}/messages', async () => {
    const { out, calls } = await send(undefined);
    assert.deepEqual(out, { outcome: 'accepted', messageId: 'wamid.TEST123' });
    assert.equal(calls.length, 1);
    const body = JSON.parse(calls[0].body!);
    assert.equal(body.to, '573001112233');
    assert.equal(body.type, 'text');
  });
  test('template: name + language', async () => {
    const { calls } = await send(undefined, { kind: 'template', to: '573001112233', name: 'hello_world', language: 'en_US' });
    assert.deepEqual(JSON.parse(calls[0].body!).template, { name: 'hello_world', language: { code: 'en_US' } });
  });
  test('window closed, recipient not allowed, expired token, network (unknown outcome)', async () => {
    assert.equal((await send({ status: 400, body: { error: { code: 131047 } } })).out.outcome, 'rejected');
    const w = (await send({ status: 400, body: { error: { code: 131047 } } })).out;
    assert.ok(w.outcome !== 'accepted' && w.code === 'window_closed');
    const na = (await send({ status: 400, body: { error: { code: 131030 } } })).out;
    assert.ok(na.outcome !== 'accepted' && na.code === 'recipient_not_allowed');
    const exp = (await send({ status: 401, body: { error: { code: 190 } } })).out;
    assert.ok(exp.outcome !== 'accepted' && exp.code === 'token_invalid');
    const net = (await send('network')).out;
    assert.equal(net.outcome, 'unknown');
  });
  test('the recipient is digits with a country code; the log shows it masked', () => {
    assert.equal(normalizeTestRecipient('+57 300 111 2233'), '573001112233');
    assert.equal(normalizeTestRecipient('3001'), null);
    assert.equal(normalizeTestRecipient('abc'), null);
    assert.equal(maskRecipient('573001112233'), '+57•••••2233');
  });
});

// ── the Dueño's words ───────────────────────────────────────────────────────────────────────────

describe('owner view words', () => {
  const JARGON = /\b(token|waba|api|cloud_api|disconnected|connected|green|yellow|red|código|code)\b|_/i;
  test('every internal state before «conectada» is one phase; attention + disconnected need attention', () => {
    const map: Record<ConnectionStatus, string> = {
      configuring: 'setting_up', checked_send_pending: 'setting_up', ready_to_send: 'setting_up',
      connected: 'connected', attention: 'attention', disconnected: 'attention',
    };
    for (const [status, phase] of Object.entries(map)) assert.equal(ownerPhase(status as ConnectionStatus), phase, status);
  });
  test('quality is Buena / Media / En riesgo / Sin calificar, each with one line', () => {
    assert.deepEqual(['GREEN', 'YELLOW', 'RED', 'UNKNOWN', null, 'SOMETHING_NEW'].map((q) => qualityView(q).label), ['Buena', 'Media', 'En riesgo', 'Sin calificar', 'Sin calificar', 'Sin calificar']);
    for (const q of ['GREEN', 'YELLOW', 'RED', null]) assert.ok(!JARGON.test(qualityView(q).explanation));
  });
  test('«requiere atención» never shows a Meta value, a code, or token / WABA / API, whatever the code', () => {
    const codes = [...Object.keys(CHECK_FIX), 'token_unreadable', 'skipped', 'quality_red', 'DISCONNECTED', '', null, 'x_unknown_9'];
    for (const code of codes) {
      const a = ownerAttention(code);
      for (const text of [a.title, a.what, a.impact]) assert.ok(!JARGON.test(text), `${code}: ${text}`);
    }
    assert.match(ownerAttention('token_invalid').title, /perdió el acceso/);
    assert.match(ownerAttention('number_not_connected').title, /se desconectó/);
    assert.match(ownerAttention('x_unknown_9').title, /dejó de funcionar/);
  });
  test('the owner component itself writes none of the staff words', () => {
    const src = readFileSync(new URL('../../web/components/whatsapp/OwnerConnectionView.tsx', import.meta.url), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    const strings = [...src.matchAll(/"([^"]*)"|>([^<>{}]+)</g)].map((m) => (m[1] ?? m[2]).trim()).filter((t) => /[a-záéíóúñ]{3}/i.test(t) && /\s/.test(t));
    assert.ok(strings.length > 20, 'found the copy');
    for (const t of strings) assert.ok(!/\b(token|WABA|API|CLOUD_API|DISCONNECTED)\b/.test(t), t);
  });
});

describe('staff copy', () => {
  test('every failure code the checks and the test send can produce has a «Cómo arreglarlo»', () => {
    const src = readFileSync(new URL('../../src/connections/checks.ts', import.meta.url), 'utf8');
    const codes = new Set([
      ...[...src.matchAll(/fail\(\d, '([a-z_]+)'/g)].map((m) => m[1]),
      ...[...src.matchAll(/\d+: \['([a-z_]+)', '/g)].map((m) => m[1]),
      ...[...src.matchAll(/code: '([a-z_]+)', reason/g)].map((m) => m[1]),
    ]);
    codes.delete('skipped');
    assert.ok(codes.size >= 25, `found ${codes.size} codes`);
    for (const code of codes) assert.ok(CHECK_FIX[code], `no fix for ${code}`);
  });
  test('counts are pluralised', () => {
    assert.equal(plural(1, 'plantilla', 'plantillas'), '1 plantilla');
    assert.equal(plural(0, 'plantilla', 'plantillas'), '0 plantillas');
    assert.equal(plural(3, 'plantilla', 'plantillas'), '3 plantillas');
  });
});

// ── source contracts ────────────────────────────────────────────────────────────────────────────

describe('source contracts', () => {
  const read = (p: string) => readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8');
  test('the connection code never logs and never touches callbacks or overrides', () => {
    for (const p of ['src/connections/graph.ts', 'src/connections/checks.ts', 'src/connections/whatsapp.ts']) {
      let s = read(p);
      assert.ok(!/logger\.|console\./.test(s), `${p} logs`);
      assert.ok(!/override_callback_uri['"]?\s*:/.test(s), `${p} sets an override`);
      if (p === 'src/connections/graph.ts') {
        // saas-2.7: the entry watcher READS the app's general subscription — one GET, in one method.
        const m = /\n {4}appSubscriptions\(\) \{([\s\S]*?)\n {4}\},/.exec(s);
        assert.ok(m, 'graph.ts has the read-only appSubscriptions method');
        assert.match(m![1], /method: 'GET'/);
        assert.ok(!/POST|DELETE|body:/.test(m![1]), 'appSubscriptions only reads');
        s = s.replace(m![0], '');
      }
      assert.ok(!/\/subscriptions/.test(s), `${p} calls app subscriptions`);
    }
  });
  test('the connection code reaches the network only through fetchForWhatsappConnection', () => {
    for (const p of ['src/connections/graph.ts', 'src/connections/checks.ts', 'src/connections/whatsapp.ts', 'src/connections/health.ts']) {
      assert.ok(!/[^.\w]fetch\(/.test(read(p)), `${p} calls fetch directly`);
    }
  });
  test('the Dueño gate is the owner-only key; the checks require the agency tier; the test send is the Dueño\'s too', () => {
    const gate = read('web/lib/whatsappConnectionAccess.ts');
    assert.match(gate, /can\(scope, "inbox\.channels\.manage", clientId\)/);
    assert.match(gate, /opts\.staffOnly && !staff/);
    assert.match(read('web/app/api/whatsapp-connection/[clientId]/check/route.ts'), /staffOnly: true/);
    // saas-ES, operator decision 4: the Dueño sends the test and answers «¿Te llegó?» — and gets the owner view.
    for (const r of ['test-send', 'test-send/confirm']) {
      const s = read(`web/app/api/whatsapp-connection/[clientId]/${r}/route.ts`);
      assert.match(s, /staffOnly: false/, r);
      assert.match(s, /viewer: ctx\.viewer/, r);
    }
  });
});
