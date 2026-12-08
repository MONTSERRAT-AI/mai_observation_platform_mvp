import { getSessionScope } from "@/lib/access";
import { canEditTeamRecipients } from "@/lib/alertsView";
import { isUuid } from "@/lib/clientModuleValidation";
import { NO_STORE, sameOrigin } from "@/lib/outboundApi";
import { removeRecipient } from "@worker/alerts/recipients.js";

/**
 * DELETE /api/alerts/recipients/{id} — remove an address from the MAI team's alert list (saas-2.7).
 * Same gate as adding (platform administrators only, else 404). Audited.
 */
export const dynamic = "force-dynamic";

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: NO_STORE });

export async function DELETE(req: Request, ctx: { params: Promise<{ recipientId: string }> }): Promise<Response> {
  if (!sameOrigin(req)) return json({ error: "forbidden" }, 403);
  const scope = await getSessionScope();
  if (!scope) return json({ error: "forbidden" }, 401);
  const { recipientId } = await ctx.params;
  if (!canEditTeamRecipients(scope) || !isUuid(recipientId)) return json({ error: "not_found" }, 404);
  const removed = await removeRecipient({ scope: "mai_team" }, recipientId, { userId: scope.userId });
  return removed ? json({ ok: true }) : json({ error: "not_found" }, 404);
}
