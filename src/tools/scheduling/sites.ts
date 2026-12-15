import { listSites, type SiteRow } from '../../db/repositories/scheduling/sites.js';
import { loadExplainExceptions } from '../../db/repositories/scheduling/availabilityData.js';
import { DEFAULT_LABEL_LOCALE } from '../lib/localTime.js';
import { projectSiteClosures, SITE_CLOSURE_WINDOW_DAYS, type SiteClosure } from '../lib/siteClosures.js';
import { hoursLines } from '../lib/siteHours.js';

/**
 * saas-3.3 — the client's active sites with what an assistant needs to answer «¿a qué hora abren?»
 * from the agenda: the weekly hours as the booking page shows them and the whole-site closures of the
 * next SITE_CLOSURE_WINDOW_DAYS days (public reason only). ONE function for GET
 * /api/scheduling/v1/sites (what n8n's «Datos de la sede» reads today) and for the engine's prompt
 * assembly (src/agentProfile/businessData.ts), so both read the same hours and closures.
 */
export interface AssistantSite {
  row: SiteRow;
  hours: Array<{ days: string; hours: string }>;
  upcoming_closures: SiteClosure[];
}

export async function listAssistantSites(params: { tenantId: string; clientId: string; now: Date }): Promise<{
  sites: AssistantSite[];
  closures_window_days: number;
}> {
  const rows = await listSites(params.tenantId, { clientId: params.clientId });
  const to = new Date(params.now.getTime() + SITE_CLOSURE_WINDOW_DAYS * 86_400_000);
  const sites = await Promise.all(
    rows.map(async (row) => {
      const exc = await loadExplainExceptions({ tenantId: params.tenantId, siteId: row.id, from: params.now, to, staffIds: [] });
      return {
        row,
        hours: hoursLines(row.opening_hours),
        upcoming_closures: projectSiteClosures(exc.site, row.timezone, params.now, DEFAULT_LABEL_LOCALE),
      };
    }),
  );
  return { sites, closures_window_days: SITE_CLOSURE_WINDOW_DAYS };
}
