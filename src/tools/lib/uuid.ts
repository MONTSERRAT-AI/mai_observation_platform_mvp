const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The one UUID validator — the tool layer, the client-modules action schema and the modules page
 *  (saas-3.1: moved here from web/lib/clientModuleValidation.ts, which re-exports it). */
export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_RE.test(value);
}
