/**
 * saas-2.7 — where this environment's MAI lives, for links in alert emails and for the entry
 * watcher's «does the override point at US?». Read from variables that already exist:
 *   MAI_PUBLIC_URL (optional, explicit) → BETTER_AUTH_URL (web) → RAILWAY_SERVICE_WEB_SERVICE_URL
 *   (Railway gives every service of the environment the web service's domain).
 * PUBLIC_LEGACY_ORIGINS adds the hosts production still answers on.
 */
type Env = Record<string, string | undefined>;

/** The native entry's path (web/app/api/inbox-channels/meta). */
export const ENTRY_PATH = '/api/inbox-channels/meta';

function origin(v: string | undefined): string | null {
  if (!v?.trim()) return null;
  try {
    const u = new URL(v.includes('://') ? v.trim() : `https://${v.trim()}`);
    return u.protocol === 'https:' || u.hostname === 'localhost' || u.hostname === '127.0.0.1' ? u.origin : null;
  } catch {
    return null;
  }
}

export function maiPublicUrl(env: Env = process.env): string | null {
  return origin(env.MAI_PUBLIC_URL) ?? origin(env.BETTER_AUTH_URL) ?? origin(env.RAILWAY_SERVICE_WEB_SERVICE_URL);
}

/** Every host this environment's MAI answers on (lower-case). */
export function ownHosts(env: Env = process.env): string[] {
  const all = [env.MAI_PUBLIC_URL, env.BETTER_AUTH_URL, env.RAILWAY_SERVICE_WEB_SERVICE_URL, ...(env.PUBLIC_LEGACY_ORIGINS ?? '').split(/[\s,]+/)]
    .map(origin).filter((o): o is string => o !== null).map((o) => new URL(o).hostname.toLowerCase());
  return [...new Set(all)];
}

/** True when `url` is this environment's own native entry. */
export function isOwnEntryUrl(url: unknown, env: Env = process.env): boolean {
  if (typeof url !== 'string' || !url) return false;
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && ownHosts(env).includes(u.hostname.toLowerCase()) && u.pathname.replace(/\/+$/, '') === ENTRY_PATH;
  } catch {
    return false;
  }
}
