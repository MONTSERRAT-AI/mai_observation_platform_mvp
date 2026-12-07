import { runConnectionChecks } from "@worker/connections/whatsapp.js";
import { fromConnectionError, jsonNoStore, withWhatsappConnectionAccess } from "@/lib/whatsappConnectionAccess";

/**
 * saas-2.4 — POST /api/whatsapp-connection/{clientId}/check — MAI staff only.
 * Body: {token, waba_id, phone_number_id, subscribe?} to connect (or replace the token), or
 * {account_id, subscribe?} to re-check the stored token. Runs checks 1–5 in order; the token is
 * stored (encrypted) only when all five pass. Response: {passed, results[], connection}.
 */
export const dynamic = "force-dynamic";

export async function POST(req: Request, { params }: { params: Promise<{ clientId: string }> }): Promise<Response> {
  const { clientId } = await params;
  return withWhatsappConnectionAccess(req, clientId, { mutation: true, staffOnly: true }, async (ctx, b) => {
    const accountId = typeof b.account_id === "string" && /^[0-9a-f-]{36}$/i.test(b.account_id) ? b.account_id : undefined;
    const r = await runConnectionChecks({
      tenantId: ctx.tenantId,
      clientId: ctx.clientId,
      actorUserId: ctx.actorUserId,
      ...(b.token !== undefined ? { paste: { token: b.token, wabaId: b.waba_id, phoneNumberId: b.phone_number_id } } : { accountId }),
      subscribe: b.subscribe === true,
    });
    return r.ok ? jsonNoStore({ passed: r.passed, results: r.results, connection: r.connection }) : fromConnectionError(r);
  });
}
