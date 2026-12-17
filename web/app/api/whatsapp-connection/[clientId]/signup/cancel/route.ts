import { cancelWhatsappSignup, parseSignupLog } from "@worker/connections/signup.js";
import { fromConnectionError, jsonNoStore, withSignupAccess } from "@/lib/whatsappConnectionAccess";

/**
 * saas-ES — POST /api/whatsapp-connection/{clientId}/signup/cancel — the Dueño closed Meta's window, or
 * Meta reported an error. Body: {state}. Nothing was started on Meta's side by MAI, so nothing is undone.
 */
export const dynamic = "force-dynamic";

export async function POST(req: Request, { params }: { params: Promise<{ clientId: string }> }): Promise<Response> {
  const { clientId } = await params;
  return withSignupAccess(req, clientId, async (ctx, b) => {
    const r = await cancelWhatsappSignup({ tenantId: ctx.tenantId, clientId: ctx.clientId, actorUserId: ctx.actorUserId, state: b.state, log: parseSignupLog(b.log) });
    return r.ok ? jsonNoStore({ ok: true }) : fromConnectionError(r);
  });
}
