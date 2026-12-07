import { buildConnectionPageView } from "@worker/connections/whatsapp.js";
import { jsonNoStore, withWhatsappConnectionAccess } from "@/lib/whatsappConnectionAccess";

/**
 * saas-2.4 — GET /api/whatsapp-connection/{clientId}: the page's view.
 * The client's Dueño gets the owner view (status, number, quality, health, attention); MAI staff get
 * the staff view (+ ids, token «…last4», check history). Never a token. Gate: whatsappConnectionAccess.
 */
export const dynamic = "force-dynamic";

export async function GET(req: Request, { params }: { params: Promise<{ clientId: string }> }): Promise<Response> {
  const { clientId } = await params;
  return withWhatsappConnectionAccess(req, clientId, { mutation: false, staffOnly: false }, async (ctx) =>
    jsonNoStore(await buildConnectionPageView(ctx.tenantId, ctx.clientId, ctx.viewer)),
  );
}
