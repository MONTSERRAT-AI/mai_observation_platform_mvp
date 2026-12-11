import { completeWhatsappSignup } from "@worker/connections/signup.js";
import { fromConnectionError, withSignupAccess } from "@/lib/whatsappConnectionAccess";

/**
 * saas-ES — POST /api/whatsapp-connection/{clientId}/signup/complete — Meta's window finished.
 * Body: {state, code, waba_id, phone_number_id}. PR 1 validates the session and the shape and answers
 * «todavía no disponible» (422 finish_not_available) WITHOUT calling Meta or storing anything; PR 2
 * finishes the signup (route to MAI confirmed before the number can receive). The code is never logged.
 */
export const dynamic = "force-dynamic";

export async function POST(req: Request, { params }: { params: Promise<{ clientId: string }> }): Promise<Response> {
  const { clientId } = await params;
  return withSignupAccess(req, clientId, async (ctx, b) =>
    fromConnectionError(await completeWhatsappSignup({
      tenantId: ctx.tenantId, clientId: ctx.clientId, actorUserId: ctx.actorUserId,
      state: b.state, code: b.code, wabaId: b.waba_id, phoneNumberId: b.phone_number_id,
    })),
  );
}
