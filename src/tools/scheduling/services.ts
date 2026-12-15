import { toolOk, type ToolOutcome, type ToolScope } from "../outcome.js";
import { resolveOwnedSite, schedulingFailure } from "./common.js";
import { priceLabelCOP } from "../lib/money.js";
import { listBookableServicesForSite } from "../../db/repositories/scheduling/services.js";

/**
 * ver_servicios — services enabled at a site OWNED BY the scope's client (GET
 * /api/scheduling/v1/services). A foreign/unknown/invalid site_id → the generic refusal (never lists
 * another client's services).
 *
 * FEATURED (E-2): each service carries `featured`, and featured services come FIRST. `featured=true`
 * narrows to only the featured ones — EXCEPT when the client has marked none, where it falls back to
 * the FULL list rather than an empty one, so an agent is never left with nothing to offer.
 */
export interface ServicesInput {
  site_id: string | null;
  featured?: string | null;
}

export async function servicesTool(scope: ToolScope, input: ServicesInput): Promise<ToolOutcome> {
  const siteId = input.site_id;
  if (!siteId) return schedulingFailure("bad_request", "invalid_request", "site_id is required.");
  const featuredOnly = input.featured === "true";
  // requireActive: the service catalogue is for BOOKING at this site; a deactivated site
  // returns site_inactive, not a misleading site_not_found.
  const owned = await resolveOwnedSite(scope, siteId, { requireActive: true });
  if (!owned.ok) return owned;
  // Only what a bookable professional can perform (the public page's rule) — the bot never
  // offers a service it then cannot find a slot for. Already featured-first.
  const all = await listBookableServicesForSite(scope.tenantId, owned.site.id);
  const featured = all.filter((s) => s.featured);
  // Empty-fallback: featured=true with NONE configured → the full list, never an empty offer.
  const chosen = featuredOnly && featured.length > 0 ? featured : all;
  return toolOk({
    services: chosen.map((s) => ({
      id: s.id,
      name: s.name,
      description: s.description,
      duration_min: s.effective_duration_min,
      price: s.effective_price,
      // E-4 additive: a canonical Colombian money label so an agent quotes it consistently.
      price_label: priceLabelCOP(s.effective_price),
      buffer_before_min: s.buffer_before_min,
      buffer_after_min: s.buffer_after_min,
      featured: s.featured,
    })),
  });
}
