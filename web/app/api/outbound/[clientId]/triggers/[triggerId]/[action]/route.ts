import { previewTrigger, setTriggerEnabled } from "@worker/outbound/service.js";
import { fromResult, json, uuidParam, withOutboundAccess } from "@/lib/outboundApi";

/**
 * POST /api/outbound/{clientId}/triggers/{id}/enable
 * POST /api/outbound/{clientId}/triggers/{id}/disable — its pending deliveries are cancelled.
 * POST /api/outbound/{clientId}/triggers/{id}/preview — the payload it WOULD send for the most recent
 *      real record (screen only; nothing is sent).
 */
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ clientId: string; triggerId: string; action: string }> };

export async function POST(req: Request, { params }: Ctx): Promise<Response> {
  const { clientId, triggerId, action } = await params;
  return withOutboundAccess(req, clientId, { mutation: true }, async (ctx) => {
    const id = uuidParam(triggerId);
    if (!id) return json({ error: "No encontrado." }, 404);
    if (action === "enable") return fromResult(await setTriggerEnabled(ctx, id, true));
    if (action === "disable") return fromResult(await setTriggerEnabled(ctx, id, false));
    if (action === "preview") return fromResult(await previewTrigger(ctx, { triggerId: id }));
    return json({ error: "No encontrado." }, 404);
  });
}
