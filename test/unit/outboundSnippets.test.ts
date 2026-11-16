import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { createRequire } from 'node:module';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { generateSecret, signatureHeader, verifySignature } from '../../src/outbound/signing.js';
import {
  DUPLICATES_RULE,
  ENVELOPE_EXAMPLE,
  N8N_VERIFY_SNIPPET,
  NODE_VERIFY_SNIPPET,
  REQUEST_HEADERS,
} from '../../web/lib/outbound/snippets.js';

/**
 * hooks-2 — the verification code shown to owners in «Cómo conectarlo» is EXECUTED here against the
 * real signer (src/outbound/signing.ts), so the docs are proven correct, not just plausible.
 */
const require = createRequire(import.meta.url);

type Verify = (rawBody: string | Buffer, header: string, secret: string, nowSeconds?: number) => boolean;
const verify = new Function('require', 'Buffer', `${NODE_VERIFY_SNIPPET}\nreturn verifyMaiSignature;`)(require, Buffer) as Verify;

const body = JSON.stringify({ id: 'evt_1', delivery_id: 'dlv_1', type: 'appointment.created', data: { contact: { first_name: 'María José', note: 'ñandú ✓' } } });
const now = () => Math.floor(Date.now() / 1000);

test('node snippet: a valid signature passes (string and raw Buffer body, non-ASCII UTF-8)', () => {
  const secret = generateSecret();
  const t = now();
  const header = signatureHeader(body, [secret], t);
  assert.equal(verifySignature({ header, rawBody: body, secret }), true, 'reference agrees');
  assert.equal(verify(body, header, secret), true);
  assert.equal(verify(Buffer.from(body, 'utf8'), header, secret), true);
});

test('node snippet: tampered body, wrong secret, missing header fail', () => {
  const secret = generateSecret();
  const header = signatureHeader(body, [secret], now());
  assert.equal(verify(body.replace('María', 'Maria'), header, secret), false);
  assert.equal(verify(body, header, generateSecret()), false);
  assert.equal(verify(body, '', secret), false);
  assert.equal(verify(body, header.split(',')[0], secret), false, 't without v1');
  // A base64-decoded key is NOT the key: the whole "whsec_…" string is.
  const decoded = Buffer.from(secret.slice('whsec_'.length), 'base64url').toString('latin1');
  assert.equal(verify(body, header, decoded), false);
});

test('node snippet: a timestamp older (or newer) than 300 s fails; at the edge it passes', () => {
  const secret = generateSecret();
  const t = now();
  const header = signatureHeader(body, [secret], t);
  assert.equal(verify(body, header, secret, t + 301), false);
  assert.equal(verify(body, header, secret, t - 301), false);
  assert.equal(verify(body, header, secret, t + 300), true);
  const old = signatureHeader(body, [secret], t - 3600);
  assert.equal(verify(body, old, secret), false);
});

test('node snippet: during a rotation (two v1) either secret verifies', () => {
  const next = generateSecret();
  const prev = generateSecret();
  const header = signatureHeader(body, [next, prev], now());
  assert.equal(header.split(',').filter((p) => p.startsWith('v1=')).length, 2);
  assert.equal(verify(body, header, next), true);
  assert.equal(verify(body, header, prev), true);
  assert.equal(verify(body, header, generateSecret()), false);
});

/** Runs the n8n Code-node snippet the way n8n does: an async function body with `$input` and
 *  `this.helpers`, `require` available, top-level `return`. */
async function runN8n(opts: { secret: string; header: string; raw: string; mode: 'memory' | 'disk' | 'noRawBody' }) {
  assert.ok(N8N_VERIFY_SNIPPET.includes("const SECRET = 'whsec_PEGA_AQUI_TU_CLAVE'"));
  const code = N8N_VERIFY_SNIPPET.replace("'whsec_PEGA_AQUI_TU_CLAVE'", JSON.stringify(opts.secret));
  const buf = Buffer.from(opts.raw, 'utf8');
  // What n8n's Webhook node emits: with «Raw Body» the bytes are in binary.data (memory mode keeps
  // them inline, filesystem mode keeps only an id); without it there is no binary at all.
  const binary =
    opts.mode === 'noRawBody'
      ? undefined
      : opts.mode === 'memory'
        ? { data: { data: buf.toString('base64'), mimeType: 'application/json' } }
        : { data: { id: 'filesystem-v2:abc', mimeType: 'application/json' } };
  const item = { json: { headers: { 'mai-signature': opts.header }, body: {} }, binary };
  const $input = { first: () => item };
  const helpers = { getBinaryDataBuffer: async (i: number, prop: string) => (i === 0 && prop === 'data' ? buf : Buffer.alloc(0)) };
  const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor as new (...args: string[]) => (...a: unknown[]) => Promise<unknown>;
  const fn = new AsyncFunction('require', 'Buffer', '$input', code);
  return fn.call({ helpers }, require, Buffer, $input) as Promise<{ json: Record<string, unknown> }[]>;
}

