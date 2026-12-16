import { decrypt } from '../crypto.js';
import { listCatalogCandidateAccounts, type CatalogCandidateAccount } from '../db/repositories/inboxChannels.js';
import { getCatalogState, getConnection, getConnectionSecret, type CatalogStateRow, type ConnectionRow } from '../db/repositories/whatsappMeta.js';
import { getChannelCatalogCredentials } from '../inboxChannels/credentials.js';
import { readMetaConfiguration } from '../inboxChannels/meta.js';
import { logger } from '../logger.js';
import type { MetaCredentials } from './client.js';

/**
 * saas-4A-3 — WHERE THE AUTOMATIONS' TEMPLATE CATALOG IS READ FROM. The one rule (every reader of the
 * catalog — the WhatsApp step, trigger validation, auto-link, «Necesita revisión», the send-time note,
 * the daily sweep — goes through resolveCatalogSource):
 *
 *   1. the client's WhatsApp CONNECTION (saas-2.4) when one may read the catalog
 *      (getChannelCatalogCredentials' rule) and all such connections share ONE WhatsApp Business
 *      Account (WABA) — AND, if a WA-1 Integraciones token exists, it is for that SAME WABA;
 *   2. otherwise the WA-1 Integraciones token, as before (Gallery in production today);
 *   3. otherwise nothing («Conecta WhatsApp…»).
 *
 * Why the WABA must match: triggers store Meta's template id, which only exists inside one WABA. A
 * connection on another WABA would turn every linked trigger into «se eliminó». So the WA-1 token
 * keeps being used, and the page says why (`wabaMismatch`).
 *
 * Read-only. The cache (`whatsapp_meta_templates`) is one per client whichever source fills it.
 */

export type CatalogSource =
  | { kind: 'integration'; connection: ConnectionRow; wabaMismatch: boolean }
  | { kind: 'connection'; account: CatalogCandidateAccount; state: CatalogStateRow | null }
  | { kind: 'none' };

export async function resolveCatalogSource(tenantId: string, clientId: string): Promise<CatalogSource> {
  const [wa1, candidates] = await Promise.all([getConnection(tenantId, clientId), readMetaConfiguration() ? listCatalogCandidateAccounts(tenantId, clientId) : Promise.resolve([])]);
  const wabas = new Set(candidates.map((a) => a.waba_id));
  if (wabas.size > 1) logger.warn({ clientId, wabas: wabas.size }, 'meta templates: connections on more than one WABA; the catalog is not read through them');
  const account = wabas.size === 1 ? candidates[0] : null;
  if (account && (!wa1 || wa1.waba_id === account.waba_id)) {
    return { kind: 'connection', account, state: await getCatalogState(tenantId, clientId) };
  }
  if (wa1) {
    const wabaMismatch = Boolean(account);
    if (wabaMismatch) logger.warn({ clientId }, 'meta templates: the WhatsApp connection is on another WABA; the Integraciones token is still used');
    return { kind: 'integration', connection: wa1, wabaMismatch };
  }
  return { kind: 'none' };
}

/** The status every reader gates on (an invalid source = ONE banner, no per-trigger reasons). */
export function sourceStatus(source: CatalogSource): ConnectionRow['status'] | null {
  if (source.kind === 'integration') return source.connection.status;
  if (source.kind === 'connection') return source.state?.status ?? 'unchecked';
  return null;
}

export function sourceFetchedAt(source: CatalogSource): Date | null {
  if (source.kind === 'integration') return source.connection.templates_fetched_at;
  if (source.kind === 'connection') return source.state?.templates_fetched_at ?? null;
  return null;
}

/** The credentials to read the catalog with. Server/worker only; the token never leaves this call's caller. */
export async function sourceCredentials(tenantId: string, clientId: string, source: CatalogSource): Promise<(MetaCredentials & { wabaId: string }) | null> {
  if (source.kind === 'integration') {
    const s = await getConnectionSecret(tenantId, clientId);
    return s ? { accessToken: decrypt(s.access_token_encrypted), graphApiVersion: s.graph_api_version, wabaId: s.waba_id } : null;
  }
  if (source.kind === 'connection') {
    const c = await getChannelCatalogCredentials(tenantId, clientId, source.account.id);
    const config = readMetaConfiguration();
    if (!c || !config || c.wabaId !== source.account.waba_id) return null;
    return { accessToken: c.accessToken, graphApiVersion: c.graphVersion, appSecret: config.appSecret, connectionPhoneId: c.phoneNumberId, wabaId: c.wabaId };
  }
  return null;
}
