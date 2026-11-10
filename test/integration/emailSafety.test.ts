import { strict as assert } from 'node:assert';
import { after, beforeEach, test } from 'node:test';
import { closeDb } from './fixtures.js';

/**
 * EMAIL SAFETY (production incident): the suite once drove the real auth handler, which sent LIVE
 * verification emails through Resend to throwaway …@example.test addresses (links to 127.0.0.1:3000),
 * exhausting the daily quota and bouncing. web/lib/email.ts#sendEmail must therefore never reach the
 * network in a test run — and every email path (auth verification/reset/resend, invitations) funnels
 * through that one function, so guarding it guards them all.
 *
 * This file runs with TEST_DATABASE_URL set (test/integration/env.ts) and NODE_ENV=test (the npm
 * script), either of which marks the process a test run. It ALSO replaces global fetch with a spy that
 * THROWS the moment anything tries to POST to the Resend endpoint — so if a regression ever lets a test
 * reach the real client, this test fails loudly instead of sending real mail.
 */

const { sendEmail, recordedEmails, clearRecordedEmails, isTestRun } = await import('../../web/lib/email.js');

const RESEND = 'api.resend.com';
after(async () => { await closeDb(); });
beforeEach(() => { clearRecordedEmails(); });

test('the process is recognized as a test run, so the mailer stubs', () => {
  assert.equal(isTestRun(), true, 'TEST_DATABASE_URL and/or NODE_ENV=test must mark this a test run');
});

test('sendEmail never reaches the real Resend API in a test run; it records to the outbox', async () => {
  const realFetch = globalThis.fetch;
  let resendAttempts = 0;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url;
    if (url.includes(RESEND)) {
      resendAttempts += 1;
      throw new Error(`a test path attempted a REAL Resend send to ${url}`);
    }
    return realFetch(input, init);
  }) as typeof fetch;

  try {
    const result = await sendEmail({
      to: 'race-abc@example.test',
      subject: 'Verify your email address',
      html: '<a href="http://127.0.0.1:3000/verify?token=secret&x=1">Verify email</a>',
    });

    assert.equal(resendAttempts, 0, 'the real Resend endpoint must NOT be contacted in a test run');
    assert.deepEqual(result, { ok: true, id: 'test-outbox' }, 'a stub success keeps the calling flow moving');

    const box = recordedEmails();
    assert.equal(box.length, 1, 'the would-be email is recorded so tests can assert on it');
    assert.equal(box[0].to, 'race-abc@example.test');
    assert.equal(box[0].subject, 'Verify your email address');
    assert.equal(box[0].reason, 'test');
    assert.match(box[0].html, /127\.0\.0\.1:3000\/verify/);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('many sends accumulate in the outbox (and clear between tests)', async () => {
  assert.equal(recordedEmails().length, 0, 'beforeEach cleared the outbox');
  await sendEmail({ to: 'a@example.test', subject: 'S1', html: '<p>1</p>' });
  await sendEmail({ to: 'b@example.test', subject: 'S2', html: '<p>2</p>' });
  assert.deepEqual(recordedEmails().map((e) => e.to), ['a@example.test', 'b@example.test']);
});
