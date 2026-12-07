import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runTestNumberOverride, overrideBody, urlKind, STAGING_CALLBACK, TEST_PHONE, GALLERY_PHONES, type OverrideMode } from '../../src/saas/testNumberOverride.js';

/**
 * saas-2.5 stop point D. MAI's token reaches every account shared with the app (Gallery's too), so
 * the protection is in the script: one fixed number, staging only, and a before/after comparison.
 * A fake Meta records every request; these tests pin that nothing else can ever be written.
 */
const TOKEN = 'EAAfake-system-user-token', SECRET = 'fake-app-secret', VERIFY = 'fake-verify-token';
const env = { MAI_ENV: 'staging', META_APP_ID: '10000000001', META_APP_SECRET: SECRET, META_WEBHOOK_VERIFY_TOKEN: VERIFY, META_GRAPH_VERSION: 'v25.0' };

function fakeMeta(opts: { changeGalleryOnPost?: boolean; postStatus?: number } = {}) {
  const calls: Array<{ method: string; url: string; body: any; auth: string | null }> = [];
  const overrides: Record<string, string | undefined> = {};
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input), method = init?.method ?? 'GET';
    const auth = new Headers(init?.headers).get('authorization');
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    calls.push({ method, url, body, auth });
    if (method === 'POST') {
      if (opts.postStatus && opts.postStatus !== 200) return Response.json({ error: { code: 100, message: 'private provider text' } }, { status: opts.postStatus });
      overrides[TEST_PHONE] = body.webhook_configuration.override_callback_uri || undefined;
      if (opts.changeGalleryOnPost) overrides[GALLERY_PHONES[0]] = 'https://elsewhere.example.test/hook';
      return Response.json({ success: true });
    }
    const m = /\/v25\.0\/(\d+)\?fields=webhook_configuration$/.exec(url);
    if (m) return Response.json({ webhook_configuration: { application: 'https://n8n.example.test/webhook/x', ...(overrides[m[1]] ? { phone_number: overrides[m[1]] } : {}) } });
    if (url.endsWith('/10000000001/subscriptions')) return Response.json({ data: [{ object: 'whatsapp_business_account', active: true, callback_url: 'https://n8n.example.test/webhook/x', fields: [{ name: 'messages' }] }] });
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
  return { calls, fetcher };
}

async function run(mode: OverrideMode, o: { env?: Record<string, string | undefined>; phone?: string; meta?: ReturnType<typeof fakeMeta> } = {}) {
  const meta = o.meta ?? fakeMeta(), lines: string[] = [];
  const result = await runTestNumberOverride(mode, {
    env: o.env ?? env, fetch: meta.fetcher, log: (l) => lines.push(l),
    loadAccount: async () => ({ externalAccountId: o.phone ?? TEST_PHONE, accessToken: TOKEN }),
  });
  return { result, lines, calls: meta.calls };
}

test('check (the default) only reads', async () => {
  const { result, calls } = await run('check');
  assert.ok(result.before);
  assert.ok(calls.length > 0 && calls.every((c) => c.method === 'GET'));
  assert.equal(result.before!.numbers[TEST_PHONE].phone, 'none');
  assert.deepEqual(result.before!.appSubscription, { active: true, url: 'n8n', fields: ['messages'] });
});

test('apply sends exactly ONE write, to the fixed test number, pointing at staging — and verifies it', async () => {
  const { result, calls } = await run('apply');
  const posts = calls.filter((c) => c.method !== 'GET');
  assert.equal(posts.length, 1);
  assert.equal(posts[0].url, `https://graph.facebook.com/v25.0/${TEST_PHONE}`);
  assert.deepEqual(posts[0].body, { webhook_configuration: { override_callback_uri: STAGING_CALLBACK, verify_token: VERIFY } });
  assert.equal(posts[0].auth, `Bearer ${TOKEN}`);
  assert.deepEqual(result.verify, { testNumberOverride: 'staging', asExpected: true, othersUntouched: true });
  for (const c of calls) assert.ok(!/subscribed_apps|subscriptions$/.test(c.url) || c.method === 'GET', 'never writes the app or WABA subscription');
});

test('remove blanks the override and verifies it is gone', async () => {
  const meta = fakeMeta();
  await run('apply', { meta });
  const { result, calls } = await run('remove', { meta });
  const post = calls.filter((c) => c.method === 'POST').at(-1)!;
  assert.deepEqual(post.body, { webhook_configuration: { override_callback_uri: '' } });
  assert.deepEqual(result.verify, { testNumberOverride: 'none', asExpected: true, othersUntouched: true });
});

test('a change to Gallery\'s numbers or the app subscription between before and after is reported', async () => {
  const { result } = await run('apply', { meta: fakeMeta({ changeGalleryOnPost: true }) });
  assert.equal(result.verify!.othersUntouched, false);
});

test('refuses — sending nothing — outside staging, for another number, or without the staging config', async () => {
  for (const [label, o] of [
    ['production env', { env: { ...env, MAI_ENV: 'production' } }],
    ['no MAI_ENV', { env: { ...env, MAI_ENV: undefined } }],
    ['no verify token', { env: { ...env, META_WEBHOOK_VERIFY_TOKEN: undefined } }],
    ['Gallery number on the connection', { phone: GALLERY_PHONES[0] }],
  ] as const) {
    const { result, calls } = await run('apply', o);
    assert.ok(result.refused, label);
    assert.equal(calls.length, 0, `${label}: no request at all`);
  }
});

test('a failed write is reported without provider text', async () => {
  const { result, lines } = await run('apply', { meta: fakeMeta({ postStatus: 400 }) });
  assert.deepEqual(result.post, { status: 400, ok: false, errorCode: 100 });
  assert.ok(!lines.join('\n').includes('private provider text'));
});

test('no output line ever contains the token, the app secret, the verify token or a full URL', async () => {
  for (const mode of ['check', 'apply', 'remove'] as const) {
    const { lines } = await run(mode);
    const out = lines.join('\n');
    for (const secret of [TOKEN, SECRET, VERIFY, 'https://']) assert.ok(!out.includes(secret), `${mode}: ${secret}`);
  }
});

test('the body and URL kinds', () => {
  assert.deepEqual(overrideBody('remove', VERIFY), { webhook_configuration: { override_callback_uri: '' } });
  assert.equal(urlKind(STAGING_CALLBACK), 'staging');
  assert.equal(urlKind('https://app.montserratai.com.co/api/inbox-channels/meta'), 'production');
  assert.equal(urlKind(undefined), 'none');
  assert.equal(urlKind('not a url'), 'unparseable');
});

test('the script source writes only through the constant (no other POST path, no subscription writes)', () => {
  const src = readFileSync(new URL('../../src/saas/testNumberOverride.ts', import.meta.url), 'utf8');
  assert.equal((src.match(/method: 'POST'/g) ?? []).length, 1);
  assert.match(src, /deps\.fetch\(graph\(TEST_PHONE\), \{\s+method: 'POST'/);
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  assert.doesNotMatch(code, /subscribed_apps/, 'no request ever names the WABA subscription');
});
