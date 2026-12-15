// saas-3.1: moved to src/tools/lib/identities.ts (shared by the web routes and the engine).
// Named re-exports (not `export *`): web/ compiles as CommonJS under tsx, where a star
// re-export of another module is invisible to named ESM imports.
export {
  identitiesSchema,
} from "@worker/tools/lib/identities.js";
export type {
  IdentitiesInput,
} from "@worker/tools/lib/identities.js";
