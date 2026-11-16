import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { generateSecret, signatureHeader } from '../../src/outbound/signing.js';
import { OUTBOUND_API_VERSION } from '../../src/outbound/registry.js';
// @ts-expect-error — a plain .mjs build script (no types); imported to prove the JSON matches it.
import { buildReminderWorkflow, nodeCode, render, OUTPUT, PHONE_NUMBER_ID, GRAPH_VERSION } from '../../n8n/build-reminder-workflow.mjs';

/**
 * rem-2 §3 — the n8n reminder receiver Gallery imports (n8n/gallery-reminder.workflow.json). The
 * workflow is EXECUTED here on a tiny interpreter of its own JSON (Code / If / Switch / HTTP Request /
 * Respond to Webhook, following its connections), with signatures made by MAI's real signer and the
 * Graph API faked: signature checks, dedupe + 72 h pruning, every Meta result mapping, and that the
 * committed JSON is exactly what the generator builds from n8n/src/*.js (no drift).
 */
const require = createRequire(import.meta.url);
type Json = Record<string, any>;
interface Node { name: string; type: string; parameters: Json; onError?: string; credentials?: Json; }
interface Wf { nodes: Node[]; connections: Record<string, { main: { node: string }[][] }>; }

const wf = buildReminderWorkflow() as Wf;
const byName = new Map(wf.nodes.map((n) => [n.name, n]));
const expr = (v: string, $json: Json): unknown => {
  assert.ok(v.startsWith('={{') && v.endsWith('}}'), `expression ${v}`);
  return new Function('$json', `return (${v.slice(3, -2)});`)($json);
};

interface Graph { status?: number; body?: unknown; networkError?: string; }
interface Run { status: number; body: Json; graphCalls: Json[]; path: string[]; }

/** Runs the workflow for one webhook request. `staticData` persists across runs like n8n's. */
async function run(opts: { raw: string; header: string; secret: string; graph?: (msg: Json) => Graph; staticData: Json; rawBody?: boolean }): Promise<Run> {
  const outputs = new Map<string, Json>();
  const graphCalls: Json[] = [];
  const path: string[] = [];
  const secretLine = "const MAI_SECRET = 'PEGA_AQUI_LA_CLAVE_whsec_...';";
  let item: Json = { json: { headers: { 'mai-signature': opts.header }, body: JSON.parse(opts.raw) }, binary: opts.rawBody === false ? undefined : { data: { mimeType: 'application/json' } } };
  let current = 'Webhook';
  for (let guard = 0; guard < 20; guard += 1) {
    path.push(current);
    const node = byName.get(current)!;
    let out: Json;
    let branch = 0;
    if (node.type === 'n8n-nodes-base.webhook') out = item;
    else if (node.type === 'n8n-nodes-base.code') {
      let codeText: string = node.parameters.jsCode;
      if (current === 'Verify signature') {
        assert.ok(codeText.includes(secretLine), 'the secret constant is clearly marked');
        codeText = codeText.replace(secretLine, `const MAI_SECRET = ${JSON.stringify(opts.secret)};`);
      }
      const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
      const fn = new AsyncFunction('$input', '$', '$getWorkflowStaticData', 'require', 'Buffer', codeText);
      const self = { helpers: { getBinaryDataBuffer: async (i: number, prop: string) => (assert.deepEqual([i, prop], [0, 'data']), Buffer.from(opts.raw, 'utf8')) } };
      const res = await fn.call(self, { first: () => item }, (n: string) => ({ first: () => outputs.get(n) }), (k: string) => (assert.equal(k, 'global'), opts.staticData), require, Buffer);
      assert.ok(Array.isArray(res) && res.length === 1, `${current} returns one item`);
      out = res[0];
    } else if (node.type === 'n8n-nodes-base.if') {
      out = item;
      const c = node.parameters.conditions.conditions[0];
      branch = expr(c.leftValue, item.json) === true ? 0 : 1;
    } else if (node.type === 'n8n-nodes-base.switch') {
      out = item;
      const values = node.parameters.rules.values as Json[];
      branch = values.findIndex((v) => expr(v.conditions.conditions[0].leftValue, item.json) === v.conditions.conditions[0].rightValue);
      assert.ok(branch >= 0, `${current}: no rule matched ${JSON.stringify(item.json)}`);
    } else if (node.type === 'n8n-nodes-base.httpRequest') {
      const body = JSON.parse(expr(node.parameters.jsonBody, item.json) as string);
      graphCalls.push(body);
      const g = opts.graph ? opts.graph(body) : { status: 200, body: { messages: [{ id: 'wamid.default' }] } };
      // neverError + fullResponse → { statusCode, body }; a network error with onError=continue → { error }.
      out = { json: g.networkError ? { error: { message: g.networkError } } : { statusCode: g.status, body: g.body, headers: {} } };
    } else if (node.type === 'n8n-nodes-base.respondToWebhook') {
      const b = node.parameters.responseBody as string;
      const text = b.startsWith('=') ? (expr(b, item.json) as string) : b;
      return { status: node.parameters.options.responseCode, body: JSON.parse(text), graphCalls, path };
    } else throw new Error(`unexpected node type ${node.type}`);
    outputs.set(current, out);
    item = out;
    const next = wf.connections[current]?.main?.[branch]?.[0]?.node;
    assert.ok(next, `${current} branch ${branch} goes somewhere`);
    current = next;
  }
  throw new Error('no response');
}

