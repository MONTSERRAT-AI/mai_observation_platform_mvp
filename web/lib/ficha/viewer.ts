import type { AccessScope } from "@/lib/access";
import type { PermissionKey } from "@/lib/permissions/catalog";
import type { FichaViewer } from "./build";

/**
 * Who is looking, in the ficha system's terms — derived from the login's resolved scope (the same
 * facts web/lib/access.ts exposes as can / hasFullAccess / isSchedulingStaff). Pure and
 * type-only on access.ts, so tests can build it without a request.
 *
 *   perms           the login's permissions on THIS client (none outside its scope)
 *   isAgency        tenant owner/admin (memberClientId === null): «Detalles técnicos»
 *   isProfessional  a login bound to one staff column: no contact points, no CRM/Inbox doors
 */
export function fichaViewerFor(scope: Pick<AccessScope, "memberClientId" | "schedulingStaffId" | "permissions">, clientId: string): FichaViewer {
  const inScope = scope.memberClientId === null || scope.memberClientId === clientId;
  return {
    perms: inScope ? scope.permissions : new Set<PermissionKey>(),
    isAgency: scope.memberClientId === null,
    isProfessional: scope.schedulingStaffId !== null,
  };
}
