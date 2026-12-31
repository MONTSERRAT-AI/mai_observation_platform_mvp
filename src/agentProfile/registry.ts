import { CORE_V1, type CoreDefinition } from './core/v1.js';
import { CORE_V2 } from './core/v2.js';
import { CORE_V3 } from './core/v3.js';
import { CORE_V5 } from './core/v5.js';
import { CORE_V4 } from './core/v4.js';
import { BARBERIA_V1, BARBERIA_V2, BARBERIA_V3, BARBERIA_V4, type VerticalPack } from './packs/barberia.js';
import type { Vertical } from './schema.js';

/**
 * saas-3.3 — every core and vertical pack version that exists in code. A published configuration
 * records the versions it was validated against and is always rendered with THOSE versions, so a
 * new core never changes a client's prompt until the client publishes against it. A version, once
 * here, is never edited or removed while a published configuration may point to it.
 */

export const CORES: Readonly<Record<string, CoreDefinition>> = Object.freeze({ 'core@1': CORE_V1, 'core@2': CORE_V2, 'core@3': CORE_V3, 'core@4': CORE_V4, 'core@5': CORE_V5 });
export const PACKS: Readonly<Record<string, VerticalPack>> = Object.freeze({ 'barberia@1': BARBERIA_V1, 'barberia@2': BARBERIA_V2, 'barberia@3': BARBERIA_V3, 'barberia@4': BARBERIA_V4 });

/**
 * What a new publication is built against by default. saas-3.6: still core@1 — Gallery stays on it
 * until the operator decides its switch; a publication can name core@2 / barberia@2 explicitly
 * (saveDraft's `versions`), which only MAI's test client does.
 */
export const CURRENT_CORE = 'core@1';
export const CURRENT_PACK: Readonly<Record<Vertical, string>> = Object.freeze({ barberia: 'barberia@1' });

export function coreOf(version: string): CoreDefinition {
  const c = CORES[version];
  if (!c) throw new Error(`unknown core version ${version}`);
  return c;
}

export function packOf(version: string): VerticalPack {
  const p = PACKS[version];
  if (!p) throw new Error(`unknown pack version ${version}`);
  return p;
}