const MESSAGE = {
  messaging_product: 'whatsapp', recipient_type: 'individual', to: '573001234567', type: 'template',
  template: { name: 'recordatorio_cita', language: { code: 'es_CO' }, components: [{ type: 'body', parameters: [{ type: 'text', text: 'María José ✓' }] }] },
};
let n = 0;
function envelope(o: { deliveryId?: string; test?: boolean; whatsapp?: boolean } = {}) {
  return JSON.stringify({
    id: 'evt_1', delivery_id: o.deliveryId ?? `dlv_${++n}`, type: 'appointment.reminder', api_version: OUTBOUND_API_VERSION,
    occurred_at: new Date().toISOString(), test: o.test ?? false, client: { id: 'c', name: 'Gallery' }, trigger: { id: 't', name: 'Recordatorio' },
    data: o.whatsapp === false ? { appointment: { id: 'a' } } : { appointment: { id: 'a' }, whatsapp: { to: '573001234567', recipient_field: 'to', message: MESSAGE } },
  });
}
const now = () => Math.floor(Date.now() / 1000);
async function send(raw: string, o: { secret?: string; staticData?: Json; graph?: (m: Json) => Graph; t?: number; header?: string; rawBody?: boolean } = {}) {
  const secret = o.secret ?? generateSecret();
  return run({ raw, secret, header: o.header ?? signatureHeader(raw, [secret], o.t ?? now()), staticData: o.staticData ?? {}, graph: o.graph, rawBody: o.rawBody });
}

test('the committed JSON is exactly the generator output from n8n/src/*.js (no drift)', () => {
  assert.equal(readFileSync(OUTPUT, 'utf8'), render(), 'run `node n8n/build-reminder-workflow.mjs`');
  assert.equal(byName.get('Verify signature')!.parameters.jsCode, nodeCode('Verify signature'));
});

test('import shape: webhook POST mai-reminder with Raw Body, responding through Respond to Webhook; Graph = the bot\'s', () => {
  const hook = byName.get('Webhook')!;
  assert.deepEqual([hook.parameters.httpMethod, hook.parameters.path, hook.parameters.responseMode, hook.parameters.options.rawBody], ['POST', 'mai-reminder', 'responseNode', true]);
  const http = byName.get('Send WhatsApp')!;
  assert.equal(http.parameters.url, `https://graph.facebook.com/${GRAPH_VERSION}/${PHONE_NUMBER_ID}/messages`);
  assert.deepEqual([GRAPH_VERSION, PHONE_NUMBER_ID], ['v23.0', '1329841990217604']);
  assert.equal(http.parameters.nodeCredentialType, 'whatsAppApi');
  assert.deepEqual(http.parameters.options.response.response, { fullResponse: true, neverError: true }, 'never throws; status + body reach «Map result»');
  assert.equal(http.onError, 'continueRegularOutput', 'a network error becomes an item too');
  assert.ok(http.parameters.options.timeout < 10_000, 'answers MAI inside its 10 s');
  const versions = Object.fromEntries(wf.nodes.map((x: Json) => [x.type, x.typeVersion]));
  assert.deepEqual(versions, {
    'n8n-nodes-base.webhook': 2, 'n8n-nodes-base.code': 2, 'n8n-nodes-base.if': 2.2, 'n8n-nodes-base.respondToWebhook': 1.1,
    'n8n-nodes-base.switch': 3.2, 'n8n-nodes-base.httpRequest': 4.2,
  });
  assert.equal(new Set(wf.nodes.map((x: Json) => x.id)).size, wf.nodes.length, 'unique node ids');
});

