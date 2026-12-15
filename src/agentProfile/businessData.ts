import { query } from '../db/client.js';
import { listAssistantSites } from '../tools/scheduling/sites.js';
import type { BusinessSnapshot } from './business.js';

/**
 * saas-3.3 — the «datos del negocio» layer, read live from MAI on every turn (design saas-1 §8.0):
 * the client's name and its active sites with weekly hours and upcoming closures, through the same
 * function GET /api/scheduling/v1/sites uses (what n8n reads today). Tenant and client always come
 * from the caller (the engine resolves them from the conversation), never from the customer.
 *
 * The site is the conversation's site when it has one and it is active; otherwise, with one active
 * site, that site (§8.1). With several and none chosen, siteId is null (core@1 refuses several sites).
 */
export async function loadBusinessSnapshot(params: {
  tenantId: string;
  clientId: string;
  conversationSiteId?: string | null;
  now: Date;
}): Promise<BusinessSnapshot | null> {
  const client = await query<{ name: string }>(`SELECT name FROM clients WHERE id = $1 AND tenant_id = $2`, [params.clientId, params.tenantId]);
  if (!client.rows[0]) return null;
  const { sites, closures_window_days } = await listAssistantSites({ tenantId: params.tenantId, clientId: params.clientId, now: params.now });
  const chosen =
    sites.find((s) => s.row.id === params.conversationSiteId) ?? (sites.length === 1 ? sites[0] : null);
  return {
    clientName: client.rows[0].name,
    siteId: chosen?.row.id ?? null,
    siteAddress: chosen?.row.address ?? null,
    timeZone: chosen?.row.timezone ?? sites[0]?.row.timezone ?? 'America/Bogota',
    activeSites: sites.length,
    sites: {
      sites: sites.map((s) => ({
        id: s.row.id,
        name: s.row.name,
        address: s.row.address,
        timezone: s.row.timezone,
        hours: s.hours,
        upcoming_closures: s.upcoming_closures,
      })),
      closures_window_days,
    },
  };
}
