import type { SitesPayload } from './dynamic.js';

/**
 * saas-3.3 — the «datos del negocio» layer as the assembly sees it: what MAI already stores, read
 * live on every turn (design saas-1 §8.0, §8.3). Built by loadBusinessSnapshot (businessData.ts) in
 * the engine, or from a stored n8n execution by the golden test.
 */
export interface BusinessSnapshot {
  /** clients.name — «Gallery». */
  clientName: string;
  /** The conversation's site (with one active site, that one). */
  siteId: string | null;
  /** sites.address of that site. */
  siteAddress: string | null;
  /** sites.timezone of that site. */
  timeZone: string;
  /** How many active sites the client has. */
  activeSites: number;
  /** GET /api/scheduling/v1/sites as the bot reads it (weekly hours, upcoming closures). */
  sites: SitesPayload;
}
