// saas-3.1: moved to src/tools/lib/suggestTimes.ts (shared by the web routes and the engine).
// Named re-exports (not `export *`): web/ compiles as CommonJS under tsx, where a star
// re-export of another module is invisible to named ESM imports.
export {
  MAX_SUGGESTIONS,
  SUGGESTION_SPREAD_MS,
  spreadNearest,
} from "@worker/tools/lib/suggestTimes.js";
