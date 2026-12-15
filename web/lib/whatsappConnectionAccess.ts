import "server-only";
import { can, getSessionScope, hasFullAccess, inClientScope } from "./access";
import { isUuid } from "./clientModuleValidation";
import { sameOrigin, readJsonObject, NO_STORE } from "./outboundApi";
import { getClientById } from "@worker/db/repositories/clients.js";
import { readMetaBaseConfiguration, readMetaSignupConfiguration } from "@worker/inboxChannels/meta.js";

/**
 * saas-2.4 — THE gate of the WhatsApp connection page and its /api/whatsapp-connection routes.
 *
 * MAI is a SaaS for barbershops: the connection belongs to the client's Dueño, but the manual form
 * uses MAI's own system-user token, which covers every client's account. So:
 *  - VIEW (status, number, quality, health, «requiere atención»): the client's Dueño and MAI staff —
 *    the owner-only permission `inbox.channels.manage` («Administrar canales: solo el Dueño y la
 *    agencia»; no custom role can hold it). Recepción, Profesional and custom roles get a 404.
 *  - STAFF (the manual form, the six checks, the test send, the token's last four): MAI staff only,
 *    i.e. the agency tier (`hasFullAccess`: tenant owner/admin, no member client).
 * While this server has no Meta configuration (production today), the Dueño gets the same 404 and no
 * menu item: the page would tell a business already connected through n8n that it is not connected.
 * MAI staff still open it and see «Meta no está configurado».
 * Refusals: 401 without a session; 404 for everything else (foreign/default/unknown client, no
 * permission, a Dueño on a staff route) — indistinguishable. Mutations are same-origin only (403).
 */

export type ConnectionCtx = { tenantId: string; clientId: string; actorUserId: string; viewer: "owner" | "staff" };
export type ConnectionAccess = { ok: true; ctx: ConnectionCtx } | { ok: false; status: 401 | 404 };

export async function resolveWhatsappConnectionAccess(clientId: string, opts: { staffOnly: boolean }): Promise<ConnectionAccess> {
  const scope = await getSessionScope();
  if (!scope) return { ok: false, status: 401 };
  if (!isUuid(clientId) || !inClientScope(scope, clientId)) return { ok: false, status: 404 };
  const client = await getClientById({ tenantId: scope.tenantId, clientId });
  if (!client || client.is_default) return { ok: false, status: 404 };
  if (!can(scope, "inbox.channels.manage", clientId)) return { ok: false, status: 404 };
  const staff = hasFullAccess(scope);
  if (opts.staffOnly && !staff) return { ok: false, status: 404 };
  if (!staff && readMetaBaseConfiguration() === null) return { ok: false, status: 404 };
  return { ok: true, ctx: { tenantId: scope.tenantId, clientId, actorUserId: scope.userId, viewer: staff ? "staff" : "owner" } };
}

const refuse = (status: 401 | 403 | 404) => Response.json({ error: "forbidden" }, { status, headers: NO_STORE });
export const jsonNoStore = (body: unknown, status = 200) => Response.json(body, { status, headers: NO_STORE });

export async function withWhatsappConnectionAccess(
  req: Request,
  clientId: string,
  opts: { mutation: boolean; staffOnly: boolean },
  fn: (ctx: ConnectionCtx, body: Record<string, unknown>) => Promise<Response>,
): Promise<Response> {
  if (opts.mutation && !sameOrigin(req)) return refuse(403);
  const access = await resolveWhatsappConnectionAccess(clientId, { staffOnly: opts.staffOnly });
  if (!access.ok) return refuse(access.status);
  let body: Record<string, unknown> = {};
  if (opts.mutation) {
    const b = await readJsonObject(req);
    if (!b) return jsonNoStore({ error: "Solicitud inválida." }, 400);
    body = b;
  }
  return fn(access.ctx, body);
}

/**
 * saas-ES — the owner's «Conectar WhatsApp» routes (/signup/begin|complete|cancel): the same gate,
 * same-origin, and additionally the Dueño only (decision 3) and only while Embedded Signup is switched
 * on (META_CHANNELS_ENABLED + its configuration). MAI staff and everything else get the same 404.
 */
export async function withSignupAccess(
  req: Request,
  clientId: string,
  fn: (ctx: ConnectionCtx, body: Record<string, unknown>) => Promise<Response>,
): Promise<Response> {
  return withWhatsappConnectionAccess(req, clientId, { mutation: true, staffOnly: false }, async (ctx, body) => {
    if (ctx.viewer !== "owner" || readMetaSignupConfiguration() === null) return refuse(404);
    return fn(ctx, body);
  });
}

/** A service error → HTTP. The message is already plain Spanish and never holds a token. */
export function fromConnectionError(e: { code: string; error: string }): Response {
  const status = e.code === "not_found" ? 404 : e.code === "meta_not_configured" ? 503 : e.code === "number_taken" || e.code === "has_connection" ? 409 : e.code === "signup_not_enabled" ? 404 : 422;
  return jsonNoStore({ error: e.error, code: e.code }, status);
}
