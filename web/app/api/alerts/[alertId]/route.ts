import { getSessionScope } from "@/lib/access";
import { alertAudience } from "@/lib/alertsView";
import { isUuid } from "@/lib/clientModuleValidation";
import { NO_STORE, readJsonObject, sameOrigin } from "@/lib/outboundApi";
import { actOnAlert } from "@worker/alerts/store.js";

/**
 * POST /api/alerts/{id} {action: "acknowledge" | "resolve"} — «Marcar como vista» / «Cerrar».
 * Same audience as the panel (web/lib/alertsView.ts). Same-origin only (403); no session 401;
 * anything the viewer may not see is a 404, indistinguishable from a missing alert.
 */
export const dynamic = "force-dynamic";

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: NO_STORE });

export async function POST(req: Request, ctx: { params: Promise<{ alertId: string }> }): Promise<Response> {
  if (!sameOrigin(req)) return json({ error: "forbidden" }, 403);
  const scope = await getSessionScope();
  if (!scope) return json({ error: "forbidden" }, 401);
  const audience = alertAudience(scope);
  const { alertId } = await ctx.params;
  if (!audience || !isUuid(alertId)) return json({ error: "not_found" }, 404);
  const body = await readJsonObject(req);
  const action = body?.action;
  if (action !== "acknowledge" && action !== "resolve") return json({ error: "Solicitud inválida." }, 400);
  const r = await actOnAlert({ alertId, ...audience, userId: scope.userId, action });
  if (r.ok) return json({ ok: true });
  return r.code === "already" ? json({ error: "La alerta ya estaba así." }, 409) : json({ error: "not_found" }, 404);
}
