/**
 * STAGING KILL SWITCH — the single egress policy for every MAI process (web, worker, maintenance).
 *
 * Staging holds a COPY OF REAL DATA (Gallery's customers, phones, conversations). A careless loop
 * there could WhatsApp a real customer, email a real owner or POST into production n8n. This module
 * is the code-level half of a two-layer defence (the other half is the sanitized data copy,
 * `npm run staging:refresh`); either alone must be enough.
 *
 * ── When is a process "staging"? (fail closed) ────────────────────────────────────────────────
 *   - `MAI_ENV` set to anything other than "" / "production" (so a typo like "stagin" BLOCKS), or
 *   - Railway's own `RAILWAY_ENVIRONMENT_NAME` set to anything other than "production" — a second,
 *     independent signal: a staging (or PR-preview) service that forgot MAI_ENV is still blocked.
 *   Production (MAI_ENV unset/"production", Railway env "production") and local dev/tests (neither
 *   set) behave exactly as before: every function here is a no-op there.
 *
 * ── What is allowed in staging ────────────────────────────────────────────────────────────────
 *   - hosts listed in `STAGING_EGRESS_ALLOW` (comma/space separated, exact hostnames, empty by
 *     default) — e.g. a separate n8n TEST workflow, allowed on purpose;
 *   - loopback and this app's own public host (self-calls never leave the box);
 *   - Google's OAuth endpoints (sign-in only — they cannot reach a customer);
 *   - GET/HEAD to the public R2 image host (`R2_PUBLIC_URL`) so next/image can show logos. Writes
 *     and deletes to R2 are blocked: staging rows point at PRODUCTION objects.
 *   Everything else is blocked BEFORE any network call, logged (host + purpose only — never the full
 *   URL, which may carry tokens), and — where the caller has a record — marked with
 *   STAGING_BLOCKED_MESSAGE so flows can still be tested end to end inside MAI.
 *
 * Two ways callers use it:
 *   1. Explicit checks at each chokepoint that keeps a record (outbound deliveries, handoff replies,
 *      email, n8n API, OpenAI admin, Meta sends, R2): `checkEgress` / `assertEgressAllowed`.
 *   2. `installFetchGuard()` at process start (staging only) wraps `globalThis.fetch` as a backstop,
 *      so a path nobody listed (a new integration, a library) is blocked too.
 *
 * Dependency-free on purpose: imported by web, worker, maintenance and scripts alike.
 */

export const STAGING_BLOCKED_MESSAGE = 'Bloqueado: entorno de pruebas';
export const STAGING_BLOCKED_CODE = 'staging_blocked';

type Env = Record<string, string | undefined>;

/** True when this process must not reach the outside world (see the header for the rules). */
export function isStagingEnv(env: Env = process.env): boolean {
  const mai = (env.MAI_ENV ?? '').trim().toLowerCase();
  if (mai !== '' && mai !== 'production') return true;
  const railway = (env.RAILWAY_ENVIRONMENT_NAME ?? '').trim().toLowerCase();
  return railway !== '' && railway !== 'production';
}

/** Google sign-in endpoints Better Auth calls server-side (token exchange, userinfo, certs). */
const AUTH_HOSTS = new Set(['accounts.google.com', 'oauth2.googleapis.com', 'openidconnect.googleapis.com', 'www.googleapis.com']);

function hostOf(target: string | URL | null | undefined): string | null {
  if (!target) return null;
  try {
    return (target instanceof URL ? target : new URL(String(target))).hostname.toLowerCase().replace(/^\[|\]$/g, '');
  } catch {
    return null;
  }
}

function isLoopback(host: string): boolean {
  return host === 'localhost' || host.endsWith('.localhost') || host === '::1' || /^127\.\d+\.\d+\.\d+$/.test(host);
}

