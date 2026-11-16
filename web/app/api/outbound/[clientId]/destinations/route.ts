import { listDestinations } from "@worker/db/repositories/outbound.js";
import { createDestination, destinationView } from "@worker/outbound/service.js";
import { BAD_BODY, fromResult, json, readJsonObject, withOutboundAccess } from "@/lib/outboundApi";

/**
 * GET  /api/outbound/{clientId}/destinations — list (never a secret).
 * POST /api/outbound/{clientId}/destinations {name, url} — create; the response carries the signing
 *      secret ONCE (`secret`, whsec_…). No route ever returns it again.
 */
export const dynamic = "force-dynamic";

export async function GET(req: Request, { params }: { params: Promise<{ clientId: string }> }): Promise<Response> {
  const { clientId } = await params;
  return withOutboundAccess(req, clientId, { mutation: false }, async (ctx) =>
    json({ destinations: (await listDestinations(ctx.tenantId, ctx.clientId)).map(destinationView) }),
  );
}

export async function POST(req: Request, { params }: { params: Promise<{ clientId: string }> }): Promise<Response> {
  const { clientId } = await params;
  return withOutboundAccess(req, clientId, { mutation: true }, async (ctx) => {
    const body = await readJsonObject(req);
    if (!body) return BAD_BODY();
    return fromResult(await createDestination(ctx, { name: body.name, url: body.url }), 201);
  });
}
