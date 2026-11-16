import { OUTBOUND_API_VERSION, OUTBOUND_EVENTS, BOOKING_CHANNELS } from "@worker/outbound/registry.js";
import { MAX_DESTINATIONS_PER_CLIENT, MAX_TRIGGERS_PER_CLIENT } from "@worker/outbound/constants.js";
import { json, withOutboundAccess } from "@/lib/outboundApi";

/**
 * GET /api/outbound/{clientId}/registry — the event catalog hooks-2 builds its screens from: every
 * event type with its Spanish label, description, entity, fields (personal flag) and default fields,
 * the filter keys it accepts, the booking channels, the envelope api_version and the per-client limits.
 */
export const dynamic = "force-dynamic";

export async function GET(req: Request, { params }: { params: Promise<{ clientId: string }> }): Promise<Response> {
  const { clientId } = await params;
  return withOutboundAccess(req, clientId, { mutation: false }, async () =>
    json({
      api_version: OUTBOUND_API_VERSION,
      events: OUTBOUND_EVENTS.map((e) => ({
        type: e.type,
        label: e.label,
        description: e.description,
        entity: e.entity,
        fields: e.fields.map((f) => ({ key: f.key, label: f.label, example: f.example, personal: "personal" in f && f.personal === true })),
        default_fields: e.defaultFields,
        filter_keys: e.filterKeys,
      })),
      booking_channels: BOOKING_CHANNELS,
      limits: { destinations: MAX_DESTINATIONS_PER_CLIENT, triggers: MAX_TRIGGERS_PER_CLIENT },
    }),
  );
}
