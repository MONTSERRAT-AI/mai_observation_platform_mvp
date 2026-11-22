import { listTemplatesForClient } from "@worker/whatsappMeta/service.js";
import { json, withOutboundAccess } from "@/lib/outboundApi";

/**
 * WA-1 — POST /api/outbound/{clientId}/whatsapp/templates/refresh — «Actualizar desde Meta»: fetches
 * the whole catalog now (read-only), replaces the cache, links matching hand-configured triggers and
 * re-checks the linked ones. Returns the same shape as GET …/templates.
 */
export const dynamic = "force-dynamic";

export async function POST(req: Request, { params }: { params: Promise<{ clientId: string }> }): Promise<Response> {
  const { clientId } = await params;
  return withOutboundAccess(req, clientId, { mutation: true }, async (ctx) => json(await listTemplatesForClient(ctx, { force: true })));
}
