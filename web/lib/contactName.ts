// saas-3.1: moved to src/tools/lib/contactName.ts (shared by the web routes and the engine).
// Named re-exports (not `export *`): web/ compiles as CommonJS under tsx, where a star
// re-export of another module is invisible to named ESM imports.
export {
  isRawChannelId,
  isMeaningfulName,
  maskPhone,
  displayContactName,
  reachableContact,
} from "@worker/tools/lib/contactName.js";
export type {
  ContactNameSource,
} from "@worker/tools/lib/contactName.js";
