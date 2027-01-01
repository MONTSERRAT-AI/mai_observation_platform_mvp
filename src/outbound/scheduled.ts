import { createHash } from 'node:crypto';
import { pool, query } from '../db/client.js';
import { getTrigger } from '../db/repositories/outbound.js';
import { buildEnvelope, selectData, type Envelope } from './payload.js';
import { REASON, anchorDef, invalidStatusReason, parseSchedule } from './schedule.js';
import { buildAppointmentSnapshot } from './snapshot.js';
import { noteTemplateAtSend } from '../whatsappMeta/service.js';

/**
 * SEND-TIME PAYLOAD of a scheduled delivery (hooks-3).
 *
 * Unlike an event delivery (snapshot frozen at event time), a scheduled delivery is built from
 * CURRENT data right before EVERY attempt — the first one and each retry. Before building, it
 * re-checks the occurrence: the entity still exists, is still in a valid status for the anchor, and
 * its anchor value is still EXACTLY the occurrence's (compared in SQL, at µs precision). Otherwise
 * the delivery is cancelled with a human reason ("La cita se canceló", "La cita cambió de hora") —
 * a retry never reminds someone of an appointment that no longer exists or moved.
 */

export interface ScheduledDeliveryRef {
  id: string;
  tenant_id: string;
  client_id: string;
  trigger_id: string | null;
  occurrence_key: string | null;
  entity_type: string | null;
  entity_id: string | null;
  fire_at: Date | null;
}

export type ScheduledBuild = { ok: true; payload: Envelope } | { ok: false; reason: string };

/** The envelope `id` of a scheduled occurrence: stable for (trigger, occurrence) — the same on every
 *  retry and on a manual resend, like an event id. A v4-shaped uuid from a SHA-256. */
export function occurrenceEventId(triggerId: string, occurrenceKey: string): string {
  const h = createHash('sha256').update(`${triggerId}|${occurrenceKey}`).digest('hex');
  const v = ((parseInt(h[16], 16) & 0x3) | 0x8).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${v}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** Hook for the WhatsApp template builder (added by whatsapp.ts) — returns the extra `data` block or
 *  a cancellation reason. Kept as an injected step so this file stays about the occurrence. */
export type DataDecorator = (input: {
  trigger: NonNullable<Awaited<ReturnType<typeof getTrigger>>>;
  snapshot: Record<string, string | number | null>;
  data: Envelope['data'];
}) => { ok: true; data: Envelope['data'] } | { ok: false; reason: string };

export async function buildScheduledPayload(d: ScheduledDeliveryRef, decorate?: DataDecorator): Promise<ScheduledBuild> {
  if (!d.trigger_id || !d.occurrence_key || !d.entity_id || d.entity_type !== 'appointment') return { ok: false, reason: REASON.gone };
  const trigger = await getTrigger(d.tenant_id, d.client_id, d.trigger_id);
  if (!trigger || !trigger.enabled) return { ok: false, reason: 'El disparador se desactivó o se eliminó.' };
  const parsed = parseSchedule(trigger.schedule);
  if (!parsed.ok) return { ok: false, reason: 'El disparador ya no tiene un momento válido.' };
  const def = anchorDef(parsed.value.anchor)!;

  // Status + "is the anchor still the occurrence's anchor" — compared in SQL against the stored
  // anchor_at (µs); a JS Date round-trip would lose precision. Tenant + client scoped.
  const check = await query<{ status: string; same_anchor: boolean }>(
    `SELECT a.status, (a.${def.column} IS NOT DISTINCT FROM d.anchor_at) AS same_anchor
       FROM outbound_deliveries d
       JOIN appointments a ON a.id = d.entity_id AND a.tenant_id = d.tenant_id AND a.client_id = d.client_id
      WHERE d.id = $1 AND d.tenant_id = $2 AND d.client_id = $3`,
    [d.id, d.tenant_id, d.client_id],
  );
  const row = check.rows[0];
  if (!row) return { ok: false, reason: REASON.gone };
  const invalid = invalidStatusReason(def, row.status);
  if (invalid) return { ok: false, reason: invalid };
  if (!row.same_anchor) return { ok: false, reason: REASON.moved };

  const built = await buildAppointmentSnapshot(pool, d.tenant_id, d.entity_id);
  if (!built || built.clientId !== d.client_id) return { ok: false, reason: REASON.gone };
  if (built.isTestData) return { ok: false, reason: REASON.testData };

  let data = selectData(built.snapshot, trigger.fields);
  if (decorate) {
    const r = decorate({ trigger, snapshot: built.snapshot, data });
    if (!r.ok) return { ok: false, reason: r.reason };
    data = r.data;
    // WA-1: a linked Meta template is re-checked against the cache on every build («Necesita
    // revisión»); never blocks the send.
    await noteTemplateAtSend(undefined, trigger);
  }
  const client = await query<{ name: string }>(`SELECT name FROM clients WHERE tenant_id = $1 AND id = $2`, [d.tenant_id, d.client_id]);
  return {
    ok: true,
    payload: buildEnvelope({
      eventId: occurrenceEventId(d.trigger_id, d.occurrence_key),
      deliveryId: d.id,
      type: def.payloadType,
      occurredAt: d.fire_at ?? new Date(),
      test: false,
      client: { id: d.client_id, name: client.rows[0]?.name ?? '' },
      trigger: { id: trigger.id, name: trigger.name, schedule: { anchor: parsed.value.anchor, offset_minutes: parsed.value.offset_minutes } },
      data,
    }),
  };
}