test('valid signature → sends EXACTLY data.whatsapp.message → 200 {external_id: wamid}', async () => {
  const r = await send(envelope(), { graph: () => ({ status: 200, body: { messaging_product: 'whatsapp', messages: [{ id: 'wamid.ABC' }] } }) });
  assert.deepEqual([r.status, r.body], [200, { external_id: 'wamid.ABC' }]);
  assert.deepEqual(r.graphCalls, [MESSAGE], 'byte-for-byte the Cloud API body MAI built');
});

test('invalid signatures → 401 invalid_signature and nothing is sent', async () => {
  const raw = envelope();
  const secret = generateSecret();
  const cases: [string, Parameters<typeof send>[1]][] = [
    ['wrong secret', { header: signatureHeader(raw, [generateSecret()], now()), secret }],
    ['older than 300 s', { secret, t: now() - 301 }],
    ['newer than 300 s', { secret, t: now() + 301 }],
    ['no header', { secret, header: '' }],
    ['t without v1', { secret, header: `t=${now()}` }],
    ['Raw Body off', { secret, rawBody: false }],
    ['secret not pasted', { secret: 'PEGA_AQUI_LA_CLAVE_whsec_...' }],
  ];
  for (const [label, o] of cases) {
    const r = await send(raw, o);
    assert.deepEqual([r.status, r.body], [401, { error: 'invalid_signature' }], label);
    assert.equal(r.graphCalls.length, 0, label);
  }
  const tampered = await run({ raw: raw.replace('María', 'Maria'), secret, header: signatureHeader(raw, [secret], now()), staticData: {} });
  assert.equal(tampered.status, 401, 'a tampered body');
});

test('at the 300 s edge it still verifies; during a rotation (two v1) either secret works', async () => {
  const raw = envelope();
  const secret = generateSecret();
  assert.equal((await send(raw, { secret, t: now() - 299 })).status, 200);
  const next = generateSecret();
  const prev = generateSecret();
  const header = signatureHeader(raw, [next, prev], now());
  assert.equal((await run({ raw, secret: prev, header, staticData: {} })).status, 200);
  assert.equal((await run({ raw: envelope(), secret: next, header: signatureHeader(envelope({ deliveryId: 'dlv_rot' }), [next, prev], now()), staticData: {} })).status, 401, 'signature is bound to the body');
});

test('dedupe: a delivery already sent → 200 duplicate WITH its wamid, no second WhatsApp', async () => {
  const staticData: Json = {};
  const raw = envelope({ deliveryId: 'dlv_same' });
  const first = await send(raw, { staticData, graph: () => ({ status: 200, body: { messages: [{ id: 'wamid.ONE' }] } }) });
  assert.equal(first.status, 200);
  const again = await send(raw, { staticData, graph: () => assert.fail('must not send twice') });
  assert.deepEqual([again.status, again.body], [200, { status: 'duplicate', external_id: 'wamid.ONE' }]);
  assert.equal(again.graphCalls.length, 0);
});

test('a FAILED send is not recorded: MAI\'s retry of the same delivery sends again', async () => {
  const staticData: Json = {};
  const raw = envelope({ deliveryId: 'dlv_retry' });
  const fail = await send(raw, { staticData, graph: () => ({ status: 500, body: { error: { code: 1, message: 'Temporary' } } }) });
  assert.equal(fail.status, 503);
  assert.deepEqual(staticData.maiSent ?? {}, {}, 'nothing recorded by «Dedupe» or after a failure');
  const ok = await send(raw, { staticData, graph: () => ({ status: 200, body: { messages: [{ id: 'wamid.RETRY' }] } }) });
  assert.deepEqual([ok.status, ok.body, ok.graphCalls.length], [200, { external_id: 'wamid.RETRY' }, 1]);
});

