import { OUTBOUND_API_VERSION } from './registry.js';
import { publicId } from './constants.js';
import type { Snapshot } from './snapshot.js';

/**
 * PAYLOAD — the versioned ENVELOPE and the data-minimized `data` block.
 *
 *   {
 *     "id": "evt_…", "delivery_id": "dlv_…", "type": "appointment.created",
 *     "api_version": "2026-11-01", "occurred_at": "…Z", "test": false,
 *     "client": { "id", "name" }, "trigger": { "id", "name" },
 *     "data": { …ONLY the trigger's selected fields, nested by entity… }
 *   }
 *
 * Never change this shape without bumping OUTBOUND_API_VERSION (registry.ts).
 *
 * EVENT triggers send the SNAPSHOT taken at event time (a payment recorded at $80.000 stays $80.000).
 * SCHEDULED triggers (hooks-3) build their `data` at SEND time from live records (scheduled.ts),
 * through the same selectData/buildEnvelope; their `type` is the anchor's payload type
 * (`appointment.reminder`, …) and `trigger.schedule` names the anchor + offset.
 */

export interface Envelope {
  id: string;
  delivery_id: string;
  type: string;
  api_version: string;
  occurred_at: string;
  test: boolean;
  client: { id: string; name: string };
  /** `schedule` only on scheduled deliveries (hooks-3, additive): tells a 60-minute reminder from a
   *  24-hour one. */
  trigger: { id: string | null; name: string | null; schedule?: { anchor: string; offset_minutes: number } };
  data: Record<string, Record<string, unknown>>;
}

/** Keep only `fields` (in the snapshot) and nest "group.name" → data.group.name. */
export function selectData(snapshot: Snapshot, fields: readonly string[]): Envelope['data'] {
  const data: Envelope['data'] = {};
  for (const key of fields) {
    if (!Object.prototype.hasOwnProperty.call(snapshot, key)) continue;
    const dot = key.indexOf('.');
    if (dot <= 0) continue;
    const group = key.slice(0, dot);
    const name = key.slice(dot + 1);
    (data[group] ??= {})[name] = snapshot[key];
  }
  return data;
}

export function buildEnvelope(input: {
  eventId: string;
  deliveryId: string;
  type: string;
  occurredAt: Date;
  test: boolean;
  client: { id: string; name: string };
  trigger: Envelope['trigger'];
  data: Envelope['data'];
}): Envelope {
  return {
    id: publicId('evt', input.eventId),
    delivery_id: publicId('dlv', input.deliveryId),
    type: input.type,
    api_version: OUTBOUND_API_VERSION,
    occurred_at: new Date(input.occurredAt).toISOString(),
    test: input.test,
    client: { id: input.client.id, name: input.client.name },
    trigger: input.trigger.schedule
      ? { id: input.trigger.id, name: input.trigger.name, schedule: { anchor: input.trigger.schedule.anchor, offset_minutes: input.trigger.schedule.offset_minutes } }
      : { id: input.trigger.id, name: input.trigger.name },
    data: input.data,
  };
}

const ENVELOPE_ORDER: readonly (keyof Envelope)[] = ['id', 'delivery_id', 'type', 'api_version', 'occurred_at', 'test', 'client', 'trigger', 'data'];

/**
 * The exact bytes sent (and signed). The stored payload is jsonb, which does not keep key order, so
 * the top level is re-emitted in the documented order — deterministic, identical on every retry.
 */
export function serializeEnvelope(payload: Record<string, unknown>): string {
  const ordered: Record<string, unknown> = {};
  for (const k of ENVELOPE_ORDER) if (k in payload) ordered[k] = payload[k];
  for (const k of Object.keys(payload)) if (!(k in ordered)) ordered[k] = payload[k];
  return JSON.stringify(ordered);
}

/** A delivery's envelope with a NEW delivery id (a manual resend must not be dropped as a duplicate). */
export function withDeliveryId(payload: Record<string, unknown>, deliveryId: string): Record<string, unknown> {
  return { ...payload, delivery_id: publicId('dlv', deliveryId) };
}
