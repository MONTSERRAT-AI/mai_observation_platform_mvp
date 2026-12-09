// saas-3.1: moved to src/tools/lib/availabilityExplanation.ts (shared by the web routes and the engine).
// Named re-exports (not `export *`): web/ compiles as CommonJS under tsx, where a star
// re-export of another module is invisible to named ESM imports.
export {
  EXPLANATION_VERSION,
  dayCustomerMessage,
  projectDay,
  rangeSummary,
} from "@worker/tools/lib/availabilityExplanation.js";
export type {
  DayExplanationJson,
} from "@worker/tools/lib/availabilityExplanation.js";
