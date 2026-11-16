import { previewTrigger } from "@worker/outbound/service.js";
import { BAD_BODY, fromResult, readJsonObject, withOutboundAccess } from "@/lib/outboundApi";

/**
 * POST /api/outbound/{clientId}/triggers/preview {event_type | kind:"scheduled"+schedule, fields?, filters?,
 *      whatsapp_template?} — the payload an UNSAVED trigger (scheduled: + the next 5 sends; template: +
 *      the rendered WhatsApp text)
 * would send, built from this client's most recent real record of that entity. Returned to the
 * screen only; nothing is sent. (Saved triggers: …/triggers/{id}/preview.)
 */
export const dynamic = "force-dynamic";

export async function POST(req: Request, { params }: { params: Promise<{ clientId: string }> }): Promise<Response> {
  const { clientId } = await params;
  return withOutboundAccess(req, clientId, { mutation: true }, async (ctx) => {
    const b = await readJsonObject(req);
    if (!b) return BAD_BODY();
    return fromResult(await previewTrigger(ctx, {
        kind: b.kind,
        event_type: b.event_type,
        schedule: b.schedule,
        fields: b.fields,
        filters: b.filters,
        whatsapp_template: b.whatsapp_template,
      }));
  });
}
