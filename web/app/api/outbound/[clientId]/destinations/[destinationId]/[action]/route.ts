import { rotateSecret, sendTest, setDestinationPaused } from "@worker/outbound/service.js";
import { BAD_BODY, fromResult, json, readJsonObject, uuidParam, withOutboundAccess } from "@/lib/outboundApi";

/**
 * POST /api/outbound/{clientId}/destinations/{id}/pause
 * POST /api/outbound/{clientId}/destinations/{id}/resume — also clears an auto-pause (manual only).
 * POST /api/outbound/{clientId}/destinations/{id}/rotate-secret — the NEW secret, once; the previous
 *      one keeps signing (a second v1) for 24 h.
 * POST /api/outbound/{clientId}/destinations/{id}/test {trigger_id? | event_type?, fields?} — sends a
 *      synthetic `"test": true` event with FABRICATED data right now and returns the delivery (no
 *      retries). `fields` (with event_type) = the unsaved trigger's selection; default = the event's.
 */
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ clientId: string; destinationId: string; action: string }> };

export async function POST(req: Request, { params }: Ctx): Promise<Response> {
  const { clientId, destinationId, action } = await params;
  return withOutboundAccess(req, clientId, { mutation: true }, async (ctx) => {
    const id = uuidParam(destinationId);
    if (!id) return json({ error: "No encontrado." }, 404);
    if (action === "pause") return fromResult(await setDestinationPaused(ctx, id, true));
    if (action === "resume") return fromResult(await setDestinationPaused(ctx, id, false));
    if (action === "rotate-secret") return fromResult(await rotateSecret(ctx, id));
    if (action === "test") {
      const body = await readJsonObject(req);
      if (!body) return BAD_BODY();
      return fromResult(await sendTest(ctx, id, {
          trigger_id: body.trigger_id,
          kind: body.kind,
          event_type: body.event_type,
          schedule: body.schedule,
          fields: body.fields,
          whatsapp_template: body.whatsapp_template,
          whatsapp_to: body.whatsapp_to,
        }));
    }
    return json({ error: "No encontrado." }, 404);
  });
}
