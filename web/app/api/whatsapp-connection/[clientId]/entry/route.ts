import { changeEntry } from "@worker/connections/entry.js";
import { fromConnectionError, jsonNoStore, withWhatsappConnectionAccess } from "@/lib/whatsappConnectionAccess";

/**
 * saas-C2-4 — POST /api/whatsapp-connection/{clientId}/entry — MAI staff only.
 * Body: {account_id, action: "move" | "return" | "restore"}. Moves the number's message entry to
 * MAI («Mover entrada a MAI»), back to n8n («Devolver entrada a n8n») or puts MAI's override back
 * («Restaurar entrada»); records the route only after Meta shows it. See src/connections/entry.ts.
 */
export const dynamic = "force-dynamic";

export async function POST(req: Request, { params }: { params: Promise<{ clientId: string }> }): Promise<Response> {
  const { clientId } = await params;
  return withWhatsappConnectionAccess(req, clientId, { mutation: true, staffOnly: true }, async (ctx, b) => {
    if (typeof b.account_id !== "string" || !/^[0-9a-f-]{36}$/i.test(b.account_id)) return jsonNoStore({ error: "No se encontró esta conexión." }, 404);
    const r = await changeEntry({ tenantId: ctx.tenantId, clientId: ctx.clientId, actorUserId: ctx.actorUserId, accountId: b.account_id, action: b.action });
    return r.ok ? jsonNoStore({ changed: r.changed, connection: r.connection }) : fromConnectionError(r);
  });
}
