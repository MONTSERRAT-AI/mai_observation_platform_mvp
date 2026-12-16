import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { afterEach, test } from 'node:test';
import {
  STAGING_BLOCKED_CODE,
  STAGING_BLOCKED_MESSAGE,
  assertEgressAllowed,
  egressDecision,
  installFetchGuard,
  isEgressBlockedError,
  isStagingEnv,
  stagingAllowList,
  uninstallFetchGuardForTests,
} from '../../src/egress.js';
import { createN8nClient } from '../../src/n8n/client.js';
import { sendOfficialMetaText } from '../../src/inboxChannels/sendText.js';
import { sendOfficialTemplate } from '../../src/inboxTemplates/meta.js';
import { fetchProjects } from '../../src/openai/adminClient.js';
import { pinnedTransport } from '../../src/outbound/transport.js';

/**
 * ops-1 §1 — the staging kill switch (src/egress.ts). Staging holds a copy of REAL data, so with
 * MAI_ENV=staging every egress path must be blocked BEFORE any network call; with it unset, nothing
 * changes. The integration suite (stagingEgress.test.ts) covers the DB-recorded paths (outbound
 * deliveries, handoff replies, email).
 */

const STAGING = { MAI_ENV: 'staging' };
const saved = { ...process.env };
afterEach(() => {
  for (const k of ['MAI_ENV', 'RAILWAY_ENVIRONMENT_NAME', 'STAGING_EGRESS_ALLOW']) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  uninstallFetchGuardForTests();
});

/** A fetch that records calls and fails the test's expectation if reached. */
function spyFetch() {
  const calls: string[] = [];
  const f = (async (input: Parameters<typeof fetch>[0]) => {
    calls.push(String(input instanceof Request ? input.url : input));
    return new Response(JSON.stringify({ messages: [{ id: 'wamid.X' }], data: [], has_more: false }), { status: 200 });
  }) as typeof fetch;
  return { f, calls };
}

// ── when is a process staging ─────────────────────────────────────────────────

test('production / local: MAI_ENV unset or "production", Railway env production or unset → not staging', () => {
  assert.equal(isStagingEnv({}), false);
  assert.equal(isStagingEnv({ MAI_ENV: '' }), false);
  assert.equal(isStagingEnv({ MAI_ENV: 'production' }), false);
  assert.equal(isStagingEnv({ MAI_ENV: ' Production ' }), false);
  assert.equal(isStagingEnv({ RAILWAY_ENVIRONMENT_NAME: 'production' }), false);
});

test('staging: MAI_ENV=staging, ANY other MAI_ENV value (fail closed), or a non-production Railway env', () => {
  assert.equal(isStagingEnv(STAGING), true);
  assert.equal(isStagingEnv({ MAI_ENV: 'stagin' }), true, 'a typo must block, never pass as production');
  assert.equal(isStagingEnv({ RAILWAY_ENVIRONMENT_NAME: 'staging' }), true, 'staging that forgot MAI_ENV is still blocked');
  assert.equal(isStagingEnv({ RAILWAY_ENVIRONMENT_NAME: 'pr-12' }), true);
  assert.equal(isStagingEnv({ MAI_ENV: 'production', RAILWAY_ENVIRONMENT_NAME: 'staging' }), true);
});

// ── the decision ──────────────────────────────────────────────────────────────

test('outside staging every target is allowed (nothing changes)', () => {
  for (const url of ['https://api.resend.com/emails', 'https://graph.facebook.com/v21.0/1/messages', 'not a url', null]) {
    assert.deepEqual(egressDecision(url, { env: {} }), { allowed: true });
  }
});

