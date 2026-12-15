// saas-3.1: moved to src/tools/lib/bookingAlternatives.ts (shared by the web routes and the engine).
// Named re-exports (not `export *`): web/ compiles as CommonJS under tsx, where a star
// re-export of another module is invisible to named ESM imports.
export {
  projectAlternatives,
  buildAlternatives,
  offGridHint,
} from "@worker/tools/lib/bookingAlternatives.js";
export type {
  AlternativeStart,
  AlternativesBlock,
} from "@worker/tools/lib/bookingAlternatives.js";
