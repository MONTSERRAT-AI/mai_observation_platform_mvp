import "server-only";
import { classifyResendFailure, type EmailFailureCode } from "./emailDelivery";
import { STAGING_BLOCKED_MESSAGE, isStagingEnv } from "@worker/egress.js";

/**
 * Minimal transactional email via Resend's REST API — no SDK dependency, so no
 * extra build/runtime surface. SERVER-ONLY: it reads RESEND_API_KEY, which must
 * never reach the client — `import "server-only"` turns any client import into a
 * build error.
 *
 * A REAL send happens in exactly ONE case: a non-test process that has a production
 * key configured. Everything else is a no-op that RECORDS the would-be email:
 *
 *   - Test run (NODE_ENV=test or TEST_DATABASE_URL set): never touches the network,
 *     whatever keys the environment happens to carry. This is the guard that matters —
 *     the integration suite once drove the real auth handler, which sent live
 *     verification emails through Resend (to throwaway …@example.test addresses, with
 *     links to 127.0.0.1:3000), exhausting the daily quota and bouncing.
 *   - No key configured (e.g. a dev server): logs the link to the console so the
 *     verification / invite flow is still reachable, and reports "not configured" so
 *     callers can offer a copy-the-link fallback.
 *
 * Degrades gracefully: a send failure returns { ok: false, error } rather than throwing.
 * The API key is NEVER logged or returned.
 */

/**
 * True when this process is a test run. The integration/e2e suites set TEST_DATABASE_URL
 * (test/integration/env.ts); the npm test scripts also set NODE_ENV=test. Either marks the
 * process so the mailer NEVER reaches Resend, regardless of any key present in the env.
 */
export function isTestRun(): boolean {
  return process.env.NODE_ENV === "test" || Boolean(process.env.TEST_DATABASE_URL);
}

export const isEmailConfigured = Boolean(
  process.env.RESEND_API_KEY && process.env.INVITE_FROM_EMAIL,
);

/** A message the mailer DID NOT send — recorded so tests can assert on it and dev can read the link. */
export interface RecordedEmail {
  to: string;
  subject: string;
  html: string;
  /** Why it was not sent. */
  reason: "test" | "unconfigured" | "staging";
  at: number;
}

const outbox: RecordedEmail[] = [];

/** The would-be emails recorded instead of sent, oldest first. */
export function recordedEmails(): readonly RecordedEmail[] {
  return outbox;
}

/** Forget every recorded email (call between tests). */
export function clearRecordedEmails(): void {
  outbox.length = 0;
}

const RESEND_ENDPOINT = "https://api.resend.com/emails";

/** The first href in an email body, un-escaped — surfaced to the dev console when no key is set. */
function firstLink(html: string): string | null {
  const raw = /href="([^"]+)"/.exec(html)?.[1];
  return raw ? raw.replace(/&amp;/g, "&") : null;
}

export async function sendEmail(params: {
  to: string;
  subject: string;
  html: string;
  /**
   * When unconfigured, print the email's link to the console (dev convenience). Pass false
   * for credential-like links (invitations): the app shows those on screen instead, and a
   * token must never land in a log. Never printed in production either way.
   */
  logLink?: boolean;
}): Promise<{ ok: true; id: string } | { ok: false; error: string; code: EmailFailureCode }> {
  // (0) Staging kill switch (src/egress.ts): staging holds real owners' addresses — never send,
  // whatever keys it carries. Recorded and reported like "not configured" so the UI offers the
  // copy-the-link fallback. The link is never logged (it may be a credential).
  if (isStagingEnv()) {
    outbox.push({ to: params.to, subject: params.subject, html: params.html, reason: "staging", at: Date.now() });
    console.warn(JSON.stringify({ level: "warn", msg: "egress blocked: staging environment", purpose: "email", reason: STAGING_BLOCKED_MESSAGE }));
    return { ok: false, error: STAGING_BLOCKED_MESSAGE, code: "not_configured" };
  }

  // (1) Test run: NEVER touch the network, whatever the env holds. Record and return a stub success so
  // the calling flow proceeds; tests assert on recordedEmails(). This is reached BEFORE the key check,
  // so a test process that happens to carry a real key still sends nothing.
  if (isTestRun()) {
    outbox.push({ to: params.to, subject: params.subject, html: params.html, reason: "test", at: Date.now() });
    return { ok: true, id: "test-outbox" };
  }

  const apiKey = process.env.RESEND_API_KEY;
  const fromEmail = process.env.INVITE_FROM_EMAIL;

  // (2) No production key (e.g. a dev server): don't send. Record it and log the link so the flow is
  // still reachable, then report "not configured" — callers surface a copy-the-link fallback.
  if (!apiKey || !fromEmail) {
    outbox.push({ to: params.to, subject: params.subject, html: params.html, reason: "unconfigured", at: Date.now() });
    const link = params.logLink !== false && process.env.NODE_ENV !== "production" ? firstLink(params.html) : null;
    console.info(
      `[email] RESEND_API_KEY/INVITE_FROM_EMAIL not set — NOT sending "${params.subject}" to ${params.to}.` +
        (link ? ` Open this link manually:\n  ${link}` : ""),
    );
    return { ok: false, error: "Email sending is not configured.", code: "not_configured" };
  }

  // (3) Real send — reached ONLY in a non-test process WITH a production key.
  const fromName = process.env.RESEND_FROM_NAME?.trim() || "MontserratAI";
  const from = `${fromName} <${fromEmail}>`;

  try {
    const res = await fetch(RESEND_ENDPOINT, {
      method: "POST",
      headers: {
        // The key lives only in this header for this one call — never logged.
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ from, to: params.to, subject: params.subject, html: params.html }),
    });
    if (!res.ok) {
      // Resend's error body (contains none of our secrets) aids diagnosis.
      const detail = await res.text().catch(() => "");
      return {
        ok: false,
        error: `Email send failed (HTTP ${res.status})${detail ? `: ${detail.slice(0, 180)}` : ""}`,
        code: classifyResendFailure(res.status, detail),
      };
    }
    const body = (await res.json().catch(() => ({}))) as { id?: string };
    return { ok: true, id: body.id ?? "" };
  } catch {
    return { ok: false, error: "Email send failed (network error).", code: "unavailable" };
  }
}
