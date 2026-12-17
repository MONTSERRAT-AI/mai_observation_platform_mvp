import { EgressBlockedError, fetchForWhatsappConnection } from '../egress.js';
import { appSecretProof, type MetaBaseConfiguration } from '../inboxChannels/meta.js';

/**
 * saas-2.4 — THE Graph API client of the WhatsApp connection (checks, health, test send).
 *
 * Safety by construction (design saas-1 §4.4, §13 and this piece's Meta rules):
 *  - every call carries `appsecret_proof` (HMAC of the token with the app secret);
 *  - the token travels only in the Authorization header — except `debug_token`, whose `input_token`
 *    query parameter Meta requires — and is never logged, returned or put in an error;
 *  - only three POSTs exist: `{phone}/messages` (the test send), `{waba}/subscribed_apps` with NO
 *    body (subscribes the MAI app; it can never set a callback URL or an override) and (saas-ES
 *    coexistence) `{phone}/smb_app_data` with exactly `{messaging_product, sync_type}` (the one-time
 *    contacts / history sync request). Any other POST path or body, or a body naming a
 *    callback/override field, is refused before the network;
 *  - the network door is `fetchForWhatsappConnection` (src/egress.ts): graph.facebook.com only, and
 *    in staging only for the phone-number ids in STAGING_META_PHONE_ALLOW;
 *  - one attempt per call (no retry: a send may already have been accepted), 15 s timeout.
 */

export type GraphFailure =
  | { ok: false; kind: 'blocked' }
  | { ok: false; kind: 'network' }
  | { ok: false; kind: 'graph'; status: number; code: number | null; subcode: number | null };
export type GraphResult = { ok: true; body: Record<string, unknown> } | GraphFailure;

export interface ConnectionGraph {
  get(path: string, params?: Record<string, string>): Promise<GraphResult>;
  /** Only `{id}/messages` (with a message body), `{id}/subscribed_apps` (no body) and
   *  `{id}/smb_app_data` (exactly `{ messaging_product: 'whatsapp', sync_type }`). */
  post(path: string, body?: Record<string, unknown>): Promise<GraphResult>;
  /** GET /debug_token for the connection token, authenticated as the app. */
  debugToken(): Promise<GraphResult>;
  /** saas-2.7, read-only: GET the app's general webhook subscription, as the app. */
  appSubscriptions(): Promise<GraphResult>;
}

const ID_PATH_RE = /^[0-9]{1,80}(\/[a-z_]{1,40})?$/;
const POST_PATH_RE = /^[0-9]{1,80}\/(messages|subscribed_apps|smb_app_data)$/;
const SYNC_TYPES = new Set(['smb_app_state_sync', 'history']);

/** The only body a sync request may carry. */
function isSyncBody(body: Record<string, unknown> | undefined): boolean {
  return !!body && Object.keys(body).sort().join(',') === 'messaging_product,sync_type'
    && body.messaging_product === 'whatsapp' && typeof body.sync_type === 'string' && SYNC_TYPES.has(body.sync_type);
}
const PARAM_KEY_RE = /^[a-z_]{1,40}$/;
const FORBIDDEN_BODY_KEY = /callback|override|webhook|verify_token/i;
export const GRAPH_TIMEOUT_MS = 15_000;

const asObject = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

function bodyHasForbiddenKey(v: unknown): boolean {
  if (Array.isArray(v)) return v.some(bodyHasForbiddenKey);
  if (v && typeof v === 'object') return Object.entries(v).some(([k, x]) => FORBIDDEN_BODY_KEY.test(k) || bodyHasForbiddenKey(x));
  return false;
}

/** One Graph response → GraphResult (shared with the signup writes, src/connections/signupGraph.ts). */
export async function readGraphResponse(response: Response): Promise<GraphResult> {
  let body: Record<string, unknown> = {};
  try {
    body = asObject(await response.json());
  } catch {
    /* unreadable body: decided below */
  }
  if (response.ok && !body.error) return { ok: true, body };
  const e = asObject(body.error);
  if (!body.error && response.status >= 500) return { ok: false, kind: 'network' };
  return {
    ok: false,
    kind: 'graph',
    status: response.status,
    code: typeof e.code === 'number' ? e.code : null,
    subcode: typeof e.error_subcode === 'number' ? e.error_subcode : null,
  };
}

/** Refusals that never reach the network (programming errors, not Meta answers). */
export class GraphUsageError extends Error {}

export function createConnectionGraph(input: {
  config: MetaBaseConfiguration;
  token: string;
  /** The connection's phone-number id: the staging egress rule is decided on it. */
  phoneNumberId: string;
  fetcher?: typeof fetch;
}): ConnectionGraph {
  const { config, token, phoneNumberId, fetcher } = input;
  const base = `https://graph.facebook.com/${config.graphVersion}/`;

  async function send(url: URL, init: RequestInit): Promise<GraphResult> {
    let response: Response;
    try {
      response = await fetchForWhatsappConnection(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(GRAPH_TIMEOUT_MS) }, phoneNumberId, fetcher);
    } catch (err) {
      return err instanceof EgressBlockedError ? { ok: false, kind: 'blocked' } : { ok: false, kind: 'network' };
    }
    return readGraphResponse(response);
  }

  function idUrl(path: string, params: Record<string, string> = {}): URL {
    if (!ID_PATH_RE.test(path)) throw new GraphUsageError('Invalid Graph path');
    const url = new URL(path, base);
    for (const [k, v] of Object.entries(params)) {
      if (!PARAM_KEY_RE.test(k) || k === 'access_token' || k === 'appsecret_proof') throw new GraphUsageError('Invalid Graph parameter');
      url.searchParams.set(k, v);
    }
    url.searchParams.set('appsecret_proof', appSecretProof(config.appSecret, token));
    return url;
  }

  return {
    get(path, params) {
      return send(idUrl(path, params), { method: 'GET', headers: { Authorization: `Bearer ${token}` } });
    },
    post(path, body) {
      if (!POST_PATH_RE.test(path)) throw new GraphUsageError('This Graph POST is not allowed for a connection');
      if (path.endsWith('/subscribed_apps') && body !== undefined) throw new GraphUsageError('Subscribing the app takes no parameters');
      if (path.endsWith('/messages') && (!body || bodyHasForbiddenKey(body))) throw new GraphUsageError('Invalid message body');
      if (path.endsWith('/smb_app_data') && !isSyncBody(body)) throw new GraphUsageError('Invalid sync request body');
      return send(idUrl(path), {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
    },
    debugToken() {
      const appToken = `${config.appId}|${config.appSecret}`;
      const url = new URL('debug_token', base);
      url.searchParams.set('input_token', token);
      url.searchParams.set('appsecret_proof', appSecretProof(config.appSecret, appToken));
      return send(url, { method: 'GET', headers: { Authorization: `Bearer ${appToken}` } });
    },
    appSubscriptions() {
      const appToken = `${config.appId}|${config.appSecret}`;
      const url = new URL(`${config.appId}/subscriptions`, base);
      url.searchParams.set('appsecret_proof', appSecretProof(config.appSecret, appToken));
      return send(url, { method: 'GET', headers: { Authorization: `Bearer ${appToken}` } });
    },
  };
}
