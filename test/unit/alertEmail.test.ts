import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { alertEmailEgressDecision, RESEND_EMAILS_URL } from '../../src/egress.js';
import { alertEmailConfigured, clearRecordedAlertEmails, recordedAlertEmails, sendAlertEmail } from '../../src/alerts/mailer.js';
import { normalizeRecipientEmail } from '../../src/alerts/recipients.js';
import { buildAlertEmail } from '../../src/alerts/notify.js';
import { ALERT_KINDS, WIRED_NOW } from '../../src/alerts/catalog.js';

/**
 * saas-2.7 — the alert email: who it may reach, what it may contain, and that tests never send.
 * Recipients come from ops_alert_recipients (integration tests); here, the door and the mailer.
 */

const TEAM = { audience: 'mai_team' as const, to: ['guardia@mai.test', 'Otra@MAI.test'] };
const STAGING = { MAI_ENV: 'staging', RESEND_API_KEY: 're_fake', INVITE_FROM_EMAIL: 'alertas@mai.test' };
const PROD = { RESEND_API_KEY: 're_fake', INVITE_FROM_EMAIL: 'alertas@mai.test' };

test('a recipient address is trimmed and lower-cased; anything that is not a plain address is refused', () => {
  assert.equal(normalizeRecipientEmail('  Guardia@MAI.test '), 'guardia@mai.test');
  for (const bad of ['nope', 'c@z', 'a b@x.co', '<a@x.co>', '', null, 42, `${'a'.repeat(250)}@x.co`]) assert.equal(normalizeRecipientEmail(bad), null, String(bad));
});

test('egress: staging may email ONLY the MAI team audience, and only through Resend; production is pinned to Resend', () => {
  assert.equal(alertEmailEgressDecision(RESEND_EMAILS_URL, 'mai_team', ['guardia@mai.test'], STAGING).allowed, true);
  assert.equal(alertEmailEgressDecision(RESEND_EMAILS_URL, 'client', ['dueno@gmail.com'], STAGING).allowed, false, 'a client\'s own recipient is never emailed from staging');
  assert.equal(alertEmailEgressDecision(RESEND_EMAILS_URL, 'mai_team', [], STAGING).allowed, false);
  assert.equal(alertEmailEgressDecision('https://api.resend.com/other', 'mai_team', ['guardia@mai.test'], STAGING).allowed, false);
  assert.equal(alertEmailEgressDecision('https://evil.example/emails', 'mai_team', ['guardia@mai.test'], PROD).allowed, false);
  assert.equal(alertEmailEgressDecision(RESEND_EMAILS_URL, 'client', ['dueno@x.co'], PROD).allowed, true);
});

test('a test run never reaches the network: recorded in the outbox, the fetcher is never called', async () => {
  clearRecordedAlertEmails();
  let called = 0;
  const fetcher = (async () => { called += 1; return new Response('{}'); }) as typeof fetch;
  const r = await sendAlertEmail({ subject: 's', html: 'h', text: 't' }, TEAM, { env: { ...STAGING, NODE_ENV: 'test' }, fetcher });
  assert.deepEqual(r, { ok: true, id: 'test-outbox', recipients: 2 });
  assert.equal(called, 0);
  assert.deepEqual(recordedAlertEmails()[0].to, ['guardia@mai.test', 'otra@mai.test']);
  assert.equal(recordedAlertEmails()[0].audience, 'mai_team');
});

test('staging send: one POST to Resend with exactly the given list; no key, no list or a client audience → nothing sent', async () => {
  const calls: Array<{ url: string; body: Record<string, unknown>; auth: string | undefined }> = [];
  const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), body: JSON.parse(String(init?.body)), auth: (init?.headers as Record<string, string>).Authorization });
    return new Response(JSON.stringify({ id: 'email_1' }), { status: 200 });
  }) as typeof fetch;
  const r = await sendAlertEmail({ subject: 's', html: 'h', text: 't' }, TEAM, { env: STAGING, fetcher });
  assert.deepEqual(r, { ok: true, id: 'email_1', recipients: 2 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, RESEND_EMAILS_URL);
  assert.deepEqual(calls[0].body.to, ['guardia@mai.test', 'otra@mai.test']);
  assert.equal(calls[0].auth, 'Bearer re_fake');
  assert.equal((await sendAlertEmail({ subject: 's', html: 'h', text: 't' }, TEAM, { env: { ...STAGING, RESEND_API_KEY: '' }, fetcher })).ok, false);
  assert.equal((await sendAlertEmail({ subject: 's', html: 'h', text: 't' }, { audience: 'mai_team', to: [] }, { env: STAGING, fetcher })).ok, false);
  const blocked = await sendAlertEmail({ subject: 's', html: 'h', text: 't' }, { audience: 'client', to: ['dueno@gmail.com'] }, { env: STAGING, fetcher });
  assert.equal(blocked.ok, false);
  assert.equal(!blocked.ok && blocked.code, 'staging_blocked');
  assert.equal(calls.length, 1, 'nothing else was sent');
  assert.equal(alertEmailConfigured({ ...STAGING, RESEND_API_KEY: '' }), false);
  assert.equal(alertEmailConfigured(STAGING), true);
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