test('in staging every external host is blocked by default', () => {
  for (const url of [
    'https://api.resend.com/emails',
    'https://graph.facebook.com/v21.0/123/messages',
    'https://n8n.gallery.example/webhook/handoff',
    'https://api.openai.com/v1/organization/costs',
    'https://acc.r2.cloudflarestorage.com',
    'https://challenges.cloudflare.com/turnstile/v0/siteverify',
    'https://staging.invalid/outbound/x',
  ]) {
    const d = egressDecision(url, { env: STAGING, method: 'POST' });
    assert.equal(d.allowed, false, url);
  }
  assert.deepEqual(egressDecision('not a url', { env: STAGING }), { allowed: false, host: null }, 'unparseable → blocked');
});

test('STAGING_EGRESS_ALLOW (exact hostnames, empty by default) opens a test receiver on purpose', () => {
  const env = { ...STAGING, STAGING_EGRESS_ALLOW: 'n8n-test.example.com, https://other.example.org/path' };
  assert.deepEqual(stagingAllowList(env), ['n8n-test.example.com', 'other.example.org']);
  assert.equal(egressDecision('https://n8n-test.example.com/webhook/x', { env, method: 'POST' }).allowed, true);
  assert.equal(egressDecision('https://other.example.org/', { env }).allowed, true);
  assert.equal(egressDecision('https://evil.n8n-test.example.com/', { env }).allowed, false, 'exact match only');
  assert.deepEqual(stagingAllowList(STAGING), []);
});

test('staging still allows loopback, its own host, Google sign-in, and READS of the public image host', () => {
  const env = { ...STAGING, BETTER_AUTH_URL: 'https://web-staging.up.railway.app', R2_PUBLIC_URL: 'https://pub-abc.r2.dev' };
  assert.equal(egressDecision('http://127.0.0.1:3000/x', { env }).allowed, true);
  assert.equal(egressDecision('http://localhost:3000/x', { env }).allowed, true);
  assert.equal(egressDecision('https://web-staging.up.railway.app/api/x', { env }).allowed, true);
  assert.equal(egressDecision('https://oauth2.googleapis.com/token', { env, method: 'POST' }).allowed, true);
  assert.equal(egressDecision('https://pub-abc.r2.dev/logos/a.png', { env, method: 'GET' }).allowed, true);
  assert.equal(egressDecision('https://pub-abc.r2.dev/logos/a.png', { env, method: 'PUT' }).allowed, false);
});

test('assertEgressAllowed throws EgressBlockedError carrying the user-facing reason', () => {
  process.env.MAI_ENV = 'staging';
  assert.throws(
    () => assertEgressAllowed('https://api.resend.com/emails', 'email'),
    (err: unknown) => isEgressBlockedError(err) && (err as Error).message === STAGING_BLOCKED_MESSAGE && (err as { code: string }).code === STAGING_BLOCKED_CODE,
  );
  delete process.env.MAI_ENV;
  assert.doesNotThrow(() => assertEgressAllowed('https://api.resend.com/emails', 'email'));
});

// ── the global fetch backstop ─────────────────────────────────────────────────

test('installFetchGuard: a no-op outside staging (production fetch is never touched)', () => {
  const before = globalThis.fetch;
  assert.equal(installFetchGuard({}), false);
  assert.equal(globalThis.fetch, before);
});

test('installFetchGuard: in staging every fetch is checked first; blocked hosts reject without a network call', async () => {
  const real = globalThis.fetch;
  const { f, calls } = spyFetch();
  globalThis.fetch = f;
  try {
    process.env.MAI_ENV = 'staging';
    process.env.STAGING_EGRESS_ALLOW = 'allowed.example.com';
    assert.equal(installFetchGuard(), true);
    assert.equal(installFetchGuard(), true, 'idempotent');
    await assert.rejects(fetch('https://graph.facebook.com/v21.0/1/messages', { method: 'POST' }), (e: unknown) => isEgressBlockedError(e));
    await assert.rejects(fetch(new Request('https://api.openai.com/v1/chat/completions', { method: 'POST' })), (e: unknown) => isEgressBlockedError(e));
    assert.deepEqual(calls, [], 'nothing reached the network');
    await fetch('https://allowed.example.com/hook');
    assert.deepEqual(calls, ['https://allowed.example.com/hook']);
  } finally {
    uninstallFetchGuardForTests();
    globalThis.fetch = real;
  }
});

