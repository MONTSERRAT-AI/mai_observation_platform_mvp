import "server-only";
import { getSessionScope, hasFullAccess, type AccessScope } from "./access";
import { isUuid } from "./clientModuleValidation";
import { getClientById } from "@worker/db/repositories/clients.js";

/**
 * saas-5a — who may open «Turnos del asistente» (/clients/{id}/asistente/turnos…): MAI STAFF only,
 * the agency tier (`hasFullAccess`), like /sombra and the assistant switch. Owner, Setter, Staff,
 * a business that is not this tenant's, the default client or a malformed id: the same 404 as a page
 * that does not exist. No session: 401 (the page redirects to /login).
 */
export type TurnsAccess =
  | { ok: true; scope: AccessScope; client: { id: string; name: string } }
  | { ok: false; status: 401 | 404 };

export async function resolveTurnsAccess(clientId: string): Promise<TurnsAccess> {
  const scope = await getSessionScope();
  if (!scope) return { ok: false, status: 401 };
  if (!hasFullAccess(scope) || !isUuid(clientId)) return { ok: false, status: 404 };
  const client = await getClientById({ tenantId: scope.tenantId, clientId });
  if (!client || client.is_default) return { ok: false, status: 404 };
  return { ok: true, scope, client: { id: client.id, name: client.name } };
}

/** The list's URL with these filters (empty values dropped). */
export function turnsHref(clientId: string, q: Record<string, string | null | undefined>): string {
  const params = new URLSearchParams(Object.entries(q).filter(([, v]) => v) as [string, string][]);
  const s = params.toString();
  return `/clients/${clientId}/asistente/turnos${s ? `?${s}` : ""}`;
}

export function turnHref(clientId: string, turnId: string): string {
  return `/clients/${clientId}/asistente/turnos/${turnId}`;
}
