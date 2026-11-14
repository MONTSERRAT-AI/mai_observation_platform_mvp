import { listTriggers } from "@worker/db/repositories/outbound.js";
import { createTrigger, triggerView } from "@worker/outbound/service.js";
import { BAD_BODY, fromResult, json, readJsonObject, withOutboundAccess } from "@/lib/outboundApi";

/**
 * GET  /api/outbound/{clientId}/triggers
 * POST /api/outbound/{clientId}/triggers {name, event_type, destination_id, fields?, filters?, enabled?}
 *      event_type ∈ the registry; fields ⊆ its catalog (defaults when omitted; unknown keys refused);
 *      filters: only the keys the event allows, ids that belong to THIS client.
 */
export const dynamic = "force-dynamic";

export async function GET(req: Request, { params }: { params: Promise<{ clientId: string }> }): Promise<Response> {
  const { clientId } = await params;
  return withOutboundAccess(req, clientId, { mutation: false }, async (ctx) =>
    json({ triggers: (await listTriggers(ctx.tenantId, ctx.clientId)).map(triggerView) }),
  );
}

export async function POST(req: Request, { params }: { params: Promise<{ clientId: string }> }): Promise<Response> {
  const { clientId } = await params;
  return withOutboundAccess(req, clientId, { mutation: true }, async (ctx) => {
    const b = await readJsonObject(req);
    if (!b) return BAD_BODY();
    return fromResult(
      await createTrigger(ctx, { name: b.name, event_type: b.event_type, destination_id: b.destination_id, fields: b.fields, filters: b.filters, enabled: b.enabled }),
      201,
    );
  });
}
