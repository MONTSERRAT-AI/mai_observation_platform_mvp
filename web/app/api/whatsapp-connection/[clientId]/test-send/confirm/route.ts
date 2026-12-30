import { confirmConnectionTest } from "@worker/connections/whatsapp.js";
import { fromConnectionError, jsonNoStore, withWhatsappConnectionAccess } from "@/lib/whatsappConnectionAccess";

/**
 * saas-2.4 — POST /api/whatsapp-connection/{clientId}/test-send/confirm — MAI staff, or the
 * client's Dueño for the test they sent (saas-ES, operator decision 4).
 * Body: {account_id, log_id, received: boolean}. «Sí, llegó» → «lista para enviar».
 * saas-ES follow-up: `reason` says what happened in the viewer's words — when Meta already reported
 * the test as not delivered, its reason (e.g. no payment method), whatever the answer.
 */
export const dynamic = "force-dynamic";

export async function POST(req: Request, { params }: { params: Promise<{ clientId: string }> }): Promise<Response> {
  const { clientId } = await params;
  return withWhatsappConnectionAccess(req, clientId, { mutation: true, staffOnly: false }, async (ctx, b) => {
    if (typeof b.account_id !== "string" || !/^[0-9a-f-]{36}$/i.test(b.account_id)) return jsonNoStore({ error: "No se encontró esta conexión." }, 404);
    const r = await confirmConnectionTest({ tenantId: ctx.tenantId, clientId: ctx.clientId, actorUserId: ctx.actorUserId, accountId: b.account_id, logId: b.log_id, received: b.received, viewer: ctx.viewer });
    return r.ok ? jsonNoStore({ connection: r.connection, reason: r.reason }) : fromConnectionError(r);
  });
}
