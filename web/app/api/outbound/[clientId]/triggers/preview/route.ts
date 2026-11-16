import { previewTrigger } from "@worker/outbound/service.js";
import { BAD_BODY, fromResult, readJsonObject, withOutboundAccess } from "@/lib/outboundApi";

/**
 * POST /api/outbound/{clientId}/triggers/preview {event_type, fields?} — the payload an UNSAVED trigger
 * would send, built from this client's most recent real record of that entity. Returned to the
 * screen only; nothing is sent. (Saved triggers: …/triggers/{id}/preview.)
 */
export const dynamic = "force-dynamic";

export async function POST(req: Request, { params }: { params: Promise<{ clientId: string }> }): Promise<Response> {
  const { clientId } = await params;
  return withOutboundAccess(req, clientId, { mutation: true }, async (ctx) => {
    const b = await readJsonObject(req);
    if (!b) return BAD_BODY();
    return fromResult(await previewTrigger(ctx, { event_type: b.event_type, fields: b.fields }));
  });
}
