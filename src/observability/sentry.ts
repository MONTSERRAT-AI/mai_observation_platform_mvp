import {
  Client,
  captureException,
  createStackParser,
  createTransport,
  dedupeIntegration,
  eventFromMessage,
  eventFromUnknownInput,
  flush,
  getEnvelopeEndpointWithUrlEncodedAuth,
  initAndBind,
  linkedErrorsIntegration,
  makeDsn,
  resolvedSyncPromise,
  type ClientOptions,
  type Event,
  type EventHint,
  type ParameterizedString,
  type SeverityLevel,
  type StackFrame,
  type StackLineParser,
} from '@sentry/core';
import { fetchForSentry, isStagingEnv } from '../egress.js';
import { scrubEvent } from './sentryScrub.js';

/**
 * saas-2.7 — Sentry for the web server and the worker (design saas-1 §12.2): ERRORS AND STACK
 * TRACES ONLY. Off unless SENTRY_DSN is set (each service has its own project and DSN).
 *
 * Built on @sentry/core alone, on purpose: no OpenTelemetry, no automatic HTTP/DB instrumentation,
 * no tracing, no breadcrumbs, no browser SDK — nothing that collects data by itself. Every event
 * passes `scrubEvent` (src/observability/sentryScrub.ts) as the very last step, and leaves only
 * through `fetchForSentry` (src/egress.ts): the DSN's own ingest host and envelope path, nothing
 * else, also in staging.
 *
 * What reports errors:
 *  - every `logger.error(...)` / `logger.fatal(...)` carrying an Error (`{ err }`) — the loops and
 *    routes already log their failures that way (hooked in src/logger.ts);
 *  - the worker's uncaught exceptions and unhandled rejections (reported, flushed, then the process
 *    exits 1 exactly as Node would have);
 *  - the web's request errors (Next's onRequestError, web/instrumentation.ts), tagged with the route
 *    PATTERN only (never the real path or query).
 */

export type SentryService = 'web' | 'worker' | 'engine';

// A V8 stack line: "    at fn (/app/src/x.ts:10:5)" or "    at /app/src/x.ts:10:5".
const V8_LINE = /^\s*at (?:(.+?) \()?(?:file:\/\/)?(.+?):(\d+):(\d+)\)?\s*$/;
const v8Parser: StackLineParser = [
  50,
  (line: string): StackFrame | undefined => {
    const m = V8_LINE.exec(line);
    if (!m) return undefined;
    const filename = m[2];
    return {
      function: m[1] || '?',
      filename,
      lineno: Number(m[3]),
      colno: Number(m[4]),
      in_app: !filename.includes('node_modules') && !filename.startsWith('node:'),
    };
  },
];
const stackParser = createStackParser(v8Parser);

interface MaiClientOptions extends ClientOptions {
  stackParser: typeof stackParser;
}

class MaiSentryClient extends Client<MaiClientOptions> {
  public constructor(options: MaiClientOptions) {
    super(options);
  }
  eventFromException(exception: unknown, hint?: EventHint): PromiseLike<Event> {
    return resolvedSyncPromise(eventFromUnknownInput(this, this._options.stackParser, exception, hint));
  }
  eventFromMessage(message: ParameterizedString, level: SeverityLevel = 'info', hint?: EventHint): PromiseLike<Event> {
    return resolvedSyncPromise(eventFromMessage(this._options.stackParser, message, level, hint, false));
  }
}

const STATE = Symbol.for('mai.sentry.state');
type State = { enabled: boolean; service: SentryService | null };
const shared = globalThis as unknown as Record<symbol, State | undefined>;
const state = (shared[STATE] ??= { enabled: false, service: null });

export function sentryEnabled(): boolean {
  return state.enabled;
}

export function sentryEnvironment(env: NodeJS.ProcessEnv): string {
  return env.SENTRY_ENVIRONMENT?.trim() || (isStagingEnv(env) ? 'staging' : 'production');
}

/**
 * Starts Sentry for this process. Returns false (and does nothing) without SENTRY_DSN or with a
 * malformed one. Idempotent. `fetcher` is a test seam (the egress rule still decides first).
 */
export function initSentry(input: { service: SentryService; env?: NodeJS.ProcessEnv; fetcher?: typeof fetch }): boolean {
  const env = input.env ?? process.env;
  const dsnString = env.SENTRY_DSN?.trim();
  if (!dsnString) return false;
  if (state.enabled) return true;
  const dsn = makeDsn(dsnString);
  if (!dsn) return false;
  const endpoint = getEnvelopeEndpointWithUrlEncodedAuth(dsn);
  const transport = (options: Parameters<typeof createTransport>[0]) =>
    createTransport(options, async (request) => {
      const res = await fetchForSentry(endpoint, {
        method: 'POST',
        body: request.body as NonNullable<RequestInit['body']>,
        headers: { 'Content-Type': 'application/x-sentry-envelope' },
        signal: AbortSignal.timeout(10_000),
      }, dsnString, input.fetcher);
      return {
        statusCode: res.status,
        headers: { 'x-sentry-rate-limits': res.headers.get('x-sentry-rate-limits'), 'retry-after': res.headers.get('retry-after') },
      };
    });

  initAndBind(MaiSentryClient, {
    dsn: dsnString,
    environment: sentryEnvironment(env),
    release: env.RAILWAY_GIT_COMMIT_SHA?.slice(0, 40) || undefined,
    sendDefaultPii: false,
    maxBreadcrumbs: 0,
    attachStacktrace: false,
    stackParser,
    transport,
    integrations: [linkedErrorsIntegration(), dedupeIntegration()],
    initialScope: { tags: { service: input.service } },
    beforeBreadcrumb: () => null,
    // The last word on every event: only the allowed parts survive.
    beforeSend: (event) => scrubEvent(event),
  } as MaiClientOptions);
  state.enabled = true;
  state.service = input.service;
  return true;
}

/** Reports an error (no-op while Sentry is off). `where` is a fixed code location, never data. */
export function reportError(err: unknown, tags: { where?: string; route?: string; route_type?: string; method?: string } = {}): void {
  if (!state.enabled) return;
  try {
    const clean = Object.fromEntries(Object.entries(tags).filter(([, v]) => typeof v === 'string' && v).map(([k, v]) => [k, String(v).slice(0, 200)]));
    captureException(err, { tags: clean });
  } catch {
    /* reporting must never throw into its caller */
  }
}

export async function flushSentry(timeoutMs = 2000): Promise<void> {
  if (!state.enabled) return;
  try {
    await flush(timeoutMs);
  } catch {
    /* ignore */
  }
}

/**
 * Worker only: report uncaught exceptions and unhandled rejections, flush, then exit 1 — what Node
 * does by default for both. Installed only when Sentry is on, so without a DSN nothing changes.
 */
export function installProcessErrorReporting(log: (err: unknown, kind: string) => void): void {
  if (!state.enabled) return;
  const die = (kind: string) => async (err: unknown) => {
    log(err, kind);
    reportError(err, { where: kind });
    await flushSentry(2000);
    process.exit(1);
  };
  process.on('uncaughtException', die('uncaughtException'));
  process.on('unhandledRejection', die('unhandledRejection'));
}

/** Tests only: forget the enabled flag (the bound client stays until the next init). */
export function resetSentryForTests(): void {
  state.enabled = false;
  state.service = null;
}
