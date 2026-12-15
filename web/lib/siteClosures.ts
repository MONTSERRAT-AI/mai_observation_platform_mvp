// saas-3.3: moved to src/tools/lib/siteClosures.ts (shared by GET /api/scheduling/v1/sites and the
// engine's prompt assembly). Named re-exports (not `export *`): web/ compiles as CommonJS under tsx,
// where a star re-export of another module is invisible to named ESM imports.
export { SITE_CLOSURE_WINDOW_DAYS, projectSiteClosures } from "@worker/tools/lib/siteClosures.js";
export type { SiteClosureSpan, SiteClosure } from "@worker/tools/lib/siteClosures.js";
