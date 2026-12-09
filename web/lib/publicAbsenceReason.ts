// saas-3.1: moved to src/tools/lib/publicAbsenceReason.ts (shared by the web routes and the engine).
// Named re-exports (not `export *`): web/ compiles as CommonJS under tsx, where a star
// re-export of another module is invisible to named ESM imports.
export {
  PUBLIC_REASONS,
  PUBLIC_REASON_LABEL,
  publicReasonsFor,
  parsePublicReason,
  publicReasonPreview,
} from "@worker/tools/lib/publicAbsenceReason.js";
export type { PublicAbsenceReason } from "@worker/tools/lib/publicAbsenceReason.js";
