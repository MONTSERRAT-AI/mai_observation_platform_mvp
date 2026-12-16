import { deactivateConnection } from "@worker/connections/operations.js";
import { fromConnectionError, jsonNoStore, withWhatsappConnectionAccess } from "@/lib/whatsappConnectionAccess";

/**
 * saas-C2-2 — POST /api/whatsapp-connection/{clientId}/deactivate — MAI staff only.
 * Body: {account_id, reason}. Turns the connection off without deleting it (token, ids, namespace and
 * history stay). Refused while the client is on «mai» or the number's entry is moved to MAI.
 * Reactivating = the check route with {account_id} (a passing run brings it back).
 */
export const dynamic = "force-dynamic";

export async function POST(req: Request, { params }: { params: Promise<{ clientId: string }> }): Promise<Response> {
  const { clientId } = await params;
  return withWhatsappConnectionAccess(req, clientId, { mutation: true, staffOnly: true }, async (ctx, b) => {
    if (typeof b.account_id !== "string" || !/^[0-9a-f-]{36}$/i.test(b.account_id)) return jsonNoStore({ error: "No se encontró esta conexión." }, 404);
    const r = await deactivateConnection({ tenantId: ctx.tenantId, clientId: ctx.clientId, actorUserId: ctx.actorUserId, accountId: b.account_id, reason: b.reason });
    return r.ok ? jsonNoStore({ changed: r.changed, connection: r.connection }) : fromConnectionError(r);
  });
}