// ── each chokepoint, with MAI_ENV=staging vs unset ────────────────────────────

test('n8n API: blocked in staging before the fetch; unchanged when unset', async () => {
  const { f, calls } = spyFetch();
  const real = globalThis.fetch;
  globalThis.fetch = f;
  try {
    const client = createN8nClient({ baseUrl: 'https://n8n.gallery.example', apiKey: 'k' });
    process.env.MAI_ENV = 'staging';
    await assert.rejects(client.listWorkflows({}), (e: Error) => e.message === STAGING_BLOCKED_MESSAGE);
    assert.equal(calls.length, 0);
    delete process.env.MAI_ENV;
    await client.listWorkflows({}).catch(() => undefined); // the fake body may not validate — only the call matters
    assert.equal(calls.length, 1);
  } finally {
    globalThis.fetch = real;
  }
});

test('OpenAI admin: blocked in staging (not retried); unchanged when unset', async () => {
  const { f, calls } = spyFetch();
  const policy = { retries: 3, baseDelayMs: 1, maxDelayMs: 1, random: () => 0, sleep: async () => {} };
  process.env.MAI_ENV = 'staging';
  await assert.rejects(fetchProjects('sk-admin', f, policy), (e: Error) => e.message === STAGING_BLOCKED_MESSAGE);
  assert.equal(calls.length, 0);
  delete process.env.MAI_ENV;
  await fetchProjects('sk-admin', f, policy).catch(() => undefined);
  assert.ok(calls.length >= 1);
});

test('Meta text + template sends: a definite "rejected" with the reason in staging; sent when unset', async () => {
  const { f, calls } = spyFetch();
  const credentials = { graphVersion: 'v21.0', phoneNumberId: '123', accessToken: 't' };
  const text = { credentials, recipient: '573001234567', messageId: 'm1', text: 'hola', appSecret: 's' };
  const tpl = { ...credentials, wabaId: '9' };
  process.env.MAI_ENV = 'staging';
  assert.deepEqual(await sendOfficialMetaText(text, f), { kind: 'rejected', code: STAGING_BLOCKED_CODE, error: STAGING_BLOCKED_MESSAGE });
  assert.deepEqual(await sendOfficialTemplate(tpl, { to: '573001234567' }, f), { kind: 'rejected', error: STAGING_BLOCKED_MESSAGE });
  assert.equal(calls.length, 0);
  delete process.env.MAI_ENV;
  assert.equal((await sendOfficialMetaText(text, f)).kind, 'sent');
  assert.equal((await sendOfficialTemplate(tpl, { to: '573001234567' }, f)).kind, 'sent');
  assert.equal(calls.length, 2);
});

