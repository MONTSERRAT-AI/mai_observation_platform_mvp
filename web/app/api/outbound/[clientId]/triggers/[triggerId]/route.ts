import { getTrigger } from "@worker/db/repositories/outbound.js";
import { deleteTrigger, triggerView, updateTrigger } from "@worker/outbound/service.js";
import { BAD_BODY, fromResult, json, readJsonObject, uuidParam, withOutboundAccess } from "@/lib/outboundApi";

/**
 * GET    /api/outbound/{clientId}/triggers/{id}
 * PATCH  /api/outbound/{clientId}/triggers/{id} {name?, fields?, filters?, destination_id?} — applies to
 *        events AFTER the edit. The event type is fixed for a trigger's life.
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
    return row ? json(triggerView(row)) : notFound();
  });
}

export async function PATCH(req: Request, { params }: Ctx): Promise<Response> {
  const { clientId, triggerId } = await params;
  return withOutboundAccess(req, clientId, { mutation: true }, async (ctx) => {
    const id = uuidParam(triggerId);
    if (!id) return notFound();
    const b = await readJsonObject(req);
    if (!b) return BAD_BODY();
    return fromResult(await updateTrigger(ctx, id, { name: b.name, fields: b.fields, filters: b.filters, destination_id: b.destination_id, event_type: b.event_type }));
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
