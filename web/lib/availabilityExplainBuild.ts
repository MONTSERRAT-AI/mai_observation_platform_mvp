// saas-3.1: moved to src/tools/lib/availabilityExplainBuild.ts (shared by the web routes and the engine).
// Named re-exports (not `export *`): web/ compiles as CommonJS under tsx, where a star
// re-export of another module is invisible to named ESM imports.
export {
  buildExplanation,
} from "@worker/tools/lib/availabilityExplainBuild.js";
export type {
  SlotRef,
  StaffExplanationJson,
  ExplanationJson,
} from "@worker/tools/lib/availabilityExplainBuild.js";
