import { query, firstRowOrThrow } from '../../client.js';
import type { SchedulingConfig, WeeklyHours } from '../../../scheduling/types.js';

/**
 * Sites repository — physical locations, each with an IANA timezone, weekly
 * opening hours, and scheduling_config. Tenant-scoped. slug is globally unique so
 * the public /book/{slug} page resolves without a tenant in the URL.
 */

export interface SiteRow {
  id: string;
  tenant_id: string;
  client_id: string;
  slug: string;
  name: string;
  address: string | null;
  timezone: string;
  opening_hours: WeeklyHours;
  scheduling_config: SchedulingConfig;
  active: boolean;
  /** Public contact for the booking page (migration 1804): E.164 WhatsApp, https Maps. */
  public_whatsapp: string | null;
  public_maps_url: string | null;
  created_at: Date;
  updated_at: Date;
}

export async function listSites(
  tenantId: string,
  opts: { includeInactive?: boolean; clientId?: string | null } = {},
): Promise<SiteRow[]> {
  const params: unknown[] = [tenantId];
  const where = ['tenant_id = $1'];
  if (opts.clientId) {
    params.push(opts.clientId);
    where.push(`client_id = $${params.length}`);
  }
  if (!opts.includeInactive) where.push('active = true');
  const r = await query<SiteRow>(`SELECT * FROM sites WHERE ${where.join(' AND ')} ORDER BY name`, params);
  return r.rows;
}

export async function getSiteById(tenantId: string, id: string): Promise<SiteRow | null> {
  const r = await query<SiteRow>(`SELECT * FROM sites WHERE id = $1 AND tenant_id = $2`, [id, tenantId]);
  return r.rows[0] ?? null;
}

/**
 * THE public booking resolver — the single gate for /book/{slug} and every public
 * /api/booking/{slug}/* endpoint. In ONE parameterized query it returns the site
 * ONLY when ALL hold:
 *   - a site with this EXACT slug is active;
 *   - its client is in the same tenant AND is NOT the default ("Unassigned")
 *     client (the default can never host public booking, even if a client_modules
 *     row exists for it);
 *   - that client has the `scheduling` module ENABLED (a client_modules row for
 *     the same tenant+client, module_key='scheduling', enabled=true).
 *
 * Unknown slug, inactive site, default client, or an absent/disabled scheduling
 * module ALL return null — indistinguishably — so no public surface can leak which
 * condition failed (they all map it to the same generic 404). Re-enabling the
 * module makes the same site resolve again with its existing data (nothing is
 * deleted by disabling).
 *
 * RETIRED ADDRESSES (migration 1850900000000): a slug the site used before resolves to the
 * same site, under the same gate. The returned row carries the CURRENT slug, so a caller that
 * got `site.slug !== slug` knows the address moved (the page answers 308 to the current one;
 * the booking API keeps serving a page already open on the old address).
 */
export async function getPublicBookingSiteBySlug(slug: string): Promise<SiteRow | null> {
  const r = await query<SiteRow>(
    `SELECT si.*
       FROM sites si
       JOIN clients c
         ON c.id = si.client_id AND c.tenant_id = si.tenant_id AND c.is_default = false
       JOIN client_modules cm
         ON cm.tenant_id = si.tenant_id AND cm.client_id = si.client_id
        AND cm.module_key = 'scheduling' AND cm.enabled = true
      WHERE si.active = true
        AND (si.slug = $1 OR si.id = (SELECT h.site_id FROM site_slug_history h WHERE h.slug = $1))
      ORDER BY (si.slug = $1) DESC
      LIMIT 1`,
    [slug],
  );
  return r.rows[0] ?? null;
}

/** The site's previous addresses, newest first (they all still redirect to it). */
export async function listRetiredSlugs(tenantId: string, siteId: string): Promise<{ slug: string; retired_at: Date }[]> {
  const r = await query<{ slug: string; retired_at: Date }>(
    `SELECT slug, retired_at FROM site_slug_history WHERE tenant_id = $1 AND site_id = $2 ORDER BY retired_at DESC, slug`,
    [tenantId, siteId],
  );
  return r.rows;
}

export type RenameSlugResult = { ok: true; site: SiteRow; changed: boolean } | { ok: false; reason: 'not_found' | 'taken' };

/**
 * Change a site's booking address. The database keeps the old one working (sites_slug_retire)
 * and refuses an address that another site uses now or used before (sites.slug UNIQUE +
 * sites_slug_guard). Scoped by tenant AND client. The caller has validated the format.
 */
