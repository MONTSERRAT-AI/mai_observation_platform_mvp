/**
 * «Dirección de tu página» — the rules for a booking page address (the {slug} in /book/{slug}).
 * PURE (no I/O): shared by the server action, site creation and the screen's live checks.
 *
 *   - lowercase letters a–z, digits and hyphens; no hyphen at the start or the end;
 *   - 3 to 40 characters;
 *   - not a RESERVED word (app routes, brand and generic words that would read like MAI's own page).
 *
 * Uniqueness (across every client, including every RETIRED address — they keep redirecting to
 * their page forever) is enforced by the database: sites.slug UNIQUE + site_slug_history +
 * the sites_slug_guard trigger (migration 1850900000000). Existing addresses that predate these
 * rules (Gallery's `test`) keep working; the rules apply when an address is CHOSEN.
 */

export const ADDRESS_MIN = 3;
export const ADDRESS_MAX = 40;
const ADDRESS_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;

export const RESERVED_ADDRESSES: ReadonlySet<string> = new Set([
  // the words the product asked for
  'test', 'admin', 'api', 'book', 'login', 'app',
  // app routes and auth
  'signup', 'logout', 'register', 'auth', 'oauth', 'invite', 'resena', 'reset-password', 'forgot-password',
  'clients', 'client', 'settings', 'dashboard', 'account', 'cuenta', 'team', 'webhooks', 'integraciones',
  'health', 'status', 'static', 'assets', 'public', 'files', 'media', 'cdn',
  // brand and platform
  'mai', 'montserrat', 'montserratai', 'www', 'web', 'mail', 'email', 'staging', 'prod', 'production', 'dev',
  // generic / confusing
  'tests', 'testing', 'prueba', 'pruebas', 'demo', 'example', 'ejemplo', 'null', 'undefined', 'root', 'system',
  'support', 'soporte', 'help', 'ayuda', 'booking', 'bookings', 'reserva', 'reservas', 'agenda', 'new', 'nuevo',
]);

export type AddressCheck = { ok: true; value: string } | { ok: false; error: string };

/** What the person typed, the way it will be stored: trimmed and lowercased. */
export function normalizeAddress(raw: unknown): string {
  return typeof raw === 'string' ? raw.trim().toLowerCase() : '';
}

/** Validate a NEW address (format + length + reserved). Uniqueness is checked by the database. */
export function checkBookingAddress(raw: unknown): AddressCheck {
  const v = normalizeAddress(raw);
  if (!v) return { ok: false, error: 'Escribe la dirección de tu página.' };
  if (v.length < ADDRESS_MIN || v.length > ADDRESS_MAX) return { ok: false, error: `Usa entre ${ADDRESS_MIN} y ${ADDRESS_MAX} caracteres.` };
  if (!/^[a-z0-9-]+$/.test(v)) return { ok: false, error: 'Usa solo letras minúsculas sin tildes, números y guiones.' };
  if (!ADDRESS_RE.test(v)) return { ok: false, error: 'No empieces ni termines con un guion.' };
  if (RESERVED_ADDRESSES.has(v)) return { ok: false, error: `«${v}» está reservada. Elige otra dirección.` };
  return { ok: true, value: v };
}

/** Taken by another page now, or retired by one (old links keep pointing at it). Same message on
 *  purpose: which business uses it is not the asker's business. */
export const ADDRESS_TAKEN = 'Esa dirección ya está en uso. Elige otra.';
