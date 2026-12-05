/**
 * fase-4 — WHO sees WHOSE performance. The one rule, pure so a unit test pins it (the loader,
 * web/lib/performanceData.ts, is server-only and cannot be imported by tests):
 *
 *   - A professional login (bound to its own staff profile) sees ONLY that profile, and only with
 *     `performance.own`. Whatever it asks for (`?pro=<someone else>`), the server reads its own id.
 *     Holding analytics.view does not widen it: a bound login is always own-only.
 *   - Any other login needs `analytics.view` (Dueño, agency) and may pick any professional of the
 *     business; it also gets the team comparison.
 *   - Everyone else (Recepción, custom roles without analytics.view): no access.
 */

export type PerformanceAccess = { ok: true; mode: "own"; staffId: string } | { ok: true; mode: "team" } | { ok: false };

export interface PerformanceAccessInput {
  /** scope.schedulingStaffId — set only for a professional login. */
  boundStaffId: string | null;
  /** can(scope, "performance.own", clientId) */
  canOwn: boolean;
  /** can(scope, "analytics.view", clientId) */
  canTeam: boolean;
}

export function performanceAccess(i: PerformanceAccessInput): PerformanceAccess {
  if (i.boundStaffId) return i.canOwn ? { ok: true, mode: "own", staffId: i.boundStaffId } : { ok: false };
  return i.canTeam ? { ok: true, mode: "team" } : { ok: false };
}

/**
 * The professional whose numbers are read. Own mode: always the bound profile, never `requested`.
 * Team mode: `requested` when it is a professional of this business, else the first one.
 */
export function performanceStaffId(access: Exclude<PerformanceAccess, { ok: false }>, requested: string | null | undefined, professionalIds: readonly string[]): string | null {
  if (access.mode === "own") return access.staffId;
  if (requested && professionalIds.includes(requested)) return requested;
  return professionalIds[0] ?? null;
}
