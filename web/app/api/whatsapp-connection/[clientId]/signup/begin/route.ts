import { beginWhatsappSignup, parseSignupPath, SIGNUP_COPY } from "@worker/connections/signup.js";
import { fromConnectionError, jsonNoStore, withSignupAccess } from "@/lib/whatsappConnectionAccess";

/**
 * saas-ES — POST /api/whatsapp-connection/{clientId}/signup/begin — the Dueño pressed «Conectar
 * WhatsApp». Returns a sealed one-attempt session (15 min, bound to this person and business) and
 * the public values that open Meta's window. Refused (409) when the business already has a WhatsApp
 * connection. Gate: withSignupAccess (Dueño only, signup switched on; otherwise 404).
 * saas-ES 3b: body `path` = 'new_number' (default) | 'coexistence' («el WhatsApp Business que ya uso»),
 * stored on the session; the launch extras follow it.
 */
export const dynamic = "force-dynamic";

export async function POST(req: Request, { params }: { params: Promise<{ clientId: string }> }): Promise<Response> {
  const { clientId } = await params;
  return withSignupAccess(req, clientId, async (ctx, b) => {
    const path = b.path === undefined ? "new_number" : parseSignupPath(b.path);
    if (!path) return fromConnectionError({ code: "invalid_input", error: SIGNUP_COPY.invalid });
    const r = await beginWhatsappSignup({ tenantId: ctx.tenantId, clientId: ctx.clientId, actorUserId: ctx.actorUserId, path });
    return r.ok ? jsonNoStore({ state: r.state, expires_at: r.expiresAt, launch: r.launch }) : fromConnectionError(r);
  });
}
