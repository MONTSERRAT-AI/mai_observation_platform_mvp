import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { scrubEvent, scrubText, REDACTED } from '../../src/observability/sentryScrub.js';
import { sentryEgressDecision } from '../../src/egress.js';
import { flushSentry, initSentry, reportError, resetSentryForTests } from '../../src/observability/sentry.js';
import { logger } from '../../src/logger.js';

/**
 * saas-2.7 — Sentry must never carry customer data (design saas-1 §12.2). Proven twice:
 *  1. the scrubber on its own (pure), over every part of an event;
 *  2. END TO END through the real SDK: Sentry is initialised with a fake DSN and a capturing fetcher
 *     standing in for the network, errors are reported the two ways production reports them
 *     (`logger.error({ err })` and `reportError`), and the bytes that WOULD leave are searched for
 *     the message text, the phone, the name, the token and the request body. None may be there;
 *     the error type and a stack frame must be (it still has to be useful).
 */

const MESSAGE_TEXT = 'Hola, quiero agendar un corte para mañana a las 3';
const PHONE = '+57 300 123 4567';
const PHONE_DIGITS = '573001234567';
const NAME = 'Mariana Gómez';
const EMAIL = 'mariana.gomez@example.com';
const TOKEN = 'EAAGm0PX4ZCpsBAKZCZBfakeTokenValue0123456789abcdef';
const BODY = '{"text":"me duele la cabeza, cancelo"}';

const forbidden = [MESSAGE_TEXT, 'agendar un corte', PHONE, PHONE_DIGITS, '300 123 4567', NAME, 'Mariana', EMAIL, TOKEN, 'cancelo', 'me duele'];

function assertClean(serialized: string, label: string): void {
  for (const f of forbidden) assert.ok(!serialized.includes(f), `${label} leaked «${f}»`);
}

test('scrubText: quoted text, Postgres values, phones, digit runs, e-mails, tokens and query strings are redacted', () => {
  const out = scrubText(
    `insert failed for "${MESSAGE_TEXT}" from '${NAME}' — Key (phone_e164)=(${PHONE_DIGITS}) already exists; ` +
      `call ${PHONE}, mail ${EMAIL}, Bearer ${TOKEN}, url https://graph.facebook.com/v25.0/123?access_token=${TOKEN}&q=hola`,
  );
  assertClean(out, 'scrubText');
  assert.match(out, /insert failed for/);
  assert.ok(out.includes(REDACTED));
  assert.match(out, /https:\/\/graph\.facebook\.com\/v25\.0\/123\?\[redactado\]/);
  // Unquoted names: in parentheses, or as a run of Capitalised words.
  assertClean(scrubText(`contacto ${NAME} no encontrado (${NAME})`), 'unquoted name');
});

test('scrubEvent: request, user, breadcrumbs, extra, unknown tags/contexts and frame variables are dropped', () => {
  const event = {
    event_id: 'abc',
    level: 'error',
    environment: 'staging',
    message: `failed "${MESSAGE_TEXT}"`,
    exception: { values: [{ type: 'Error', value: `send to ${PHONE} failed: "${MESSAGE_TEXT}"`, stacktrace: { frames: [{ filename: '/app/src/x.ts', function: 'send', lineno: 10, vars: { text: MESSAGE_TEXT, phone: PHONE } }] } }] },
    request: { url: `https://app/api/x?phone=${PHONE_DIGITS}`, data: BODY, headers: { cookie: 'session=1', authorization: `Bearer ${TOKEN}` }, query_string: `phone=${PHONE_DIGITS}` },
    user: { id: 'u1', email: EMAIL, username: NAME, ip_address: '10.0.0.1' },
    breadcrumbs: [{ message: MESSAGE_TEXT, data: { phone: PHONE } }],
    extra: { body: BODY, name: NAME },
    contexts: { runtime: { name: 'node', version: 'v24' }, customer: { name: NAME, phone: PHONE } },
    tags: { service: 'worker', route: '/clients/[clientId]/inbox', phone: PHONE, customer: NAME },
    server_name: 'host-1',
  };
  const out = scrubEvent(event) as Record<string, any>;
  assertClean(JSON.stringify(out), 'scrubEvent');
  for (const k of ['request', 'user', 'breadcrumbs', 'extra', 'server_name']) assert.ok(!(k in out), `${k} dropped`);
  assert.deepEqual(out.tags, { service: 'worker', route: '/clients/[clientId]/inbox' });
  assert.deepEqual(Object.keys(out.contexts), ['runtime']);
  assert.equal(out.exception.values[0].type, 'Error');
  assert.deepEqual(out.exception.values[0].stacktrace.frames[0], { filename: '/app/src/x.ts', function: 'send', module: undefined, lineno: 10, colno: undefined, in_app: undefined });
});

