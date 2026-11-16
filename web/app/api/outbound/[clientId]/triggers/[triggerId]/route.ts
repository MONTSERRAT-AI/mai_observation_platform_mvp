import { getTrigger } from "@worker/db/repositories/outbound.js";
import { deleteTrigger, triggerViewWithNext, updateTrigger } from "@worker/outbound/service.js";
import { BAD_BODY, fromResult, json, readJsonObject, uuidParam, withOutboundAccess } from "@/lib/outboundApi";

/**
 * GET    /api/outbound/{clientId}/triggers/{id}
 * PATCH  /api/outbound/{clientId}/triggers/{id} {name?, fields?, filters?, destination_id?, schedule?,
 *        whatsapp_template? (null removes it)} — applies to what happens AFTER the edit. The event type
 *        (or the schedule's anchor) is fixed for a trigger's life.
 * DELETE /api/outbound/{clientId}/triggers/{id} — soft delete; its pending deliveries are cancelled.
 */
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ clientId: string; triggerId: string }> };
const notFound = () => json({ error: "No encontrado." }, 404);

export async function GET(req: Request, { params }: Ctx): Promise<Response> {
  const { clientId, triggerId } = await params;
  return withOutboundAccess(req, clientId, { mutation: false }, async (ctx) => {
    const id = uuidParam(triggerId);
    const row = id ? await getTrigger(ctx.tenantId, ctx.clientId, id) : null;
    return row ? json(await triggerViewWithNext(row)) : notFound();
  });
}

export async function PATCH(req: Request, { params }: Ctx): Promise<Response> {
  const { clientId, triggerId } = await params;
  return withOutboundAccess(req, clientId, { mutation: true }, async (ctx) => {
    const id = uuidParam(triggerId);
    if (!id) return notFound();
    const b = await readJsonObject(req);
    if (!b) return BAD_BODY();
    return fromResult(await updateTrigger(ctx, id, {
        name: b.name,
        fields: b.fields,
        filters: b.filters,
        destination_id: b.destination_id,
        event_type: b.event_type,
        kind: b.kind,
        schedule: b.schedule,
        whatsapp_template: b.whatsapp_template,
      }));
  });
}

export async function DELETE(req: Request, { params }: Ctx): Promise<Response> {
  const { clientId, triggerId } = await params;
  return withOutboundAccess(req, clientId, { mutation: true }, async (ctx) => {
    const id = uuidParam(triggerId);
    if (!id) return notFound();
    return fromResult(await deleteTrigger(ctx, id));
  });
}
