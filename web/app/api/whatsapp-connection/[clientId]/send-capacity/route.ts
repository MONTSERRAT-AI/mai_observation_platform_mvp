import { recheckSendCapacity } from "@worker/connections/whatsapp.js";
import { fromConnectionError, jsonNoStore, withWhatsappConnectionAccess } from "@/lib/whatsappConnectionAccess";

/**
 * saas-ES follow-up — POST /api/whatsapp-connection/{clientId}/send-capacity — «Ya lo agregué».
 * Body: {account_id}. The client's Dueño (or MAI staff) re-reads Meta's sending capacity after
 * fixing it (e.g. adding a payment method). One read of Meta; it changes no connection state.
 */
export const dynamic = "force-dynamic";

export async function POST(req: Request, { params }: { params: Promise<{ clientId: string }> }): Promise<Response> {
  const { clientId } = await params;
  return withWhatsappConnectionAccess(req, clientId, { mutation: true, staffOnly: false }, async (ctx, b) => {
    if (typeof b.account_id !== "string" || !/^[0-9a-f-]{36}$/i.test(b.account_id)) return jsonNoStore({ error: "No se encontró esta conexión." }, 404);
    const r = await recheckSendCapacity({ tenantId: ctx.tenantId, clientId: ctx.clientId, accountId: b.account_id, viewer: ctx.viewer });
    return r.ok ? jsonNoStore({ cleared: r.cleared, reason: r.reason, connection: r.connection }) : fromConnectionError(r);
  });
}
