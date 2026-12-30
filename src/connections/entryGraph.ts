import { EgressBlockedError, fetchForWhatsappConnection } from '../egress.js';
import { appSecretProof, type MetaBaseConfiguration } from '../inboxChannels/meta.js';
import { isOwnEntryUrl } from '../ops/publicUrl.js';
import { GRAPH_TIMEOUT_MS, readGraphResponse, type GraphResult } from './graph.js';

/**
 * saas-C2-4 — THE ONLY code that moves a connected number's message ENTRY (Meta's per-number
 * webhook override, design saas-1 §5.2). Two writes, both for the connection's OWN number:
 *  - `setNumberOverride`: POST /{phone} with webhook_configuration.override_callback_uri = THIS
 *    environment's native entry (isOwnEntryUrl: never another host, never another path) and the
 *    verify token. «Mover entrada a MAI» and «Restaurar entrada».
 *  - `removeNumberOverride`: POST /{phone} with an empty override_callback_uri (Meta's way to remove
 *    it). «Devolver entrada a n8n».
 * Never the account level (/{waba}/subscribed_apps) and never the app's general webhook
 * (/{app}/subscriptions): those stay as they are. Same rules as graph.ts: appsecret_proof, the token
 * only in the header, the staging egress rule by phone-number id, one attempt, 15 s, nothing logged.
 * A guard test (test/unit/whatsappConnectionEntry.test.ts) fails if anything but the orchestrator
 * (src/connections/entry.ts) imports this file.
 */

export interface EntryGraph {
  setNumberOverride(callbackUri: string, verifyToken: string): Promise<GraphResult>;
  removeNumberOverride(): Promise<GraphResult>;
}

export class EntryGraphUsageError extends Error {}

const ID_RE = /^[0-9]{1,80}$/;

export function createEntryGraph(input: {
  config: MetaBaseConfiguration;
  token: string;
  /** The connection's own number: the only path ever written, and the staging egress rule. */
  phoneNumberId: string;
  fetcher?: typeof fetch;
  env?: Record<string, string | undefined>;
}): EntryGraph {
  const { config, token, phoneNumberId, fetcher } = input;
  if (!ID_RE.test(phoneNumberId)) throw new EntryGraphUsageError('Invalid number id');
  if (!token) throw new EntryGraphUsageError('No token');
  const base = `https://graph.facebook.com/${config.graphVersion}/`;

  async function write(body: { webhook_configuration: Record<string, string> }): Promise<GraphResult> {
    const url = new URL(phoneNumberId, base);
    url.searchParams.set('appsecret_proof', appSecretProof(config.appSecret, token));
    let response: Response;
    try {
      response = await fetchForWhatsappConnection(url, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(GRAPH_TIMEOUT_MS),
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      }, phoneNumberId, fetcher);
    } catch (err) {
      return err instanceof EgressBlockedError ? { ok: false, kind: 'blocked' } : { ok: false, kind: 'network' };
    }
    return readGraphResponse(response);
  }

  return {
    setNumberOverride(callbackUri, verifyToken) {
      if (!isOwnEntryUrl(callbackUri, input.env ?? process.env) || callbackUri.length > 200) throw new EntryGraphUsageError('Only this environment\'s own entry');
      if (!verifyToken) throw new EntryGraphUsageError('No verify token');
      return write({ webhook_configuration: { override_callback_uri: callbackUri, verify_token: verifyToken } });
    },
    removeNumberOverride() {
      return write({ webhook_configuration: { override_callback_uri: '' } });
    },
  };
}
