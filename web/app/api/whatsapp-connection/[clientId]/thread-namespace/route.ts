import { setThreadNamespace } from "@worker/connections/operations.js";
import { fromConnectionError, jsonNoStore, withWhatsappConnectionAccess } from "@/lib/whatsappConnectionAccess";

/**
 * saas-C2-1 — POST /api/whatsapp-connection/{clientId}/thread-namespace — MAI staff only.
 * Body: {account_id, workflow_id} — the id of one of this client's n8n workflows, or null/"" to go
 * back to the connection's own threads. Recorded in the connection's history.
 */
export const dynamic = "force-dynamic";

export async function POST(req: Request, { params }: { params: Promise<{ clientId: string }> }): Promise<Response> {
  const { clientId } = await params;
  return withWhatsappConnectionAccess(req, clientId, { mutation: true, staffOnly: true }, async (ctx, b) => {
    if (typeof b.account_id !== "string" || !/^[0-9a-f-]{36}$/i.test(b.account_id)) return jsonNoStore({ error: "No se encontró esta conexión." }, 404);
    const r = await setThreadNamespace({ tenantId: ctx.tenantId, clientId: ctx.clientId, actorUserId: ctx.actorUserId, accountId: b.account_id, workflowId: b.workflow_id });
    return r.ok ? jsonNoStore({ changed: r.changed, connection: r.connection }) : fromConnectionError(r);
  });
}
