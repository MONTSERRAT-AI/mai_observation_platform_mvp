import { listTriggers } from "@worker/db/repositories/outbound.js";
import { createTrigger, triggerViewWithNext } from "@worker/outbound/service.js";
import { BAD_BODY, fromResult, json, readJsonObject, withOutboundAccess } from "@/lib/outboundApi";

/**
 * GET  /api/outbound/{clientId}/triggers
 * POST /api/outbound/{clientId}/triggers {name, event_type, destination_id, fields?, filters?, enabled?}
 *      or (hooks-3) {name, kind: "scheduled", schedule, destination_id, fields?, filters?, enabled?,
 *      whatsapp_template?, template_key?} — all validated server-side.
 *      GET: scheduled triggers carry `next_occurrence` (the next send, or null).
 *      event_type ∈ the registry; fields ⊆ its catalog (defaults when omitted; unknown keys refused);
 *      filters: only the keys the event allows, ids that belong to THIS client.
 */
export const dynamic = "force-dynamic";

export async function GET(req: Request, { params }: { params: Promise<{ clientId: string }> }): Promise<Response> {
  const { clientId } = await params;
  return withOutboundAccess(req, clientId, { mutation: false }, async (ctx) =>
    json({ triggers: await Promise.all((await listTriggers(ctx.tenantId, ctx.clientId)).map(triggerViewWithNext)) }),
  );
}

export async function POST(req: Request, { params }: { params: Promise<{ clientId: string }> }): Promise<Response> {
  const { clientId } = await params;
  return withOutboundAccess(req, clientId, { mutation: true }, async (ctx) => {
    const b = await readJsonObject(req);
    if (!b) return BAD_BODY();
    return fromResult(
      await createTrigger(ctx, {
        name: b.name,
        kind: b.kind,
        event_type: b.event_type,
        schedule: b.schedule,
        destination_id: b.destination_id,
        fields: b.fields,
        filters: b.filters,
        enabled: b.enabled,
        whatsapp_template: b.whatsapp_template,
        template_key: b.template_key,
      }),
      201,
    );
  });
}
