import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { alertEmailEgressDecision, opsAlertRecipients, RESEND_EMAILS_URL } from '../../src/egress.js';
import { alertEmailConfigured, clearRecordedAlertEmails, recordedAlertEmails, sendAlertEmail } from '../../src/alerts/mailer.js';
import { buildAlertEmail } from '../../src/alerts/notify.js';
import { ALERT_KINDS, WIRED_NOW } from '../../src/alerts/catalog.js';

/**
 * saas-2.7 — the on-call email: who it may reach, what it may contain, and that tests never send.
 */

const ONCALL = 'guardia@mai.test, Otra@MAI.test';
const STAGING = { MAI_ENV: 'staging', OPS_ALERT_EMAILS: ONCALL, RESEND_API_KEY: 're_fake', INVITE_FROM_EMAIL: 'alertas@mai.test' };
const PROD = { OPS_ALERT_EMAILS: ONCALL, RESEND_API_KEY: 're_fake', INVITE_FROM_EMAIL: 'alertas@mai.test' };

test('recipients come from OPS_ALERT_EMAILS: trimmed, lower-cased, de-duplicated, malformed dropped', () => {
  assert.deepEqual(opsAlertRecipients({ OPS_ALERT_EMAILS: ' A@x.co, a@x.co;b@y.com  nope, c@z ' }), ['a@x.co', 'b@y.com']);
  assert.deepEqual(opsAlertRecipients({}), []);
});

test('egress: staging may email ONLY the on-call list, and only through Resend; production is pinned to Resend', () => {
  assert.equal(alertEmailEgressDecision(RESEND_EMAILS_URL, ['guardia@mai.test'], STAGING).allowed, true);
  assert.equal(alertEmailEgressDecision(RESEND_EMAILS_URL, ['guardia@mai.test', 'cliente@gmail.com'], STAGING).allowed, false, 'one outsider refuses the whole send');
  assert.equal(alertEmailEgressDecision(RESEND_EMAILS_URL, [], STAGING).allowed, false);
  assert.equal(alertEmailEgressDecision('https://api.resend.com/other', ['guardia@mai.test'], STAGING).allowed, false);
  assert.equal(alertEmailEgressDecision('https://evil.example/emails', ['guardia@mai.test'], PROD).allowed, false);
  assert.equal(alertEmailEgressDecision(RESEND_EMAILS_URL, ['anyone@x.co'], PROD).allowed, true);
});

test('a test run never reaches the network: recorded in the outbox, the fetcher is never called', async () => {
  clearRecordedAlertEmails();
  let called = 0;
  const fetcher = (async () => { called += 1; return new Response('{}'); }) as typeof fetch;
  const r = await sendAlertEmail({ subject: 's', html: 'h', text: 't' }, { env: { ...STAGING, NODE_ENV: 'test' }, fetcher });
  assert.deepEqual(r, { ok: true, id: 'test-outbox', recipients: 2 });
  assert.equal(called, 0);
  assert.deepEqual(recordedAlertEmails()[0].to, ['guardia@mai.test', 'otra@mai.test']);
});

test('staging send: one POST to Resend with exactly the on-call list; no key or no list → not configured', async () => {
  const calls: Array<{ url: string; body: Record<string, unknown>; auth: string | undefined }> = [];
  const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), body: JSON.parse(String(init?.body)), auth: (init?.headers as Record<string, string>).Authorization });
    return new Response(JSON.stringify({ id: 'email_1' }), { status: 200 });
  }) as typeof fetch;
  const r = await sendAlertEmail({ subject: 's', html: 'h', text: 't' }, { env: STAGING, fetcher });
  assert.deepEqual(r, { ok: true, id: 'email_1', recipients: 2 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, RESEND_EMAILS_URL);
  assert.deepEqual(calls[0].body.to, ['guardia@mai.test', 'otra@mai.test']);
  assert.equal(calls[0].auth, 'Bearer re_fake');
  assert.equal((await sendAlertEmail({ subject: 's', html: 'h', text: 't' }, { env: { ...STAGING, RESEND_API_KEY: '' }, fetcher })).ok, false);
  assert.equal((await sendAlertEmail({ subject: 's', html: 'h', text: 't' }, { env: { ...STAGING, OPS_ALERT_EMAILS: '' }, fetcher })).ok, false);
  assert.equal(calls.length, 1, 'nothing else was sent');
  assert.equal(alertEmailConfigured({ ...STAGING, OPS_ALERT_EMAILS: '' }), false);
});

test('the email holds the client, the alert type, the time and a link — nothing else', () => {
  const e = buildAlertEmail({ id: '11111111-2222-3333-4444-555555555555', kind: 'entry_changed', severity: 'critical', client_name: 'Gallery Barbershop', first_at: new Date('2024-12-08T15:04:00Z'), count: 3, environment: 'staging' }, 'https://mai.test');
  assert.equal(e.subject, '[MAI staging] Grave · Cambió la entrada de WhatsApp · Gallery Barbershop');
  assert.match(e.text, /Cliente: Gallery Barbershop/);
  assert.match(e.text, /8 de diciembre de 2024, 10:04/);
  assert.match(e.text, /https:\/\/mai\.test\/alertas#alerta-11111111-2222-3333-4444-555555555555/);
  assert.match(e.text, /Se ha repetido 3 veces/);
  assert.ok(!/override|fingerprint|phone|waba|http[^s]/i.test(e.text.replace(/https:\/\/mai\.test\S+/, '')), 'no technical detail values');
  const inst = buildAlertEmail({ id: 'x', kind: 'unknown_account', severity: 'warning', client_name: null, first_at: new Date(), count: 1, environment: 'production' }, null);
  assert.match(inst.subject, /^\[MAI\] Atención · Mensajes para un número que MAI no conoce · Toda la instalación$/);
  assert.ok(!/alertas#/.test(inst.text), 'no link without a public URL');
});

test('catalog: the five alerts wired now; every other kind names the piece that wires it', () => {
  assert.deepEqual([...WIRED_NOW].sort(), ['connection_attention', 'entry_changed', 'health_failing', 'token_expiring', 'unknown_account']);
  for (const [k, v] of Object.entries(ALERT_KINDS)) {
    assert.ok(v.cooldownMinutes >= 60, `${k} cooldown`);
    assert.ok(/^[a-z_]+$/.test(k));
    assert.ok(v.wiredBy.length > 0);
  }
});
