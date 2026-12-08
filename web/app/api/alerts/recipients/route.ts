import { getSessionScope } from "@/lib/access";
import { canEditTeamRecipients } from "@/lib/alertsView";
import { NO_STORE, readJsonObject, sameOrigin } from "@/lib/outboundApi";
import { addRecipient } from "@worker/alerts/recipients.js";

/**
 * POST /api/alerts/recipients {email} — add an address to the MAI team's alert list (saas-2.7).
 * Platform administrators only (web/lib/alertsView.ts canEditTeamRecipients); anyone else gets a
 * 404, indistinguishable from a missing route. Same-origin only (403); no session 401. Audited in
 * the same transaction (src/alerts/recipients.ts).
 */
export const dynamic = "force-dynamic";

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: NO_STORE });

export async function POST(req: Request): Promise<Response> {
  if (!sameOrigin(req)) return json({ error: "forbidden" }, 403);
  const scope = await getSessionScope();
  if (!scope) return json({ error: "forbidden" }, 401);
  if (!canEditTeamRecipients(scope)) return json({ error: "not_found" }, 404);
  const body = await readJsonObject(req);
  const r = await addRecipient({ scope: "mai_team" }, body?.email, { userId: scope.userId });
  if (r.ok) return json({ ok: true, id: r.recipient.id, email: r.recipient.email }, 201);
  if (r.code === "duplicate") return json({ error: "Ese correo ya está en la lista." }, 409);
  return json({ error: "Escribe un correo válido." }, 400);
}