export async function renameSiteSlug(tenantId: string, clientId: string, siteId: string, slug: string): Promise<RenameSlugResult> {
  try {
    const r = await query<SiteRow & { changed: boolean }>(
      `WITH cur AS (SELECT slug FROM sites WHERE id = $1 AND tenant_id = $2 AND client_id = $3)
       UPDATE sites s SET slug = $4, updated_at = CASE WHEN s.slug = $4 THEN s.updated_at ELSE now() END
         FROM cur
        WHERE s.id = $1 AND s.tenant_id = $2 AND s.client_id = $3
       RETURNING s.*, (cur.slug <> $4) AS changed`,
      [siteId, tenantId, clientId, slug],
    );
    const row = r.rows[0];
    if (!row) return { ok: false, reason: 'not_found' };
    const { changed, ...site } = row;
    return { ok: true, site: site as SiteRow, changed };
  } catch (err) {
    if ((err as { code?: string }).code === '23505') return { ok: false, reason: 'taken' };
    throw err;
  }
}

export interface CreateSiteInput {
  tenantId: string;
  clientId: string;
  slug: string;
  name: string;
  address?: string | null;
  timezone: string;
  openingHours: WeeklyHours;
  schedulingConfig: SchedulingConfig;
}

export async function createSite(input: CreateSiteInput): Promise<SiteRow> {
  // The composite FK guarantees the client belongs to the tenant, but validate up
  // front for a clean error rather than an FK violation.
  const r = await query<SiteRow>(
    `INSERT INTO sites (tenant_id, client_id, slug, name, address, timezone, opening_hours, scheduling_config)
       SELECT $1, $2, $3, $4, $5, $6, $7, $8
        WHERE EXISTS (SELECT 1 FROM clients WHERE id = $2 AND tenant_id = $1)
     RETURNING *`,
    [
      input.tenantId,
      input.clientId,
      input.slug,
      input.name,
      input.address ?? null,
      input.timezone,
      JSON.stringify(input.openingHours),
      JSON.stringify(input.schedulingConfig),
    ],
  );
  if (!r.rows[0]) throw new Error('createSite: client not found for tenant');
  return firstRowOrThrow(r, 'createSite');
}

export interface UpdateSiteInput {
  slug?: string;
  name?: string;
  address?: string | null;
  timezone?: string;
  openingHours?: WeeklyHours;
  schedulingConfig?: SchedulingConfig;
  active?: boolean;
  publicWhatsapp?: string | null;
  publicMapsUrl?: string | null;
}

export async function updateSite(tenantId: string, id: string, patch: UpdateSiteInput): Promise<SiteRow | null> {
  const sets: string[] = [];
  const params: unknown[] = [id, tenantId];
  const add = (col: string, val: unknown) => {
    params.push(val);
    sets.push(`${col} = $${params.length}`);
  };
  if (patch.slug !== undefined) add('slug', patch.slug);
  if (patch.name !== undefined) add('name', patch.name);
  if (patch.address !== undefined) add('address', patch.address);
  if (patch.timezone !== undefined) add('timezone', patch.timezone);
  if (patch.openingHours !== undefined) add('opening_hours', JSON.stringify(patch.openingHours));
  if (patch.schedulingConfig !== undefined) add('scheduling_config', JSON.stringify(patch.schedulingConfig));
  if (patch.active !== undefined) add('active', patch.active);
  if (patch.publicWhatsapp !== undefined) add('public_whatsapp', patch.publicWhatsapp);
  if (patch.publicMapsUrl !== undefined) add('public_maps_url', patch.publicMapsUrl);
  if (sets.length === 0) return getSiteById(tenantId, id);
  sets.push('updated_at = now()');
  const r = await query<SiteRow>(
    `UPDATE sites SET ${sets.join(', ')} WHERE id = $1 AND tenant_id = $2 RETURNING *`,
    params,
  );
  return r.rows[0] ?? null;
}

/** Soft-delete: sites are deactivated, never physically removed (they anchor
 * appointment history). Returns true if a site was deactivated. */
export async function deactivateSite(tenantId: string, id: string): Promise<boolean> {
  const r = await query(
    `UPDATE sites SET active = false, updated_at = now() WHERE id = $1 AND tenant_id = $2 AND active = true`,
    [id, tenantId],
  );
  return (r.rowCount ?? 0) > 0;
}

/** The inverse of deactivateSite — a deactivation is a forward-looking switch, never a
 * one-way door. Restores normal behavior (availability, new bookings) with no data
 * migration. Returns true if a site was reactivated (false if not found / already active). */
export async function reactivateSite(tenantId: string, id: string): Promise<boolean> {
  const r = await query(
    `UPDATE sites SET active = true, updated_at = now() WHERE id = $1 AND tenant_id = $2 AND active = false`,
    [id, tenantId],
  );
  return (r.rowCount ?? 0) > 0;
}
