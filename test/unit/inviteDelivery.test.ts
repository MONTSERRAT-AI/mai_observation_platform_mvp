import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { classifyResendFailure, deliveryLabel, deliveryLine, deliveryOutcome } from '../../web/lib/emailDelivery.ts';
import { inviteState, supersededIds } from '../../web/lib/inviteViews.ts';

/**
 * INV-1 — the email is best-effort and its outcome reads in plain words; the invite link is
 * never logged. Pure pieces tested directly; the mailer guard pinned at the source.
 */

test('Resend failures are classified into reasons an operator understands', () => {
  assert.equal(classifyResendFailure(429, '{"name":"daily_quota_exceeded","message":"You have reached your daily email sending quota."}'), 'quota');
  assert.equal(classifyResendFailure(429, '{"name":"rate_limit_exceeded"}'), 'rate_limited');
  assert.equal(classifyResendFailure(503, ''), 'unavailable');
  assert.equal(classifyResendFailure(403, '{"name":"validation_error","message":"domain is not verified"}'), 'rejected');
});

test('the delivery outcome and the one line shown after create / renew / resend', () => {
  assert.deepEqual(deliveryOutcome({ ok: true }), { status: 'sent', reason: null });
  assert.equal(deliveryLine(deliveryOutcome({ ok: true }), 'x@y.com'), 'Enviamos el correo a x@y.com.');
  const quota = deliveryOutcome({ ok: false, error: 'Email send failed (HTTP 429): daily quota', code: 'quota' });
  assert.deepEqual(quota, { status: 'failed', reason: 'se alcanzó el límite diario de correos' });
  assert.equal(
    deliveryLine(quota, 'x@y.com'),
    'No pudimos enviar el correo (se alcanzó el límite diario de correos). Copia el enlace y envíalo por WhatsApp.',
  );
  // No key in dev → its own status (not a "failure" of the provider).
  assert.deepEqual(deliveryOutcome({ ok: false, error: 'Email sending is not configured.' }), {
    status: 'not_configured',
    reason: 'el envío de correos no está configurado',
  });
  // A double without `code` is classified from its text.
  assert.equal(deliveryOutcome({ ok: false, error: 'Email send failed (network error).' }).reason, 'el servicio de correo no responde');
  assert.equal(deliveryLabel('failed', 'se alcanzó el límite diario de correos'), 'No se envió (se alcanzó el límite diario de correos)');
  assert.equal(deliveryLabel(null, null), 'Sin registro de correo');
});

test('the list status tells the truth: a pending invite past expiry is «expired»; newer invites supersede older ones', () => {
  const now = Date.parse('2026-11-10T12:00:00Z');
  assert.equal(inviteState({ status: 'pending', expires_at: new Date(now - 1) }, now), 'expired');
  assert.equal(inviteState({ status: 'pending', expires_at: new Date(now + 1) }, now), 'pending');
  assert.equal(inviteState({ status: 'revoked', expires_at: new Date(now + 1) }, now), 'revoked');
  const mk = (id: string, email: string, t: number) => ({ id, email, created_at: new Date(t) }) as unknown as Parameters<typeof supersededIds>[0][number];
  assert.deepEqual([...supersededIds([mk('a', 'x@y', 1), mk('b', 'x@y', 2), mk('c', 'z@y', 1)])], ['a']);
});

test('the invite link is never logged: invitations ask the mailer not to, and the mailer never prints links in production', () => {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const actions = readFileSync(`${root}web/lib/inviteActions.ts`, 'utf8');
  assert.match(actions, /logLink: false/);
  assert.doesNotMatch(actions, /console\.(log|info|warn|error)/, 'no logging in the invitation actions');
  const mailer = readFileSync(`${root}web/lib/email.ts`, 'utf8');
  assert.match(mailer, /params\.logLink !== false && process\.env\.NODE_ENV !== "production" \? firstLink\(params\.html\) : null/);
  // The token is stored hashed + encrypted, never as a plain column.
  const repo = readFileSync(`${root}src/db/repositories/invitations.ts`, 'utf8');
  assert.match(repo, /tokenCiphertext: encrypt\(raw\)/);
  assert.doesNotMatch(repo, /token_plain|raw_token\s*[,)]/);
});
