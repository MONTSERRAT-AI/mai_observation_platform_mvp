// saas-3.1: moved to src/tools/lib/money.ts (shared by the web routes and the engine).
// Named re-exports (not `export *`): web/ compiles as CommonJS under tsx, where a star
// re-export of another module is invisible to named ESM imports.
export {
  priceLabelCOP,
} from "@worker/tools/lib/money.js";