/** The explicit allow-list (`STAGING_EGRESS_ALLOW`), lower-cased exact hostnames. */
export function stagingAllowList(env: Env = process.env): string[] {
  return (env.STAGING_EGRESS_ALLOW ?? '')
    .split(/[\s,]+/)
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean)
    .map((h) => hostOf(h.includes('://') ? h : `https://${h}`) ?? h);
}

export type EgressDecision = { allowed: true } | { allowed: false; host: string | null };

export interface EgressOptions {
  method?: string;
  env?: Env;
}

/** Pure decision: may this process call `target`? Always allowed outside staging. */
export function egressDecision(target: string | URL | null | undefined, opts: EgressOptions = {}): EgressDecision {
  const env = opts.env ?? process.env;
  if (!isStagingEnv(env)) return { allowed: true };
  const host = hostOf(target);
  // An unparseable target in staging is blocked: we cannot prove where it goes.
  if (!host) return { allowed: false, host: null };
  if (isLoopback(host)) return { allowed: true };
  if (stagingAllowList(env).includes(host)) return { allowed: true };
  if (AUTH_HOSTS.has(host)) return { allowed: true };
  const self = [env.BETTER_AUTH_URL, env.RAILWAY_PUBLIC_DOMAIN && `https://${env.RAILWAY_PUBLIC_DOMAIN}`].map(hostOf);
  if (self.includes(host)) return { allowed: true };
  const method = (opts.method ?? 'GET').toUpperCase();
  if ((method === 'GET' || method === 'HEAD') && hostOf(env.R2_PUBLIC_URL) === host) return { allowed: true };
  return { allowed: false, host };
}

/** Thrown by `assertEgressAllowed` and by the global fetch guard. Its message is the user-facing reason. */
export class EgressBlockedError extends Error {
  readonly code = STAGING_BLOCKED_CODE;
  constructor(
    readonly purpose: string,
    readonly host: string | null,
  ) {
    super(STAGING_BLOCKED_MESSAGE);
    this.name = 'EgressBlockedError';
  }
}

export function isEgressBlockedError(err: unknown): err is EgressBlockedError {
  return err instanceof Error && (err as { code?: unknown }).code === STAGING_BLOCKED_CODE;
}

function logBlocked(purpose: string, host: string | null): void {
  // One structured line, host + purpose only. console (not pino) keeps this module dependency-free.
  console.warn(JSON.stringify({ level: 'warn', msg: 'egress blocked: staging environment', purpose, host, reason: STAGING_BLOCKED_MESSAGE }));
}

/** Decide + log. Returns false when blocked — for callers that record the reason themselves. */
export function checkEgress(target: string | URL | null | undefined, purpose: string, opts: EgressOptions = {}): boolean {
  const d = egressDecision(target, opts);
  if (d.allowed) return true;
  logBlocked(purpose, d.host);
  return false;
}

/** Decide + log + throw EgressBlockedError when blocked. */
export function assertEgressAllowed(target: string | URL | null | undefined, purpose: string, opts: EgressOptions = {}): void {
  const d = egressDecision(target, opts);
  if (d.allowed) return;
  logBlocked(purpose, d.host);
  throw new EgressBlockedError(purpose, d.host);
}

const GUARD = Symbol.for('mai.egress.fetchGuard');
type GuardedFetch = typeof fetch & { [GUARD]?: typeof fetch };
/** The fetch the guard wrapped, kept on globalThis: Next.js may wrap the guard again, hiding GUARD. */
const UNGUARDED = Symbol.for('mai.egress.unguardedFetch');
type WithUnguarded = { [UNGUARDED]?: typeof fetch };

/**
 * Staging only: wrap `globalThis.fetch` so EVERY server-side fetch passes `egressDecision` first.
 * Idempotent. Outside staging it does nothing (production's fetch is never touched). Returns
 * whether the guard is active. Next.js later wraps whatever fetch it finds, so the guard stays in
 * the chain whichever patches first.
 */
