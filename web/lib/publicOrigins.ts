/**
 * PUBLIC ORIGINS — the app's canonical public URL and the OLD ones it still answers on.
 * PURE (no next/*, no I/O): used by Better Auth (web/lib/auth.ts) and the middleware.
 *
 *   BETTER_AUTH_URL         the canonical origin (https://app.montserratai.com.co). Auth callbacks,
 *                           email links (invites, password reset, verification, escalation alerts)
 *                           and the review/booking links built server-side use it.
 *   PUBLIC_LEGACY_ORIGINS   comma-separated origins the app USED to live on and must keep serving
 *                           (https://web-service-production-6e19.up.railway.app). Empty = none.
 *
 * On a legacy host:
 *   - Browser PAGES (GET/HEAD, not /api, not the public /book and /resena links) get a 308 to the
 *     same path + query on the canonical origin — so people sign in, use Google and copy links on
 *     the new domain (a session cookie is per host: an old-host session does not carry over).
 *   - Everything else is served as before: the machine APIs the n8n bots call (/api/handoff,
 *     /api/scheduling, /api/crm, …), the public booking pages + their /api/booking calls, the
 *     review links, and any POST (a form/server action from a tab left open on the old host).
 *   - Its origin is a Better Auth TRUSTED origin, so an email/password sign-in posted from an old
 *     tab still works.
 */

const LEGACY_PASSTHROUGH = ["/api", "/book", "/resena"] as const;

/** A plain http(s) origin ("https://host[:port]"), or null. */
export function toOrigin(value: string | undefined | null): string | null {
  if (!value) return null;
  try {
    const u = new URL(value.trim());
    return u.protocol === "https:" || u.protocol === "http:" ? u.origin : null;
  } catch {
    return null;
  }
}

/** The legacy origins (deduplicated, never the canonical one). */
export function legacyOrigins(env: Record<string, string | undefined> = process.env): string[] {
  const canonical = toOrigin(env.BETTER_AUTH_URL);
  const out: string[] = [];
  for (const part of (env.PUBLIC_LEGACY_ORIGINS ?? "").split(",")) {
    const o = toOrigin(part);
    if (o && o !== canonical && !out.includes(o)) out.push(o);
  }
  return out;
}

/** Extra origins Better Auth trusts besides its baseURL. */
export function trustedAuthOrigins(env: Record<string, string | undefined> = process.env): string[] {
  return legacyOrigins(env);
}

/**
 * Where a request on a LEGACY host should go instead (a 308 target), or null to serve it here.
 * `host` is the request's Host (or X-Forwarded-Host) header.
 */
export function legacyRedirectTarget(
  req: { host: string | null; pathname: string; search: string; method: string },
  env: Record<string, string | undefined> = process.env,
): string | null {
  const canonical = toOrigin(env.BETTER_AUTH_URL);
  if (!canonical || !req.host) return null;
  const host = req.host.split(",")[0].trim().toLowerCase();
  const legacyHosts = legacyOrigins(env).map((o) => new URL(o).host.toLowerCase());
  if (!legacyHosts.includes(host)) return null;
  if (req.method !== "GET" && req.method !== "HEAD") return null;
  if (LEGACY_PASSTHROUGH.some((p) => req.pathname === p || req.pathname.startsWith(`${p}/`))) return null;
  return `${canonical}${req.pathname}${req.search}`;
}
