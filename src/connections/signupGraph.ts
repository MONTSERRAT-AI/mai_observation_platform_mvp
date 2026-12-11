import { EgressBlockedError, fetchForWhatsappConnection } from '../egress.js';
import { appSecretProof, type MetaBaseConfiguration } from '../inboxChannels/meta.js';
import { GRAPH_TIMEOUT_MS, readGraphResponse, type GraphResult } from './graph.js';

/**
 * saas-ES — THE ONLY code that WRITES Meta's setup for a WhatsApp account. Everything else in MAI
 * (graph.ts: checks, health, test send, the watcher) can only read, send a test message, or subscribe
 * the app without parameters. A guard test (test/unit/whatsappSignupFinish.test.ts) fails if any other
 * file names `override_callback_uri`, `/register` or a DELETE of `subscribed_apps`, and if anything but
 * the signup orchestrator (src/connections/signupFinish.ts) imports this file.
 *
 * Four writes, each for ONE account or number chosen in Meta's window by the business itself:
 *  - `exchangeCode`: the one-time code → the business's token (server only; 5 minutes).
 *  - `subscribeWithRoute`: POST /{waba}/subscribed_apps with `override_callback_uri` = THIS
 *    environment's MAI entry and the verify token — subscribes the app and routes the account at once
 *    when Meta allows it (Meta documents "subscribe first", so the orchestrator falls back to a plain
 *    subscribe + this call). Never the app's general webhook: there is no call to /{app}/subscriptions.
 *  - `unsubscribe`: DELETE /{waba}/subscribed_apps — only when Meta did not confirm the route
 *    (operator, 2026-12-11), for the NEW business's account.
 *  - `registerNumber`: POST /{phone}/register with the PIN — the LAST write, after the route is
 *    confirmed, because an unregistered number cannot receive a message.
 * Same rules as graph.ts: appsecret_proof on every call, the token only in the header (the code only
 * in the form body), the staging egress rule by phone-number id, one attempt, 15 s, nothing logged.
 */

export interface SignupGraph {
  exchangeCode(code: string): Promise<{ ok: true; token: string } | { ok: false; kind: 'rejected' | 'blocked' | 'network' }>;
  subscribeWithRoute(wabaId: string, callbackUri: string, verifyToken: string): Promise<GraphResult>;
  unsubscribe(wabaId: string): Promise<GraphResult>;
  registerNumber(phoneNumberId: string, pin: string): Promise<GraphResult>;
}

const ID_RE = /^[0-9]{1,80}$/;
const PIN_RE = /^[0-9]{6}$/;

export class SignupGraphUsageError extends Error {}

export function createSignupGraph(input: {
  config: MetaBaseConfiguration;
  /** The number chosen in Meta's window: the staging egress rule is decided on it. */
  phoneNumberId: string;
  /** The business's token once exchanged (not needed for `exchangeCode`). */
  token?: string;
  fetcher?: typeof fetch;
}): SignupGraph {
  const { config, phoneNumberId, fetcher } = input;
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

  function authed(path: string, method: 'POST' | 'DELETE', body?: Record<string, unknown>): Promise<GraphResult> {
    const token = input.token;
    if (!token) throw new SignupGraphUsageError('No token yet');
    const url = new URL(path, base);
    url.searchParams.set('appsecret_proof', appSecretProof(config.appSecret, token));
    return send(url, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
  }

  return {
    async exchangeCode(code) {
      if (typeof code !== 'string' || !code || code.length > 4096) throw new SignupGraphUsageError('Invalid code');
      const r = await send(new URL('oauth/access_token', base), {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ client_id: config.appId, client_secret: config.appSecret, code }).toString(),
      });
      if (r.ok) {
        const t = r.body.access_token;
        return typeof t === 'string' && /^\S{20,2048}$/.test(t) ? { ok: true, token: t } : { ok: false, kind: 'rejected' };
      }
      return { ok: false, kind: r.kind === 'graph' ? 'rejected' : r.kind };
    },
    subscribeWithRoute(wabaId, callbackUri, verifyToken) {
      if (!ID_RE.test(wabaId)) throw new SignupGraphUsageError('Invalid account id');
      let u: URL;
      try { u = new URL(callbackUri); } catch { throw new SignupGraphUsageError('Invalid callback'); }
      if (u.protocol !== 'https:' || callbackUri.length > 200 || !verifyToken) throw new SignupGraphUsageError('Invalid callback');
      return authed(`${wabaId}/subscribed_apps`, 'POST', { override_callback_uri: callbackUri, verify_token: verifyToken });
    },
    unsubscribe(wabaId) {
      if (!ID_RE.test(wabaId)) throw new SignupGraphUsageError('Invalid account id');
      return authed(`${wabaId}/subscribed_apps`, 'DELETE');
    },
    registerNumber(phone, pin) {
      if (!ID_RE.test(phone) || phone !== phoneNumberId) throw new SignupGraphUsageError('Only the chosen number');
      if (!PIN_RE.test(pin)) throw new SignupGraphUsageError('Invalid PIN');
      return authed(`${phone}/register`, 'POST', { messaging_product: 'whatsapp', pin });
    },
  };
}