test('pruning keeps the last 72 h only (old numeric entries understood)', async () => {
  const h = 3600_000;
  const staticData: Json = { maiSent: { dlv_old: { at: Date.now() - 73 * h, external_id: 'wamid.old' }, dlv_legacy: Date.now() - 80 * h, dlv_recent: { at: Date.now() - 71 * h, external_id: 'wamid.recent' } } };
  await send(envelope({ deliveryId: 'dlv_new' }), { staticData, graph: () => ({ status: 200, body: { messages: [{ id: 'wamid.new' }] } }) });
  assert.deepEqual(Object.keys(staticData.maiSent).sort(), ['dlv_new', 'dlv_recent']);
  // An entry older than 72 h no longer blocks: that delivery would be sent again.
  const old = await send(envelope({ deliveryId: 'dlv_old' }), { staticData });
  assert.equal(old.graphCalls.length, 1);
});

test('Meta results → 200 / 503 (MAI retries) / 422 (MAI shows it, no retry), with Meta\'s code and message', async () => {
  const graphError = (status: number, code: number, message = `err ${code}`) => () => ({ status, body: { error: { message, type: 'OAuthException', code } } });
  const expectations: [string, () => Graph, number, unknown][] = [
    ['HTTP 500', () => ({ status: 500, body: { error: { code: 2, message: 'Service temporarily unavailable' } } }), 503, 2],
    ['HTTP 503 html', () => ({ status: 503, body: '<html>Bad gateway</html>' }), 503, 503],
    ['130429 rate limit', graphError(400, 130429), 503, 130429],
    ['131000 something went wrong', graphError(500, 131000), 503, 131000],
    ['131016 service unavailable', graphError(400, 131016), 503, 131016],
    ['131048 spam rate limit', graphError(400, 131048), 503, 131048],
    ['network error / timeout', () => ({ networkError: 'timeout of 8000ms exceeded' }), 503, null],
    ['131026 undeliverable', graphError(400, 131026, 'Message undeliverable'), 422, 131026],
    ['132000 param mismatch', graphError(400, 132000, 'Number of parameters does not match'), 422, 132000],
    ['132001 template missing', graphError(404, 132001, 'Template name does not exist in the translation'), 422, 132001],
    ['190 bad token', graphError(401, 190, 'Invalid OAuth access token'), 422, 190],
    ['2xx without a message id', () => ({ status: 200, body: { messaging_product: 'whatsapp' } }), 422, 'no_message_id'],
  ];
  for (const [label, graph, status, code] of expectations) {
    const staticData: Json = {};
    const r = await send(envelope(), { staticData, graph });
    assert.equal(r.status, status, label);
    assert.equal(r.body.error.code, code, label);
    assert.ok(typeof r.body.error.message === 'string' && r.body.error.message.length > 0, `${label}: a message MAI can show`);
    assert.deepEqual(staticData.maiSent ?? {}, {}, `${label}: a failure is never recorded`);
  }
  const msg = await send(envelope(), { graph: graphError(400, 131026, 'Message undeliverable') });
  assert.equal(msg.body.error.message, 'Message undeliverable');
});

test('a test send ("test": true) takes the same path (its `to` is the operator\'s phone, set by MAI)', async () => {
  const r = await send(envelope({ test: true }), { graph: () => ({ status: 200, body: { messages: [{ id: 'wamid.TEST' }] } }) });
  assert.deepEqual([r.status, r.body], [200, { external_id: 'wamid.TEST' }]);
  assert.deepEqual(r.path.slice(0, 3), ['Webhook', 'Verify signature', '¿Firma válida?']);
});

test('an aviso without data.whatsapp.message → 422 no_whatsapp_message (nothing to send)', async () => {
  const r = await send(envelope({ whatsapp: false }));
  assert.deepEqual([r.status, r.body.error.code, r.graphCalls.length], [422, 'no_whatsapp_message', 0]);
});
