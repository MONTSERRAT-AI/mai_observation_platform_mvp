import { fetchForAlertEmail, isEgressBlockedError, type AlertEmailAudience } from '../egress.js';

/**
 * saas-2.7 — the email of business alerts, through Resend's REST API (no SDK). The recipients come
 * from ops_alert_recipients (src/alerts/recipients.ts), one audience per call.
 *
 *  - Test runs (NODE_ENV=test or TEST_DATABASE_URL set) NEVER reach the network: the email is
 *    recorded in an in-process outbox (CLAUDE.md: tests never send real email).
 *  - Without RESEND_API_KEY + INVITE_FROM_EMAIL nothing is sent ('not_configured'); the notifier
 *    then stays idle.
 *  - Otherwise the one door is `fetchForAlertEmail` (src/egress.ts): Resend's emails endpoint only, and
 *    in staging only the MAI team's audience.
 * The API key travels only in the Authorization header and is never logged or returned.
 */

export interface AlertEmail {
  subject: string;
  html: string;
  text: string;
}

export type MailResult =
  | { ok: true; id: string; recipients: number }
  | { ok: false; code: 'not_configured' | 'staging_blocked' | 'rejected' | 'unavailable'; detail?: string; recipients: number };

export interface RecordedAlertEmail extends AlertEmail {
  audience: AlertEmailAudience;
  to: string[];
  at: number;
}

// One outbox per process, even when the module is loaded twice (the web's @worker alias + tests).
const OUTBOX = Symbol.for('mai.alerts.outbox');
const shared = globalThis as unknown as Record<symbol, RecordedAlertEmail[] | undefined>;
const outbox = (shared[OUTBOX] ??= []);

export function recordedAlertEmails(): readonly RecordedAlertEmail[] {
  return outbox;
}
export function clearRecordedAlertEmails(): void {
  outbox.length = 0;
}

export function isTestRunEnv(env: NodeJS.ProcessEnv): boolean {
  return env.NODE_ENV === 'test' || Boolean(env.TEST_DATABASE_URL);
}

/** True when an email could be attempted (Resend key and sender; a test run records instead). */
export function alertEmailConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return isTestRunEnv(env) || Boolean(env.RESEND_API_KEY && env.INVITE_FROM_EMAIL);
}

export async function sendAlertEmail(
  email: AlertEmail,
  target: { audience: AlertEmailAudience; to: string[] },
  opts: { env?: NodeJS.ProcessEnv; fetcher?: typeof fetch } = {},
): Promise<MailResult> {
  const env = opts.env ?? process.env;
  const to = [...new Set(target.to.map((v) => v.trim().toLowerCase()).filter(Boolean))];
  if (to.length === 0) return { ok: false, code: 'not_configured', recipients: 0 };
  if (isTestRunEnv(env)) {
    outbox.push({ ...email, audience: target.audience, to, at: Date.now() });
    return { ok: true, id: 'test-outbox', recipients: to.length };
  }
  const key = env.RESEND_API_KEY;
  const fromEmail = env.INVITE_FROM_EMAIL;
  if (!key || !fromEmail) return { ok: false, code: 'not_configured', recipients: to.length };
  const from = `${env.RESEND_FROM_NAME?.trim() || 'MontserratAI'} <${fromEmail}>`;
  try {
    const res = await fetchForAlertEmail({
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from, to, subject: email.subject, html: email.html, text: email.text }),
      signal: AbortSignal.timeout(15_000),
    }, target.audience, to, opts.fetcher, env);
    if (!res.ok) return { ok: false, code: res.status >= 500 ? 'unavailable' : 'rejected', detail: `http_${res.status}`, recipients: to.length };
    const body = (await res.json().catch(() => ({}))) as { id?: unknown };
    return { ok: true, id: typeof body.id === 'string' ? body.id.slice(0, 200) : '', recipients: to.length };
  } catch (err) {
    if (isEgressBlockedError(err)) return { ok: false, code: 'staging_blocked', recipients: to.length };
    return { ok: false, code: 'unavailable', detail: 'network', recipients: to.length };
  }
}
