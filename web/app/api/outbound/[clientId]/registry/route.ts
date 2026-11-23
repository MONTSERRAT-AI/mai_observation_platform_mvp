import { OUTBOUND_API_VERSION, OUTBOUND_EVENTS, BOOKING_CHANNELS, payloadTypeDef, type OutboundEventDef } from "@worker/outbound/registry.js";
import { ANCHORS, MAX_OFFSET_MINUTES, MIN_OFFSET_MINUTES } from "@worker/outbound/schedule.js";
import { QUICK_REPLY_MAX, QUICK_REPLY_PAYLOAD_MAX, QUICK_REPLY_TOKENS, WHATSAPP_LANGUAGES } from "@worker/outbound/whatsapp.js";
import { MAX_DESTINATIONS_PER_CLIENT, MAX_TRIGGERS_PER_CLIENT } from "@worker/outbound/constants.js";
import { BUTTON_ACTIONS } from "@worker/outbound/buttonActions.js";
import { json, withOutboundAccess } from "@/lib/outboundApi";

/**
 * GET /api/outbound/{clientId}/registry — the event catalog hooks-2 builds its screens from: every
 * event type with its Spanish label, description, entity, fields (personal flag) and default fields,
 * the filter keys it accepts, the booking channels, the envelope api_version and the per-client limits.
 * hooks-3: `anchors` (scheduled triggers: label, allowed direction, offsets, defaults, and the catalog of
 * their payload type) and `whatsapp` (languages, quick-reply limits and tokens; WA-1: button_actions).
 */
/** One field on the wire. wa-2: `technical` (listed under «Técnico») and `human` (the field a
 *  customer should read instead of this raw timestamp) — both only when set. */
const fieldOf = (f: OutboundEventDef["fields"][number]) => ({
  key: f.key,
  label: f.label,
  example: f.example,
  personal: f.personal === true,
  ...(f.technical ? { technical: true } : {}),
  ...(f.human ? { human: f.human } : {}),
});

const catalogOf = (e: OutboundEventDef) => ({
  fields: e.fields.map(fieldOf),
  default_fields: e.defaultFields,
  filter_keys: e.filterKeys,
});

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
        fields: e.fields.map(fieldOf),
        default_fields: e.defaultFields,
        filter_keys: e.filterKeys,
      })),
      anchors: ANCHORS.map((a) => {
        const def = payloadTypeDef(a.payloadType)!;
        return {
          key: a.key,
          label: a.label,
          type: a.payloadType,
          type_label: def.label,
          description: def.description,
          entity: a.entity,
          direction: a.direction,
          min_offset_minutes: MIN_OFFSET_MINUTES,
          max_offset_minutes: MAX_OFFSET_MINUTES,
          default_offset_minutes: a.defaultOffsetMinutes,
          default_skip_if_created_after_fire: a.defaultSkipIfCreatedAfterFire,
          default_quiet_hours: a.defaultQuietHours,
          ...catalogOf(def),
        };
      }),
      whatsapp: {
        languages: WHATSAPP_LANGUAGES,
        default_language: "es_CO",
        quick_reply_max: QUICK_REPLY_MAX,
        quick_reply_payload_max: QUICK_REPLY_PAYLOAD_MAX,
        quick_reply_tokens: QUICK_REPLY_TOKENS,
        // WA-1: what a quick-reply button can do (label for the select; payload only for «Ver detalles técnicos»).
        button_actions: BUTTON_ACTIONS.map((a) => ({ key: a.key, label: a.label, payload: a.payload, entities: a.entities })),
      },
      booking_channels: BOOKING_CHANNELS,
      limits: { destinations: MAX_DESTINATIONS_PER_CLIENT, triggers: MAX_TRIGGERS_PER_CLIENT },
    }),
  );
}