test('n8n snippet: parses as a Code-node body and uses the same algorithm', () => {
  // Parses (wrapped as n8n wraps it: an async function, so top-level await/return are legal).
  new vm.Script(`(async function () {\n${N8N_VERIFY_SNIPPET}\n})`);
  new vm.Script(NODE_VERIFY_SNIPPET);
  for (const needle of ["createHmac('sha256', SECRET)", "update(t + '.', 'utf8')", 'timingSafeEqual', "'mai-signature'", "getBinaryDataBuffer(0, 'data')", '> 300', 'NODE_FUNCTION_ALLOW_BUILTIN=crypto', 'Raw Body']) {
    assert.ok(N8N_VERIFY_SNIPPET.includes(needle), `n8n snippet has ${needle}`);
  }
});

test('n8n snippet: valid passes (memory + disk binary), tampered / rotated / stale behave', async () => {
  const secret = generateSecret();
  const header = signatureHeader(body, [secret], now());
  for (const mode of ['memory', 'disk'] as const) {
    const out = await runN8n({ secret, header, raw: body, mode });
    assert.equal(out[0].json.id, 'evt_1');
  }
  await assert.rejects(runN8n({ secret, header, raw: body.replace('María', 'Maria'), mode: 'memory' }), /no coincide/);
  await assert.rejects(runN8n({ secret, header: signatureHeader(body, [secret], now() - 600), raw: body, mode: 'memory' }), /vencida/);
  const prev = generateSecret();
  const rotated = signatureHeader(body, [generateSecret(), prev], now());
  const out = await runN8n({ secret: prev, header: rotated, raw: body, mode: 'memory' });
  assert.equal(out[0].json.delivery_id, 'dlv_1');
});

test('reference copy: envelope is valid JSON with the documented keys; headers + duplicates rule', () => {
  const env = JSON.parse(ENVELOPE_EXAMPLE) as Record<string, unknown>;
  assert.deepEqual(Object.keys(env), ['id', 'delivery_id', 'type', 'api_version', 'occurred_at', 'test', 'client', 'trigger', 'data']);
  assert.deepEqual(
    REQUEST_HEADERS.map((h) => h.name).sort(),
    ['Content-Type', 'MAI-Delivery-Id', 'MAI-Event-Id', 'MAI-Event-Type', 'MAI-Signature', 'User-Agent'],
  );
  assert.equal(REQUEST_HEADERS.find((h) => h.name === 'User-Agent')?.value, 'MAI-Webhooks/1.0');
  assert.equal(DUPLICATES_RULE, 'Si tu automatización hace algo que no se puede deshacer, como enviar un mensaje, ignora un MAI-Delivery-Id que ya procesaste.');
});

test('n8n snippet: reads the raw body only through getBinaryDataBuffer, and says to turn on «Raw Body» when it is off', async () => {
  // n8n's docs: always use getBinaryDataBuffer(), never binary.data.data directly (works in memory AND filesystem modes).
  assert.ok(!/binary\.data\.data|bin\.data|Buffer\.from\([^)]*'base64'\)/.test(N8N_VERIFY_SNIPPET), 'no direct base64 read of the binary');
  const secret = 'whsec_raw_body_check';
  const body = '{"id":"evt_1","type":"appointment.created"}';
  await assert.rejects(runN8n({ secret, header: signatureHeader(body, [secret], now()), raw: body, mode: 'noRawBody' }), /Raw Body/);
});

test('«Cómo conectarlo» says explicitly that n8n needs «Raw Body», and why', () => {
  const src = readFileSync(fileURLToPath(new URL('../../web/components/outbound/HowToConnect.tsx', import.meta.url)), 'utf8');
  assert.match(src, /n8nRawBody:\s*\n\s*"En el nodo Webhook, abre Options y activa «Raw Body»\. Es obligatorio/);
  assert.ok(src.includes('{c.n8nRawBody}'), 'rendered in the «Si usas n8n» part');
});