test('egress: Sentry events may only go to the DSN\'s own host and envelope path', () => {
  const dsn = 'https://publickey@o42.ingest.us.sentry.io/4507';
  assert.equal(sentryEgressDecision('https://o42.ingest.us.sentry.io/api/4507/envelope/?sentry_key=publickey', dsn).allowed, true);
  assert.equal(sentryEgressDecision('https://evil.example/api/4507/envelope/', dsn).allowed, false);
  assert.equal(sentryEgressDecision('https://o42.ingest.us.sentry.io/api/9999/envelope/', dsn).allowed, false);
  assert.equal(sentryEgressDecision('http://o42.ingest.us.sentry.io/api/4507/envelope/', dsn).allowed, false);
  assert.equal(sentryEgressDecision('https://o42.ingest.us.sentry.io/api/4507/envelope/', undefined).allowed, false);
});

test('off without SENTRY_DSN: nothing is initialised', () => {
  assert.equal(initSentry({ service: 'worker', env: {} }), false);
});

test('END TO END: a message text and a phone never leave — through logger.error and reportError', async () => {
  const sent: Array<{ url: string; body: string }> = [];
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const b = init?.body;
    sent.push({ url: String(input), body: typeof b === 'string' ? b : Buffer.from(b as Uint8Array).toString('utf8') });
    return new Response('{}', { status: 200 });
  }) as typeof fetch;
  resetSentryForTests();
  assert.equal(initSentry({ service: 'worker', env: { SENTRY_DSN: 'https://publickey@o42.ingest.us.sentry.io/4507', MAI_ENV: 'staging' }, fetcher }), true);

  // 1. The way the worker loops report: logger.error({ err, ...context }, 'msg').
  const err1 = new Error(`could not register "${MESSAGE_TEXT}" from ${PHONE} (${NAME})`);
  logger.error({ err: err1, phone: PHONE, text: MESSAGE_TEXT, body: BODY }, 'message registration failed');
  // 2. A Postgres-style error with the value echoed, through reportError (the web's onRequestError path).
  const err2 = Object.assign(new Error(`duplicate key value violates unique constraint — Key (phone_e164)=(${PHONE_DIGITS}) already exists`), { detail: `Key (phone_e164)=(${PHONE_DIGITS})`, email: EMAIL, token: TOKEN });
  reportError(err2, { where: 'request', route: '/api/handoff/v1/messages', method: 'POST' });
  // 3. A non-Error value carrying the body.
  reportError({ body: BODY, text: MESSAGE_TEXT, authorization: `Bearer ${TOKEN}` }, { where: 'request' });
  await flushSentry(3000);

  assert.ok(sent.length >= 3, `three events reached the (fake) network, got ${sent.length}`);
  for (const s of sent) {
    assert.match(s.url, /^https:\/\/o42\.ingest\.us\.sentry\.io\/api\/4507\/envelope\/\?/, 'only the DSN host');
    assertClean(s.body, 'envelope');
  }
  const all = sent.map((s) => s.body).join('\n');
  assert.match(all, /"type":"Error"/, 'the error type is kept');
  assert.match(all, /sentryScrub\.test\.ts/, 'stack frames are kept');
  assert.match(all, /message registration failed/, 'the code location (log message) is kept as a tag');
  assert.match(all, /"environment":"staging"/);
  resetSentryForTests();
});
