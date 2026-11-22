import { recheckConnection } from "@worker/whatsappMeta/service.js";
import { fromWaResult, withOutboundAccess } from "@/lib/outboundApi";

/**
 * WA-1 — POST /api/outbound/{clientId}/whatsapp/connection/check — «Probar conexión» on the saved
 * connection: the same two read-only GETs with the stored token; records ok/invalid + the Spanish
 * reason, and refreshes the catalog when it works. Returns the masked view.
 */
export const dynamic = "force-dynamic";

export async function POST(req: Request, { params }: { params: Promise<{ clientId: string }> }): Promise<Response> {
  const { clientId } = await params;
  return withOutboundAccess(req, clientId, { mutation: true }, async (ctx) => fromWaResult(await recheckConnection(ctx)));
}
