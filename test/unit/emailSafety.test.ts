import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * Static guard for the email-safety incident (the suite once sent live verification emails via Resend).
 * Runs in the no-DB `unit` CI job, so a regression is caught before any database is even involved.
 *
 * The rule: Resend is reached through web/lib/email.ts#sendEmail and NOWHERE else, and both that mailer
 * and the one worker CLI that still has its own Resend call refuse to send in a test run BEFORE the
 * network call. A new direct Resend call, or a removed guard, fails here.
 */

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const SKIP = new Set(['node_modules', '.next', 'dist', '.git', 'coverage']);

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(entry.name)) continue;
    const full = `${dir}/${entry.name}`;
    if (entry.isDirectory()) walk(full, out);
    else if (/\.(ts|tsx)$/.test(entry.name) && !/\.test\.(ts|tsx)$/.test(entry.name)) out.push(full);
  }
  return out;
}

const SOURCE = [...walk(`${ROOT}web`), ...walk(`${ROOT}src`)];

test('the Resend endpoint appears ONLY in the single mailer and the guarded invite CLI', () => {
  const callers = SOURCE.filter((f) => readFileSync(f, 'utf8').includes('api.resend.com'))
    .map((f) => f.slice(ROOT.length))
    .sort();
  assert.deepEqual(
    callers,
    ['src/scripts/rbac2CreateInvite.ts', 'web/lib/email.ts'],
    'a new file reaches Resend directly — route it through web/lib/email.ts#sendEmail (which stubs in tests)',
  );
});

test('the mailer short-circuits in a test run BEFORE it would reach Resend', () => {
  const src = readFileSync(`${ROOT}web/lib/email.ts`, 'utf8');
  assert.match(src, /export function isTestRun\(\)/);
  assert.match(src, /NODE_ENV === "test" \|\| Boolean\(process\.env\.TEST_DATABASE_URL\)/);
  assert.ok(
    src.indexOf('if (isTestRun())') >= 0 && src.indexOf('if (isTestRun())') < src.indexOf('fetch(RESEND_ENDPOINT'),
    'the isTestRun() branch must return before the real fetch to Resend',
  );
});

test('the invite CLI also refuses to send in a test run before its Resend call', () => {
  const src = readFileSync(`${ROOT}src/scripts/rbac2CreateInvite.ts`, 'utf8');
  assert.match(src, /NODE_ENV === 'test' \|\| process\.env\.TEST_DATABASE_URL/);
  assert.ok(
    src.indexOf("process.env.TEST_DATABASE_URL") < src.indexOf('api.resend.com'),
    'the test-run guard must precede the Resend call',
  );
});

test('every auth + invite email path is wired to the single mailer', () => {
  const auth = readFileSync(`${ROOT}web/lib/auth.ts`, 'utf8');
  assert.match(auth, /buildEmailVerification\(sendEmail\)/, 'verification/resend-verification → sendEmail');
  assert.match(auth, /buildPasswordReset\(sendEmail/, 'password reset → sendEmail');
  const invite = readFileSync(`${ROOT}web/lib/inviteActions.ts`, 'utf8');
  assert.match(invite, /import \{ sendEmail[^}]*\} from "\.\/email"/, 'invitations → sendEmail');
});
