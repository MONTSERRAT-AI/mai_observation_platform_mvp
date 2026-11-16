import { getDestination } from "@worker/db/repositories/outbound.js";
import { deleteDestination, destinationView, updateDestination } from "@worker/outbound/service.js";
import { BAD_BODY, fromResult, json, readJsonObject, uuidParam, withOutboundAccess } from "@/lib/outboundApi";

/**
 * GET    /api/outbound/{clientId}/destinations/{id}
 * PATCH  /api/outbound/{clientId}/destinations/{id} {name?, url?} — the URL is re-validated (SSRF policy).
 * DELETE /api/outbound/{clientId}/destinations/{id} — refused (409) while an enabled trigger uses it.
 */
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ clientId: string; destinationId: string }> };
const notFound = () => json({ error: "No encontrado." }, 404);

export async function GET(req: Request, { params }: Ctx): Promise<Response> {
  const { clientId, destinationId } = await params;
  return withOutboundAccess(req, clientId, { mutation: false }, async (ctx) => {
    const id = uuidParam(destinationId);
    const row = id ? await getDestination(ctx.tenantId, ctx.clientId, id) : null;
    return row ? json(destinationView(row)) : notFound();
  });
}

export async function PATCH(req: Request, { params }: Ctx): Promise<Response> {
  const { clientId, destinationId } = await params;
  return withOutboundAccess(req, clientId, { mutation: true }, async (ctx) => {
    const id = uuidParam(destinationId);
    if (!id) return notFound();
    const body = await readJsonObject(req);
    if (!body) return BAD_BODY();
    return fromResult(await updateDestination(ctx, id, { name: body.name, url: body.url }));
  });
}

export async function DELETE(req: Request, { params }: Ctx): Promise<Response> {
  const { clientId, destinationId } = await params;
  return withOutboundAccess(req, clientId, { mutation: true }, async (ctx) => {
    const id = uuidParam(destinationId);
    if (!id) return notFound();
    return fromResult(await deleteDestination(ctx, id));
  });
}
