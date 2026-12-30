import { fetchForWhatsappConnection, isEgressBlockedError } from '../egress.js';
import { appSecretProof } from '../inboxChannels/meta.js';
import { logger } from '../logger.js';

/**
 * WA-1 — THE META GRAPH CLIENT FOR TEMPLATE MANAGEMENT. READ-ONLY BY CONSTRUCTION.
 *
 * MAI holds a per-client System User token with only `whatsapp_business_management`. This module is
 * the ONLY code that uses it, and it can only issue GET requests: there is no method parameter, the
 * transport is always called with `method: 'GET'` and no body, and `assertGetOnly` refuses anything
 * else before the network (a test pins it). Sending WhatsApp messages stays in n8n, unchanged.
 *
 *  - Token: sent only in the Authorization header. Never in a URL, never logged, never in an error
 *    message or a thrown object (MetaApiError carries only Meta's code/subcode/trace id + Spanish).
 *  - Timeouts: 10 s per request (AbortSignal).
 *  - Retries: on 429 and 5xx (and network errors / timeouts), up to 3 attempts with exponential
 *    backoff (0.5 s, 1 s …, jittered); 4xx other than 429 are final.
 *  - Paging: follows `paging.next` (only https://graph.facebook.com URLs; any `access_token` query
 *    parameter Meta may echo is stripped so the token stays in the header), at most 50 pages.
 *  - Errors: Meta's `x-fb-trace-id` (or error.fbtrace_id) is logged with the code — never the token.
 */

export const DEFAULT_GRAPH_API_VERSION = 'v25.0';
export const META_TIMEOUT_MS = 10_000;
export const META_MAX_ATTEMPTS = 3;
export const META_MAX_PAGES = 50;
const GRAPH_ORIGIN = 'https://graph.facebook.com';
const VERSION_RE = /^v\d{1,3}\.\d{1,2}$/;
const PATH_RE = /^[0-9]{1,30}(\/[a-z_]{1,40})?$/;

export interface MetaCredentials {
  accessToken: string;
  graphApiVersion: string;
  /** saas-4A-3: set only when the token belongs to MAI's own Meta app (the WhatsApp connection,
   *  saas-2.4) — every request then carries `appsecret_proof`. The WA-1 token never sets it. */
  appSecret?: string;
  /** saas-4A: the connection's phone-number id, set together with `appSecret`. Every GET then goes
   *  through the connection's own door (src/egress.ts fetchForWhatsappConnection): in staging only
   *  the STAGING_META_PHONE_ALLOW connections (MAI's test client), elsewhere graph.facebook.com only.
   *  The WA-1 token never sets it and keeps the general rule (blocked in staging). */
  connectionPhoneId?: string;
}

/** The transport seam: same shape as fetch, but this module only ever passes GET. */
export type MetaTransport = (url: string, init: { method: 'GET'; headers: Record<string, string>; signal: AbortSignal; connectionPhoneId?: string }) => Promise<Response>;

export interface MetaClientDeps {
  transport: MetaTransport;
  sleep: (ms: number) => Promise<void>;
  random: () => number;
}

export type MetaErrorKind =
  /** 190: the token is invalid, expired or revoked. */
  | 'token_invalid'
  /** 10 / 200–299: the token lacks whatsapp_business_management. */
  | 'missing_permission'
  /** 100 + subcode 33: the object can't be loaded with this token (no access to that WABA). */
  | 'no_access'
  /** 100 otherwise (e.g. a phone-number id where a WABA id goes) or a malformed id. */
  | 'wrong_waba'
  /** 429 / 4, 17, 32, 613, 80008: rate limited after the retries. */
  | 'rate_limited'
  /** 5xx / network / timeout after the retries, or an unreadable response. */
  | 'unavailable';

export const META_ERROR_MESSAGE: Record<MetaErrorKind, string> = {
  token_invalid: 'El token de acceso no es válido o venció. Genera uno nuevo en Meta (Usuario del sistema) y pégalo aquí.',
  missing_permission: 'El token no tiene el permiso whatsapp_business_management. Vuelve a generarlo marcando solo ese permiso.',
  no_access:
    'El token no tiene acceso a esa cuenta de WhatsApp Business. En Meta, asígnale la cuenta al usuario del sistema y vuelve a generar el token.',
  wrong_waba: 'Ese ID no es de una cuenta de WhatsApp Business. Cópialo de «Configuración de WhatsApp Business» en Meta (no el ID del número de teléfono).',
  rate_limited: 'Meta está limitando las consultas en este momento. Intenta de nuevo en unos minutos.',
  unavailable: 'No pudimos comunicarnos con Meta. Intenta de nuevo en unos minutos.',
};

export class MetaApiError extends Error {
  constructor(
    public readonly kind: MetaErrorKind,
    public readonly status: number | null,
    public readonly code: number | null,
    public readonly subcode: number | null,
    public readonly traceId: string | null,
  ) {
    super(META_ERROR_MESSAGE[kind]);
    this.name = 'MetaApiError';
  }
  /** Nothing secret is ever on this object; still, serialize only the safe parts. */
  toJSON(): Record<string, unknown> {
    return { kind: this.kind, status: this.status, code: this.code, subcode: this.subcode, traceId: this.traceId, message: this.message };
  }
}