export function installFetchGuard(env: Env = process.env): boolean {
  if (!isStagingEnv(env)) return false;
  const current = globalThis.fetch as GuardedFetch;
  if (current[GUARD]) return true;
  const original = current;
  const guarded = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const isRequest = typeof Request !== 'undefined' && input instanceof Request;
    const url = isRequest ? (input as Request).url : (input as string | URL);
    const method = init?.method ?? (isRequest ? (input as Request).method : 'GET');
    assertEgressAllowed(url, 'fetch', { method });
    return original(input, init);
  }) as GuardedFetch;
  guarded[GUARD] = original;
  (globalThis as WithUnguarded)[UNGUARDED] = original;
  globalThis.fetch = guarded;
  console.info(JSON.stringify({ level: 'info', msg: 'staging egress guard installed', allow: stagingAllowList(env) }));
  return true;
}

/** Tests only: restore the fetch that `installFetchGuard` wrapped. */
export function uninstallFetchGuardForTests(): void {
  const current = globalThis.fetch as GuardedFetch;
  if (current[GUARD]) globalThis.fetch = current[GUARD];
  delete (globalThis as WithUnguarded)[UNGUARDED];
}

// ── saas-2.4: the WhatsApp connection's own Graph API allowance ─────────────────────────────────
//
// Design saas-1 §13.6: in staging, Meta's Graph API is allowed ONLY for the test barbershop's
// connection — not for every caller that happens to talk to graph.facebook.com (the WA-1 template
// token, Inbox template sends and the native assistant stay blocked exactly as before; since saas-4A the
// Inbox's human text reply and MAI's direct reminders use this door plus the engine's test-recipient
// list, STAGING_ENGINE_RECIPIENT_ALLOW, and the template catalog read through a connection uses
// this door, GET only). So this is NOT an entry in
// STAGING_EGRESS_ALLOW (which would open the host to everyone). Instead:
//   - `STAGING_META_PHONE_ALLOW` lists the WhatsApp phone-number ids whose connection may call Meta
//     from staging (exact ids, comma/space separated, empty by default = nothing allowed);
//   - `src/connections/graph.ts`, `src/connections/signupGraph.ts` (Embedded Signup's writes), the
//     engine's sender, the direct reminders (src/outbound/direct.ts), the Inbox text reply
//     (src/inboxChannels/sendText.ts) and the template catalog's GETs through a connection
//     (src/whatsappMeta/client.ts, read-only) call `fetchForWhatsappConnection`, naming the
//     connection's phone-number id; the three senders also check the recipient. The request must go
//     to https://graph.facebook.com and nowhere else.
// Outside staging the host rule still applies (this path only ever talks to the Graph API).

export const META_GRAPH_HOST = 'graph.facebook.com';

/** The phone-number ids allowed to call the Graph API from staging (`STAGING_META_PHONE_ALLOW`). */
export function stagingMetaPhoneAllowList(env: Env = process.env): string[] {
  return (env.STAGING_META_PHONE_ALLOW ?? '').split(/[\s,]+/).map((v) => v.trim()).filter((v) => /^\d{1,80}$/.test(v));
}

/** Pure decision for one WhatsApp-connection call. */
export function whatsappConnectionEgressDecision(target: string | URL, phoneNumberId: string, env: Env = process.env): EgressDecision {
  let url: URL;
  try {
    url = target instanceof URL ? target : new URL(String(target));
  } catch {
    return { allowed: false, host: null };
  }
  const host = url.hostname.toLowerCase();
  if (url.protocol !== 'https:' || host !== META_GRAPH_HOST) return { allowed: false, host };
  if (!isStagingEnv(env)) return { allowed: true };
  return stagingMetaPhoneAllowList(env).includes(phoneNumberId) ? { allowed: true } : { allowed: false, host };
}

/**
 * The ONLY network door of the WhatsApp connection feature. Decides first (logging host + purpose
 * only, never the URL), then calls the fetch that `installFetchGuard` wrapped — the guard's general
 * rule would refuse graph.facebook.com, and this narrower rule is the reviewed exception.
 * `fetcher` is a test seam; it is called only after the decision allows the call.
 */
