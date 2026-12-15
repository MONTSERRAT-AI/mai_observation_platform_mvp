import { sendConnectionTest } from "@worker/connections/whatsapp.js";
import { fromConnectionError, jsonNoStore, withWhatsappConnectionAccess } from "@/lib/whatsappConnectionAccess";

/**
 * saas-2.4 — POST /api/whatsapp-connection/{clientId}/test-send — check 6.
 * Body: {account_id, to, kind: 'text'|'template', template_name?, template_language?}. One real
 * message to the phone typed; recorded only in the connection log, never in the Inbox.
 * saas-ES (operator decision 4): the client's Dueño may send it too, from their page. For the Dueño
 * MAI picks the message kind (kind/template are ignored) and answers with the owner view.
 */
export const dynamic = "force-dynamic";

export async function POST(req: Request, { params }: { params: Promise<{ clientId: string }> }): Promise<Response> {
  const { clientId } = await params;
  return withWhatsappConnectionAccess(req, clientId, { mutation: true, staffOnly: false }, async (ctx, b) => {
    if (typeof b.account_id !== "string" || !/^[0-9a-f-]{36}$/i.test(b.account_id)) return jsonNoStore({ error: "No se encontró esta conexión." }, 404);
    const r = await sendConnectionTest({
      tenantId: ctx.tenantId, clientId: ctx.clientId, actorUserId: ctx.actorUserId, accountId: b.account_id,
      to: b.to, kind: b.kind, templateName: b.template_name, templateLanguage: b.template_language, viewer: ctx.viewer,
    });
    return r.ok ? jsonNoStore({ outcome: r.outcome, log_id: r.logId, reason: r.reason, connection: r.connection }) : fromConnectionError(r);
  });
}