/** Refuses anything but a body-less GET (the read-only rule, enforced before the network). */
export function assertGetOnly(init: { method?: unknown; body?: unknown }): void {
  if (init.method !== 'GET' || init.body !== undefined) throw new Error('whatsappMeta: only GET requests are allowed');
}

const defaultTransport: MetaTransport = (url, init) => {
  assertGetOnly(init);
  const request: RequestInit = { method: 'GET', headers: init.headers, signal: init.signal, cache: 'no-store', redirect: 'error' };
  // The connection's door (no fetcher: the door uses the unguarded fetch, as the staging guard
  // would refuse graph.facebook.com); the WA-1 token keeps the general guarded fetch.
  if (init.connectionPhoneId !== undefined) return fetchForWhatsappConnection(new URL(url), request, init.connectionPhoneId);
  return fetch(url, request);
};

/** Test seam (process-global, like setOutboundNetworkForTests: the web app reaches this module via
 *  the @worker alias, which can be a different module instance). Inert outside NODE_ENV=test. */
const SEAM = Symbol.for('mai.whatsappMeta.transport');
export function setMetaTransportForTests(seam: Partial<MetaClientDeps> | null): void {
  if (process.env.NODE_ENV !== 'test') throw new Error('setMetaTransportForTests is test-only');
  (globalThis as Record<symbol, unknown>)[SEAM] = seam;
}

export function defaultMetaDeps(): MetaClientDeps {
  const base: MetaClientDeps = { transport: defaultTransport, sleep: (ms) => new Promise((r) => setTimeout(r, ms)), random: Math.random };
  const seam = process.env.NODE_ENV === 'test' ? ((globalThis as Record<symbol, unknown>)[SEAM] as Partial<MetaClientDeps> | null | undefined) : null;
  if (!seam) return base;
  // A test transport still goes through the GET-only check.
  const t = seam.transport;
  return { ...base, ...seam, transport: t ? (url, init) => (assertGetOnly(init), t(url, init)) : base.transport };
}

/** The URL for `path` (an id or id/edge) with query params. Never carries the token. */
export function graphUrl(version: string, path: string, params: Record<string, string> = {}): string {
  if (!VERSION_RE.test(version)) throw new MetaApiError('unavailable', null, null, null, null);
  if (!PATH_RE.test(path)) throw new MetaApiError('wrong_waba', null, null, null, null);
  const u = new URL(`${GRAPH_ORIGIN}/${version}/${path}`);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  return u.toString();
}

/** A `paging.next` from Meta, made safe: graph.facebook.com only, the token never in the URL. */
export function safeNextUrl(next: unknown): string | null {
  if (typeof next !== 'string' || !next) return null;
  let u: URL;
  try {
    u = new URL(next);
  } catch {
    return null;
  }
  if (u.origin !== GRAPH_ORIGIN) return null;
  u.searchParams.delete('access_token');
  u.searchParams.delete('appsecret_proof');
  return u.toString();
}

const RATE_CODES = new Set([4, 17, 32, 613, 80007, 80008]);

/** Meta's error body → the kind (Spanish message lives in META_ERROR_MESSAGE). */
export function classifyMetaError(status: number, body: unknown): MetaErrorKind {
  const e = body && typeof body === 'object' ? ((body as Record<string, unknown>).error as Record<string, unknown> | undefined) : undefined;
  const code = typeof e?.code === 'number' ? e.code : null;
  const sub = typeof e?.error_subcode === 'number' ? e.error_subcode : null;
  if (status === 429 || (code !== null && RATE_CODES.has(code))) return 'rate_limited';
  if (status >= 500) return 'unavailable';
  if (code === 190 || code === 102 || status === 401) return 'token_invalid';
  if (code === 10 || (code !== null && code >= 200 && code <= 299) || status === 403) return 'missing_permission';
  if (code === 100 && sub === 33) return 'no_access';
  if (code === 100) return 'wrong_waba';
  return 'unavailable';
}

function errorParts(body: unknown): { code: number | null; subcode: number | null; trace: string | null } {
  const e = body && typeof body === 'object' ? ((body as Record<string, unknown>).error as Record<string, unknown> | undefined) : undefined;
  return {
    code: typeof e?.code === 'number' ? e.code : null,
    subcode: typeof e?.error_subcode === 'number' ? e.error_subcode : null,
    trace: typeof e?.fbtrace_id === 'string' ? e.fbtrace_id : null,
  };
}

/** Path for the log line: the URL without its query (ids only; never a token). */
const logPath = (url: string) => {
  try {
    return new URL(url).pathname;
  } catch {
    return '?';
  }
};

