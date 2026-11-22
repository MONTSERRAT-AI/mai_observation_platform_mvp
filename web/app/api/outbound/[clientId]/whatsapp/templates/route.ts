import { listTemplatesForClient } from "@worker/whatsappMeta/service.js";
import { json, withOutboundAccess } from "@/lib/outboundApi";

/**
 * WA-1 — GET /api/outbound/{clientId}/whatsapp/templates[?auto=1]
 *
 * The client's Meta templates FROM THE CACHE, each normalized (header / body + variables with Meta's
 * examples / buttons / footer) with `usable` and, when not, the Spanish `reason`; plus the masked
 * connection. `auto=1` (the WhatsApp step opening) refreshes from Meta first when the cache is older
 * than 10 minutes; a failed refresh still returns the cached list with `refresh_error`.
 */
export const dynamic = "force-dynamic";

export async function GET(req: Request, { params }: { params: Promise<{ clientId: string }> }): Promise<Response> {
  const { clientId } = await params;
  const auto = new URL(req.url).searchParams.get("auto") === "1";
  return withOutboundAccess(req, clientId, { mutation: false }, async (ctx) => json(await listTemplatesForClient(ctx, { auto })));
}
