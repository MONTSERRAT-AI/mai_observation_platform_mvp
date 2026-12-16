import { strict as assert } from 'node:assert';
import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { describe, test } from 'node:test';
import { createEntryGraph, EntryGraphUsageError } from '../../src/connections/entryGraph.js';

/**
 * saas-C2-4 — the unit half of «Mover / Devolver / Restaurar entrada» (the DB + fake-Meta half is
 * test/integration/whatsappConnectionOps.test.ts):
 *  - entryGraph.ts writes ONLY the connection's own number, with exactly Meta's override body, only
 *    towards this environment's entry, staging-gated by the number;
 *  - the guard: only the orchestrator imports it, and it never touches the account or the app level.
 */

const PHONE = '1079483095237963';
const OWN = 'https://mai.example/api/inbox-channels/meta';
const ENV = { BETTER_AUTH_URL: 'https://mai.example' };
const CONFIG = { appId: '1308753707747423', appSecret: 'fake-secret', webhookVerifyToken: 'fake-verify', graphVersion: 'v25.0' };
const TOKEN = 'EAAG-fake-system-user-token-0000';

type Call = { url: URL; method: string; headers: Record<string, string>; body: string | null };
function recorder(response: unknown = { success: true }, status = 200) {
  const calls: Call[] = [];
  const fetcher = (async (input: URL | string, init?: RequestInit) => {
    calls.push({ url: new URL(String(input)), method: init?.method ?? 'GET', headers: (init?.headers ?? {}) as Record<string, string>, body: (init?.body as string) ?? null });
    return new Response(JSON.stringify(response), { status, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return { calls, fetcher };
}

describe('entryGraph: the two writes', () => {
  test('set: one POST on the own number, Meta\'s exact body, token only in the header, appsecret_proof', async () => {
    const { calls, fetcher } = recorder();
    const r = await createEntryGraph({ config: CONFIG, token: TOKEN, phoneNumberId: PHONE, fetcher, env: ENV }).setNumberOverride(OWN, 'fake-verify');
    assert.equal(r.ok, true);
    assert.equal(calls.length, 1);
    const c = calls[0];
    assert.equal(c.method, 'POST');
    assert.equal(c.url.pathname, `/v25.0/${PHONE}`);
    assert.ok(c.url.searchParams.get('appsecret_proof'));
    assert.ok(!c.url.search.includes(TOKEN));
    assert.equal(c.headers.Authorization, `Bearer ${TOKEN}`);
    assert.deepEqual(JSON.parse(c.body!), { webhook_configuration: { override_callback_uri: OWN, verify_token: 'fake-verify' } });
  });

  test('remove: Meta\'s empty override on the same number', async () => {
    const { calls, fetcher } = recorder();
    await createEntryGraph({ config: CONFIG, token: TOKEN, phoneNumberId: PHONE, fetcher, env: ENV }).removeNumberOverride();
    assert.equal(calls[0].url.pathname, `/v25.0/${PHONE}`);
    assert.deepEqual(JSON.parse(calls[0].body!), { webhook_configuration: { override_callback_uri: '' } });
  });

  test('never towards anything but this environment\'s own entry', () => {
    const g = createEntryGraph({ config: CONFIG, token: TOKEN, phoneNumberId: PHONE, fetcher: recorder().fetcher, env: ENV });
    for (const url of ['https://other.example/api/inbox-channels/meta', 'http://mai.example/api/inbox-channels/meta', 'https://mai.example/api/other', 'https://n8n.example/webhook/x', '']) {
      assert.throws(() => g.setNumberOverride(url, 'v'), EntryGraphUsageError, url);
    }
    assert.throws(() => g.setNumberOverride(OWN, ''), EntryGraphUsageError);
    assert.throws(() => createEntryGraph({ config: CONFIG, token: TOKEN, phoneNumberId: '12/subscribed_apps', env: ENV }), EntryGraphUsageError);
    assert.throws(() => createEntryGraph({ config: CONFIG, token: '', phoneNumberId: PHONE, env: ENV }), EntryGraphUsageError);
  });

  test('staging: a number outside STAGING_META_PHONE_ALLOW is blocked before Meta', async () => {
    const prev = { MAI_ENV: process.env.MAI_ENV, STAGING_META_PHONE_ALLOW: process.env.STAGING_META_PHONE_ALLOW };
    process.env.MAI_ENV = 'staging';
    process.env.STAGING_META_PHONE_ALLOW = '1079483095237963';
    try {
      const { calls, fetcher } = recorder();
      const r = await createEntryGraph({ config: CONFIG, token: TOKEN, phoneNumberId: '1329841990217604', fetcher, env: ENV }).removeNumberOverride();
      assert.deepEqual(r, { ok: false, kind: 'blocked' });
      assert.equal(calls.length, 0);
    } finally {
      for (const [k, v] of Object.entries(prev)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }
  });
});

describe('the guard: the entry writes live in ONE file, used by ONE orchestrator', () => {
  const root = new URL('../../', import.meta.url);
  const code = (p: string) => readFileSync(new URL(p, root), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const files = execSync('git ls-files --cached --others --exclude-standard -- src web/app web/lib web/components scripts', { cwd: root })
    .toString().trim().split('\n').filter((p) => /\.(ts|tsx|mjs|js)$/.test(p));

  test('only src/connections/entry.ts imports entryGraph.ts', () => {
    const importers = files.filter((p) => p !== 'src/connections/entryGraph.ts' && /from ['"][^'"]*entryGraph\.js['"]/.test(code(p)));
    assert.deepEqual(importers, ['src/connections/entry.ts']);
  });

  test('entryGraph.ts never touches the account or the app level, and logs nothing', () => {
    const s = code('src/connections/entryGraph.ts');
    assert.ok(!/subscribed_apps|\/subscriptions|\/register/.test(s));
    assert.ok(!/'DELETE'/.test(s));
    assert.ok(!/logger\.|console\./.test(s));
  });

  test('the orchestrator records the route only after the read-back shows it', () => {
    const s = code('src/connections/entry.ts');
    const readBack = s.indexOf('for (const wait of READ_BACK_WAITS_MS)');
    const finalRecord = s.lastIndexOf("await record(want === 'own' ? 'phone_override' : 'app')");
    assert.ok(readBack > 0 && finalRecord > readBack);
    assert.ok(!/logger\.|console\./.test(s));
  });
});
