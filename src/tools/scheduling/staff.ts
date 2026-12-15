import { toolOk, type ToolOutcome, type ToolScope } from "../outcome.js";
import { resolveOwnedSite, schedulingFailure } from "./common.js";
import { resolveServiceParam } from "./params.js";
import { listStaff, listStaffForService } from "../../db/repositories/scheduling/staff.js";
import { normalizeName } from "../../scheduling/nameMatch.js";

/**
 * ver_barberos — active staff at a site OWNED BY the scope's client (GET /api/scheduling/v1/staff).
 * When a service is given (by `service_id` UUID or `service` NAME), only staff who can perform it.
 *
 * `bookable=true` (optional) drops staff who hold no chair (takes_bookings = false, e.g. the front
 * desk) on BOTH paths. Absent → exactly as before. Any other value → invalid_request.
 *
 * Each item carries only public, non-PII fields: id, name, site_id, and the published
 * `public_title` / `public_bio` (null when empty). Ordered by name, case- and accent-insensitive,
 * identically on both paths.
 */
export interface StaffInput {
  site_id: string | null;
  service_id?: string | null;
  service?: string | null;
  bookable?: string | null;
}

const orNull = (v: string | null): string | null => (v && v.trim() !== "" ? v : null);

export async function staffTool(scope: ToolScope, input: StaffInput): Promise<ToolOutcome> {
  const siteId = input.site_id;
  const serviceIdParam = input.service_id ?? null;
  const serviceName = input.service ?? null;
  const bookableParam = input.bookable ?? null;
  if (!siteId) return schedulingFailure("bad_request", "invalid_request", "site_id is required.");
  // Optional bot filter. Only the literal "true" enables it; absent keeps today's behavior;
  // anything else is a client mistake, rejected with the standard shape.
  if (bookableParam !== null && bookableParam !== "true") {
    return schedulingFailure("bad_request", "invalid_request", "bookable must be 'true' when provided.");
  }
  const bookableOnly = bookableParam === "true";

  // requireActive: this lists bookable staff at a site; a deactivated site → site_inactive.
  const owned = await resolveOwnedSite(scope, siteId, { requireActive: true });
  if (!owned.ok) return owned;

  let rows;
  if (serviceIdParam || serviceName) {
    // service_id (UUID) or service (NAME) → the specific invalid/not-found/ambiguous errors.
    const svc = await resolveServiceParam(scope, owned.site.id, serviceIdParam, serviceName);
    if (!svc.ok) return svc;
    // listStaffForService already returns only staff with takes_bookings = true, so bookable=true
    // is already satisfied on this path; without it, the result is unchanged (service-qualified).
    rows = await listStaffForService(scope.tenantId, owned.site.id, svc.value);
  } else {
    rows = await listStaff(scope.tenantId, { siteId: owned.site.id, clientId: scope.clientId, bookableOnly });
  }

  // ONE order for the bot: by name, case- and accent-insensitive (normalizeName), with id as a
  // deterministic tiebreak — identical regardless of which path produced the rows.
  const staff = rows
    .map((s) => ({
      id: s.id,
      name: s.name,
      site_id: s.site_id,
      public_title: orNull(s.public_title),
      public_bio: orNull(s.public_bio),
    }))
    .sort((a, b) => {
      const byName = normalizeName(a.name).localeCompare(normalizeName(b.name));
      return byName !== 0 ? byName : a.id.localeCompare(b.id);
    });

  return toolOk({ staff });
}
