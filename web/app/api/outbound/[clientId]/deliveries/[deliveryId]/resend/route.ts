import { resendDelivery } from "@worker/outbound/service.js";
import { parsePublicId } from "@worker/outbound/constants.js";
import { fromResult, json, withOutboundAccess } from "@/lib/outboundApi";

/**
 * POST /api/outbound/{clientId}/deliveries/{dlv_…}/resend — a NEW delivery (new delivery_id) with the
 * same payload, for a succeeded / failed / expired one; at most once per delivery per minute (429).
 */
export const dynamic = "force-dynamic";

export async function POST(req: Request, { params }: { params: Promise<{ clientId: string; deliveryId: string }> }): Promise<Response> {
  const { clientId, deliveryId } = await params;
  return withOutboundAccess(req, clientId, { mutation: true }, async (ctx) => {
    const id = parsePublicId("dlv", deliveryId);
    if (!id) return json({ error: "No encontrado." }, 404);
    return fromResult(await resendDelivery(ctx, id), 201);
  });
}
