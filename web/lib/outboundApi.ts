import "server-only";
import { can, getSessionScope, inClientScope, type AccessScope } from "./access";
import { isUuid } from "./clientModuleValidation";
import { getClientById } from "@worker/db/repositories/clients.js";
import type { OutboundCtx, ServiceResult } from "@worker/outbound/service.js";

/**
 * THE gate for every /api/outbound/[clientId]/… route (HOOKS-1, consumed by the hooks-2 UI).
 *
 * Operator decision: only the AGENCY and the client's DUEÑO may see, create, edit or delete anything
 * here — expressed as the permission key `automations.outbound.manage` (agency: every key; Dueño:
 * the owner-tier keys, see catalog.ts OWNER_ONLY_KEYS). Recepción, Profesional and every custom role
 * get nothing, not even reads.
 *
 * The platform's JSON refusal, like the inbox/analytics routes: 401 without a session; 404 for a
 * malformed/foreign/unknown/default client, one outside the login's scope, OR a login without the
 * permission — indistinguishable, so probing never reveals which. Mutations are also SAME-ORIGIN
 * only (Sec-Fetch-Site / Origin, the /api/account/session rule) → 403. Never cached.
 */

export const NO_STORE = { "Cache-Control": "private, no-store" } as const;

const refuse = (status: 401 | 403 | 404) => Response.json({ error: "forbidden" }, { status, headers: NO_STORE });

export type OutboundAccess = { ok: true; scope: AccessScope; ctx: OutboundCtx } | { ok: false; status: 401 | 404 };

export async function resolveOutboundAccess(clientId: string): Promise<OutboundAccess> {
  const scope = await getSessionScope();
  if (!scope) return { ok: false, status: 401 };
  if (!isUuid(clientId) || !inClientScope(scope, clientId)) return { ok: false, status: 404 };
  const client = await getClientById({ tenantId: scope.tenantId, clientId });
  if (!client || client.is_default) return { ok: false, status: 404 };
  if (!can(scope, "automations.outbound.manage", clientId)) return { ok: false, status: 404 };
  return { ok: true, scope, ctx: { tenantId: scope.tenantId, clientId, actorUserId: scope.userId } };
}

export function sameOrigin(req: Request): boolean {
  const origin = req.headers.get("origin");
  const site = req.headers.get("sec-fetch-site");
  if (site && site !== "same-origin") return false;
  if (!origin) return site === "same-origin";
  return origin === new URL(req.url).origin || origin === process.env.BETTER_AUTH_URL?.replace(/\/+$/, "");
}

/** Run a handler behind the gate. `mutation` adds the same-origin rule. */
export async function withOutboundAccess(
  req: Request,
  clientId: string,
  opts: { mutation: boolean },
  fn: (ctx: OutboundCtx) => Promise<Response>,
): Promise<Response> {
  if (opts.mutation && !sameOrigin(req)) return refuse(403);
  const access = await resolveOutboundAccess(clientId);
  if (!access.ok) return refuse(access.status);
  return fn(access.ctx);
}

/** A JSON object body, or null (empty / not JSON / not an object). */
export async function readJsonObject(req: Request): Promise<Record<string, unknown> | null> {
  try {
    const text = await req.text();
    if (!text.trim()) return {};
    const v: unknown = JSON.parse(text);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function json(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: NO_STORE });
}

export function fromResult<T>(r: ServiceResult<T>, okStatus = 200): Response {
  return r.ok ? json(r.value, okStatus) : json({ error: r.error }, r.status);
}

export const BAD_BODY = () => json({ error: "El cuerpo de la solicitud no es JSON válido." }, 400);

/** Route param: a uuid (destination / trigger ids), else null → 404. */
export function uuidParam(v: string): string | null {
  return isUuid(v) ? v.toLowerCase() : null;
}

/** WA-1: the WhatsApp (Meta) service results (they add 502 = Meta unreachable). */
export function fromWaResult<T>(r: { ok: true; value: T } | { ok: false; status: number; error: string }): Response {
  return r.ok ? json(r.value) : json({ error: r.error }, r.status);
}