export async function fetchForWhatsappConnection(
  target: URL,
  init: RequestInit,
  phoneNumberId: string,
  fetcher?: typeof fetch,
  env: Env = process.env,
): Promise<Response> {
  const d = whatsappConnectionEgressDecision(target, phoneNumberId, env);
  if (!d.allowed) {
    logBlocked('whatsapp_connection', d.host);
    throw new EgressBlockedError('whatsapp_connection', d.host);
  }
  return (fetcher ?? (globalThis as WithUnguarded)[UNGUARDED] ?? globalThis.fetch)(target, init);
}

// ── saas-2.7: alert email and Sentry, the two other reviewed exceptions ─────────────────────────
//
// Design saas-1 §16.1 row 2.7: in staging, alerts go ONLY to the staging on-call list. An alert email
// carries no customer data (client name, alert type, time, a link). Its recipients come from
// ops_alert_recipients (src/alerts/recipients.ts), edited in MAI by platform administrators only and
// wiped by staging:refresh, so staging's list is staging's own. The rule:
//   - only POST to Resend's emails endpoint (RESEND_EMAILS_URL);
//   - in staging, only the 'mai_team' audience: a client-scope recipient (a business's own address)
//     is never emailed from staging.
// Sentry (§12.2): only the ingest host of the process's own SENTRY_DSN, only its envelope endpoint.
// Events are scrubbed before they leave (src/observability/sentryScrub.ts).
// Outside staging both rules still pin the host, so neither path can be pointed elsewhere.

export const RESEND_EMAILS_URL = 'https://api.resend.com/emails';
export type AlertEmailAudience = 'mai_team' | 'client';

export function alertEmailEgressDecision(target: string | URL, audience: AlertEmailAudience, recipients: string[], env: Env = process.env): EgressDecision {
  const host = hostOf(target);
  if (String(target) !== RESEND_EMAILS_URL || recipients.length === 0) return { allowed: false, host };
  if (!isStagingEnv(env)) return { allowed: true };
  return audience === 'mai_team' ? { allowed: true } : { allowed: false, host };
}

/** The ONLY network door of alert emails (src/alerts/mailer.ts). `fetcher` is a test seam. */
export async function fetchForAlertEmail(init: RequestInit, audience: AlertEmailAudience, recipients: string[], fetcher?: typeof fetch, env: Env = process.env): Promise<Response> {
  const d = alertEmailEgressDecision(RESEND_EMAILS_URL, audience, recipients, env);
  if (!d.allowed) {
    logBlocked('alert_email', d.host);
    throw new EgressBlockedError('alert_email', d.host);
  }
  return (fetcher ?? (globalThis as WithUnguarded)[UNGUARDED] ?? globalThis.fetch)(RESEND_EMAILS_URL, init);
}

export function sentryEgressDecision(target: string | URL, dsn: string | undefined): EgressDecision {
  let url: URL, dsnUrl: URL;
  try {
    url = target instanceof URL ? target : new URL(String(target));
    dsnUrl = new URL(dsn ?? '');
  } catch {
    return { allowed: false, host: hostOf(target) };
  }
  const projectId = dsnUrl.pathname.replace(/^\/+|\/+$/g, '');
  const ok = url.protocol === 'https:' && url.hostname === dsnUrl.hostname && /^\d+$/.test(projectId)
    && url.pathname === `/api/${projectId}/envelope/`;
  return ok ? { allowed: true } : { allowed: false, host: url.hostname };
}

/** The ONLY network door of Sentry events (src/observability/sentry.ts). */
export async function fetchForSentry(target: string, init: RequestInit, dsn: string | undefined, fetcher?: typeof fetch): Promise<Response> {
  const d = sentryEgressDecision(target, dsn);
  if (!d.allowed) {
    logBlocked('sentry', d.host);
    throw new EgressBlockedError('sentry', d.host);
  }
  return (fetcher ?? (globalThis as WithUnguarded)[UNGUARDED] ?? globalThis.fetch)(target, init);
}

