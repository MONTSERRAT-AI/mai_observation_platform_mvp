/**
 * The public booking link of a site, as shown in Configuración de agenda → "Enlace de
 * reservas". Pure so it is unit-testable; the card (components/scheduling/
 * BookingLinkCard.tsx) prefixes the browser's CURRENT origin — never a hard-coded host.
 */

export type BookingLinkStatus = "available" | "site_inactive" | "scheduling_disabled";

/** Mirrors the public gate: the page answers only while the client's scheduling module
 * is on AND the site is active. */
export function bookingLinkStatus(input: { siteActive: boolean; schedulingEnabled: boolean }): BookingLinkStatus {
  if (!input.schedulingEnabled) return "scheduling_disabled";
  if (!input.siteActive) return "site_inactive";
  return "available";
}

export function bookingPath(slug: string): string {
  return `/book/${encodeURIComponent(slug)}`;
}

/** Where an OLD address of a page redirects: the current path + the same query string. */
export function movedBookingHref(slug: string, query: Record<string, string | string[] | undefined> = {}): string {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) {
    if (Array.isArray(v)) for (const x of v) qs.append(k, x);
    else if (v !== undefined) qs.append(k, v);
  }
  const s = qs.toString();
  return `${bookingPath(slug)}${s ? `?${s}` : ""}`;
}

export function bookingUrl(origin: string | null, slug: string): string {
  const path = bookingPath(slug);
  return origin ? `${origin.replace(/\/+$/, "")}${path}` : path;
}