/** One GET with timeout + retries. Returns the parsed JSON object. */
export async function metaGetUrl(creds: MetaCredentials, url: string, deps: MetaClientDeps = defaultMetaDeps()): Promise<Record<string, unknown>> {
  const headers = { Authorization: `Bearer ${creds.accessToken}`, Accept: 'application/json' };
  if (creds.appSecret) {
    const u = new URL(url);
    u.searchParams.set('appsecret_proof', appSecretProof(creds.appSecret, creds.accessToken));
    url = u.toString();
  }
  let last: MetaApiError | null = null;
  for (let attempt = 1; attempt <= META_MAX_ATTEMPTS; attempt += 1) {
    let res: Response;
    try {
      res = await deps.transport(url, {
        method: 'GET',
        headers,
        signal: AbortSignal.timeout(META_TIMEOUT_MS),
        ...(creds.connectionPhoneId !== undefined ? { connectionPhoneId: creds.connectionPhoneId } : {}),
      });
    } catch (err) {
      if (err instanceof Error && err.message.startsWith('whatsappMeta:')) throw err;
      // Refused before any request (staging, a connection not allowed): final, no retry.
      if (isEgressBlockedError(err)) throw new MetaApiError('unavailable', null, null, null, null);
      last = new MetaApiError('unavailable', null, null, null, null);
      logger.warn({ path: logPath(url), attempt, err: err instanceof Error ? err.name : 'error' }, 'meta templates: request failed');
      if (attempt < META_MAX_ATTEMPTS) await deps.sleep(backoff(attempt, deps.random));
      continue;
    }
    let body: unknown = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    }
    const headerTrace = res.headers.get('x-fb-trace-id');
    if (res.ok && body && typeof body === 'object' && !(body as Record<string, unknown>).error) return body as Record<string, unknown>;
    const kind = res.ok ? 'unavailable' : classifyMetaError(res.status, body);
    const p = errorParts(body);
    last = new MetaApiError(kind, res.status, p.code, p.subcode, headerTrace ?? p.trace);
    logger.warn(
      { path: logPath(url), attempt, status: res.status, code: p.code, subcode: p.subcode, fbTraceId: headerTrace ?? p.trace, kind },
      'meta templates: Meta returned an error',
    );
    const retryable = res.status === 429 || res.status >= 500 || kind === 'rate_limited';
    if (!retryable) throw last;
    if (attempt < META_MAX_ATTEMPTS) await deps.sleep(backoff(attempt, deps.random));
  }
  throw last ?? new MetaApiError('unavailable', null, null, null, null);
}

function backoff(attempt: number, random: () => number): number {
  const base = 500 * 2 ** (attempt - 1);
  return Math.round(base * (0.75 + random() * 0.5));
}

export async function metaGet(creds: MetaCredentials, path: string, params: Record<string, string> = {}, deps?: MetaClientDeps): Promise<Record<string, unknown>> {
  return metaGetUrl(creds, graphUrl(creds.graphApiVersion, path, params), deps);
}

/** Every item of a paged edge (follows paging.next). */
export async function metaGetAll(creds: MetaCredentials, path: string, params: Record<string, string> = {}, deps?: MetaClientDeps): Promise<unknown[]> {
  const all: unknown[] = [];
  let url: string | null = graphUrl(creds.graphApiVersion, path, params);
  const seen = new Set<string>();
  for (let page = 0; url && page < META_MAX_PAGES; page += 1) {
    if (seen.has(url)) break;
    seen.add(url);
    const body = await metaGetUrl(creds, url, deps);
    if (!Array.isArray(body.data)) throw new MetaApiError('unavailable', 200, null, null, null);
    all.push(...body.data);
    const paging = body.paging as Record<string, unknown> | undefined;
    url = safeNextUrl(paging?.next);
  }
  if (url) throw new MetaApiError('unavailable', 200, null, null, null);
  return all;
}

export const TEMPLATE_FIELDS = 'id,name,language,status,category,parameter_format,components';

/** The connection check: the WABA (id + name) and one template (proves the template read works). */
export async function checkConnection(creds: MetaCredentials, wabaId: string, deps?: MetaClientDeps): Promise<{ id: string; name: string | null }> {
  if (!/^[0-9]{5,25}$/.test(wabaId)) throw new MetaApiError('wrong_waba', null, null, null, null);
  const waba = await metaGet(creds, wabaId, { fields: 'id,name' }, deps);
  await metaGet(creds, `${wabaId}/message_templates`, { limit: '1', fields: 'id' }, deps);
  return { id: typeof waba.id === 'string' ? waba.id : wabaId, name: typeof waba.name === 'string' ? waba.name.slice(0, 200) : null };
}

/** The whole template catalog of the WABA (raw Meta objects). */
export async function fetchTemplates(creds: MetaCredentials, wabaId: string, deps?: MetaClientDeps): Promise<unknown[]> {
  if (!/^[0-9]{5,25}$/.test(wabaId)) throw new MetaApiError('wrong_waba', null, null, null, null);
  return metaGetAll(creds, `${wabaId}/message_templates`, { fields: TEMPLATE_FIELDS, limit: '100' }, deps);
}
