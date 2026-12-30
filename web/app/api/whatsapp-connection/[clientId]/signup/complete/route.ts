import { completeWhatsappSignup, parseSignupLog } from "@worker/connections/signup.js";
import { fromConnectionError, jsonNoStore, withSignupAccess } from "@/lib/whatsappConnectionAccess";

/**
 * saas-ES — POST /api/whatsapp-connection/{clientId}/signup/complete — Meta's window finished.
 * Body: {state, code, waba_id, phone_number_id}. Consumes the single-use session and finishes the
 * signup in the safe order of src/connections/signupFinish.ts (the route to MAI is confirmed before
 * the number can receive). 200 {connection} = «comprobada, falta envío»; otherwise owner words + code.
 * The code is never logged.
 */
export const dynamic = "force-dynamic";

export async function POST(req: Request, { params }: { params: Promise<{ clientId: string }> }): Promise<Response> {
  const { clientId } = await params;
  return withSignupAccess(req, clientId, async (ctx, b) => {
    const r = await completeWhatsappSignup({
      tenantId: ctx.tenantId, clientId: ctx.clientId, actorUserId: ctx.actorUserId,
      state: b.state, code: b.code, wabaId: b.waba_id, phoneNumberId: b.phone_number_id, log: parseSignupLog(b.log),
    });
    return r.ok ? jsonNoStore({ connection: r.connection }) : fromConnectionError(r);
  });
}