// ── saas-3.4c: the engine's two reviewed exceptions (design saas-1 §13.6) ───────────────────────
//
// In staging the engine may talk to the world ONLY for MAI's test barbershop:
//   - the model: https://api.openai.com, and only for a turn of a client listed in
//     MAI_ENGINE_TEST_CLIENT_IDS (the same list that lets the engine take that client's turns);
//   - WhatsApp: through fetchForWhatsappConnection (the connection's phone id must be in
//     STAGING_META_PHONE_ALLOW), and only to a recipient listed in STAGING_ENGINE_RECIPIENT_ALLOW
//     (test phones; empty by default = the engine sends to nobody from staging). The recipient rule
//     also covers «visto» and «escribiendo»: a real customer's phone never sees anything.
// Neither opens a host in STAGING_EGRESS_ALLOW. Outside staging the host rule still applies (the
// model door only ever talks to the OpenAI API) and every recipient is allowed — production's engine
// takes no turn at all (src/assistant/mode.ts), so there the protection is the switch, not this list.

export const OPENAI_API_HOST = 'api.openai.com';
export const ENGINE_TEST_CLIENTS_ENV = 'MAI_ENGINE_TEST_CLIENT_IDS';
export const ENGINE_RECIPIENTS_ENV = 'STAGING_ENGINE_RECIPIENT_ALLOW';

/** The clients whose turns may call the model from staging (uuid-shaped, lower-cased). */
export function stagingEngineClientList(env: Env = process.env): string[] {
  return (env[ENGINE_TEST_CLIENTS_ENV] ?? '').split(/[\s,]+/).map((v) => v.trim().toLowerCase())
    .filter((v) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(v));
}

/** Pure decision for one model call of a turn of `clientId`. */
export function engineModelEgressDecision(target: string | URL, clientId: string, env: Env = process.env): EgressDecision {
  let url: URL;
  try {
    url = target instanceof URL ? target : new URL(String(target));
  } catch {
    return { allowed: false, host: null };
  }
  const host = url.hostname.toLowerCase();
  if (url.protocol !== 'https:' || host !== OPENAI_API_HOST) return { allowed: false, host };
  if (!isStagingEnv(env)) return { allowed: true };
  return stagingEngineClientList(env).includes(clientId.toLowerCase()) ? { allowed: true } : { allowed: false, host };
}

/** The ONLY network door of the engine's model calls (src/engine/provider.ts). `fetcher` is a test seam. */
export async function fetchForEngineModel(target: string | URL, init: RequestInit, clientId: string, fetcher?: typeof fetch, env: Env = process.env): Promise<Response> {
  const d = engineModelEgressDecision(target, clientId, env);
  if (!d.allowed) {
    logBlocked('engine_model', d.host);
    throw new EgressBlockedError('engine_model', d.host);
  }
  return (fetcher ?? (globalThis as WithUnguarded)[UNGUARDED] ?? globalThis.fetch)(target, init);
}

/** The test recipients the engine may reach from staging: phones (digits, «+» dropped) or BSUIDs. */
export function stagingEngineRecipientList(env: Env = process.env): string[] {
  return (env[ENGINE_RECIPIENTS_ENV] ?? '').split(/[\s,]+/).map((v) => v.trim().replace(/^\+/, ''))
    .filter((v) => /^[A-Za-z0-9._-]{1,128}$/.test(v));
}

/** May the engine send to (or mark as read for) this recipient? Always outside staging. */
export function engineRecipientAllowed(recipient: string, env: Env = process.env): boolean {
  if (!isStagingEnv(env)) return true;
  const r = recipient.trim().replace(/^\+/, '');
  return r.length > 0 && stagingEngineRecipientList(env).includes(r);
}
