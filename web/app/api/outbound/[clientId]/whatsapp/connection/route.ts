import { deleteConnection, getConnectionState, saveConnection } from "@worker/whatsappMeta/service.js";
import { BAD_BODY, fromWaResult, json, readJsonObject, withOutboundAccess } from "@/lib/outboundApi";

/**
 * WA-1 — the client's WhatsApp (Meta) template-management connection.
 *
 * GET    /api/outbound/{clientId}/whatsapp/connection → {connected:false} or the MASKED view
 *        (waba id/name, token_hint «…abcd», status ok|invalid|unchecked, last check, catalog counts).
 *        The token is never returned.
 * PUT    {waba_id, access_token} → validated against Meta (GET /{waba} + GET /{waba}/message_templates)
 *        BEFORE anything is stored; 422 with the Spanish reason when Meta refuses; then stored
 *        encrypted and the catalog is fetched.
 * DELETE → removes the token and the cached catalog.
 *
 * Gate: withOutboundAccess (agency + the client's Dueño, `automations.outbound.manage`; mutations
 * same-origin). Never cached.
 */
export const dynamic = "force-dynamic";

export async function GET(req: Request, { params }: { params: Promise<{ clientId: string }> }): Promise<Response> {
  const { clientId } = await params;
  return withOutboundAccess(req, clientId, { mutation: false }, async (ctx) => json(await getConnectionState(ctx)));
}

export async function PUT(req: Request, { params }: { params: Promise<{ clientId: string }> }): Promise<Response> {
  const { clientId } = await params;
  return withOutboundAccess(req, clientId, { mutation: true }, async (ctx) => {
    const b = await readJsonObject(req);
    if (!b) return BAD_BODY();
    return fromWaResult(await saveConnection(ctx, { waba_id: b.waba_id, access_token: b.access_token }));
  });
}

export async function DELETE(req: Request, { params }: { params: Promise<{ clientId: string }> }): Promise<Response> {
  const { clientId } = await params;
  return withOutboundAccess(req, clientId, { mutation: true }, async (ctx) => fromWaResult(await deleteConnection(ctx)));
}
