import { OUTBOUND_PRESETS } from "@worker/outbound/presets.js";
import { json, withOutboundAccess } from "@/lib/outboundApi";

/**
 * GET /api/outbound/{clientId}/presets — «Plantillas listas» (hooks-3): ready-made triggers with their
 * default config (schedule, fields, default WhatsApp mappings by {{n}}). The stepper prefills from
 * one; the business still chooses the destination and pastes its own approved template name + text.
 */
export const dynamic = "force-dynamic";

export async function GET(req: Request, { params }: { params: Promise<{ clientId: string }> }): Promise<Response> {
  const { clientId } = await params;
  return withOutboundAccess(req, clientId, { mutation: false }, async () => json({ presets: OUTBOUND_PRESETS }));
}
