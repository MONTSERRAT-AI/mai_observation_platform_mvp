import { getDeliveryDetail } from "@worker/outbound/service.js";
import { parsePublicId } from "@worker/outbound/constants.js";
import { fromResult, json, withOutboundAccess } from "@/lib/outboundApi";

/** GET /api/outbound/{clientId}/deliveries/{dlv_…} — the delivery, its payload, `body` (the exact bytes sent; null once purged) and every attempt. */
export const dynamic = "force-dynamic";

export async function GET(req: Request, { params }: { params: Promise<{ clientId: string; deliveryId: string }> }): Promise<Response> {
  const { clientId, deliveryId } = await params;
  return withOutboundAccess(req, clientId, { mutation: false }, async (ctx) => {
    const id = parsePublicId("dlv", deliveryId);
    if (!id) return json({ error: "No encontrado." }, 404);
    return fromResult(await getDeliveryDetail(ctx, id));
  });
}