test('saas-4A Inbox text reply via the WhatsApp connection: only allowed connections AND test recipients in staging', async () => {
  const { f, calls } = spyFetch();
  const credentials = { graphVersion: 'v21.0', phoneNumberId: '123', accessToken: 't' };
  const text = { credentials, recipient: '573001234567', messageId: 'm1', text: 'hola', appSecret: 's', via: 'whatsapp_connection' as const };
  const blocked = { kind: 'rejected', code: STAGING_BLOCKED_CODE, error: STAGING_BLOCKED_MESSAGE };
  const staging = (extra: Record<string, string>) => ({ MAI_ENV: 'staging', ...extra });
  // Nothing listed, only the phone, only the recipient: a definite «not sent», no request.
  assert.deepEqual(await sendOfficialMetaText(text, f, staging({})), blocked);
  assert.deepEqual(await sendOfficialMetaText(text, f, staging({ STAGING_META_PHONE_ALLOW: '123' })), blocked);
  assert.deepEqual(await sendOfficialMetaText(text, f, staging({ STAGING_ENGINE_RECIPIENT_ALLOW: '573001234567' })), blocked);
  // Another customer on an allowed connection: still blocked.
  assert.deepEqual(await sendOfficialMetaText({ ...text, recipient: '573009999999' }, f, staging({ STAGING_META_PHONE_ALLOW: '123', STAGING_ENGINE_RECIPIENT_ALLOW: '573001234567' })), blocked);
  assert.equal(calls.length, 0);
  // Both lists match: sent (the «+» form of the listed phone counts too).
  assert.equal((await sendOfficialMetaText(text, f, staging({ STAGING_META_PHONE_ALLOW: '123', STAGING_ENGINE_RECIPIENT_ALLOW: '+573001234567' }))).kind, 'sent');
  assert.equal(calls.length, 1);
  // Without `via` the general kill switch still blocks it even with both lists (native assistant).
  const { via: _via, ...general } = text;
  process.env.MAI_ENV = 'staging'; // the general switch reads the process environment
  assert.deepEqual(await sendOfficialMetaText(general, f, staging({ STAGING_META_PHONE_ALLOW: '123', STAGING_ENGINE_RECIPIENT_ALLOW: '573001234567' })), blocked);
  delete process.env.MAI_ENV;
  // Outside staging: the same Graph call as before.
  assert.equal((await sendOfficialMetaText(text, f, {})).kind, 'sent');
  assert.equal(calls.length, 2);
});

test('saas-4A Inbox text reply in a guarded staging process (no test fetcher, as in production): the door gets through the guard', async () => {
  const { f, calls } = spyFetch();
  const real = globalThis.fetch;
  globalThis.fetch = f;
  try {
    process.env.MAI_ENV = 'staging';
    assert.equal(installFetchGuard(), true);
    const env = { MAI_ENV: 'staging', STAGING_META_PHONE_ALLOW: '123', STAGING_ENGINE_RECIPIENT_ALLOW: '573001234567' };
    const text = { credentials: { graphVersion: 'v21.0', phoneNumberId: '123', accessToken: 't' }, recipient: '573001234567', messageId: 'm1', text: 'hola', appSecret: 's', via: 'whatsapp_connection' as const };
    assert.equal((await sendOfficialMetaText(text, undefined, env)).kind, 'sent');
    assert.equal(calls.length, 1);
  } finally {
    uninstallFetchGuardForTests();
    globalThis.fetch = real;
  }
});

test('outbound transport backstop: no socket opened in staging', async () => {
  let opened = 0;
  const transport = pinnedTransport({ requestImpl: (() => { opened += 1; throw new Error('should not open'); }) as never });
  process.env.MAI_ENV = 'staging';
  const r = await transport({ url: new URL('https://hooks.example.com/x'), address: '93.184.216.34', family: 4, headers: {}, body: '{}' });
  assert.equal(r.kind, 'error');
  assert.equal(opened, 0);
});

// ── wiring contracts (entrypoints + server-only modules the unit runner cannot import) ─────

test('every process installs the fetch guard at start, and the server-only chokepoints consult the policy', () => {
  const read = (p: string) => readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8');
  assert.match(read('src/index.ts'), /installFetchGuard\(\)/);
  assert.match(read('src/maintenanceMain.ts'), /installFetchGuard\(\)/);
  assert.match(read('web/instrumentation-node.ts'), /installFetchGuard\(\)/);
  assert.match(read('web/lib/r2.ts'), /assertEgressAllowed\(endpoint/);
  assert.match(read('src/storage/publicImageStore.ts'), /assertEgressAllowed\(endpoint/);
  assert.match(read('src/storage/s3PrivateStore.ts'), /checkEgress\(config\.endpoint/);
  assert.match(read('web/app/layout.tsx'), /<StagingBanner \/>/);
  assert.match(read('web/components/StagingBanner.tsx'), /Entorno de pruebas — los datos son una copia; nada sale de aquí/);
  // Staging carries no Resend key on purpose; the production boot check must not reject it.
  assert.match(read('web/lib/auth.ts'), /isDeployedProduction && !isStagingEnv\(\) && !isEmailConfigured/);
});
