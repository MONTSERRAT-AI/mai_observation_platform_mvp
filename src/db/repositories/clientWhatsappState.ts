import { query } from '../client.js';

/**
 * saas-C1 — one word per business for the agency home: the state of its WhatsApp connection on
 * MAI's own connection rows (inbox_channel_accounts, kind whatsapp). Counts nothing else and reads
 * no token. A business without a row is 'not_connected'.
 *   connected      at least one connected number;
 *   attention      none connected, one needs attention (or its verification is pending);
 *   in_progress    none of the above, one is being set up (the «Conectar WhatsApp» signup);
 *   not_connected  no row, or only never-connected / disconnected ones.
 */
export type ClientWhatsappState = 'connected' | 'attention' | 'in_progress' | 'not_connected';

export async function listClientWhatsappStates(tenantId: string): Promise<Map<string, ClientWhatsappState>> {
  const r = await query<{ client_id: string; connected: boolean; attention: boolean; in_progress: boolean }>(
    `SELECT client_id,
            bool_or(state = 'connected') AS connected,
            bool_or(state IN ('attention', 'verification_pending')) AS attention,
            bool_or(state = 'configuring') AS in_progress
       FROM inbox_channel_accounts
      WHERE tenant_id = $1 AND kind = 'whatsapp'
      GROUP BY client_id`,
    [tenantId],
  );
  const out = new Map<string, ClientWhatsappState>();
  for (const row of r.rows) {
    out.set(row.client_id, row.connected ? 'connected' : row.attention ? 'attention' : row.in_progress ? 'in_progress' : 'not_connected');
  }
  return out;
}
