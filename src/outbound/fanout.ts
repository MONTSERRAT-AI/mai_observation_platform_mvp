import { randomUUID } from 'node:crypto';
import { withTransaction } from '../db/client.js';
import { FANOUT_BATCH } from './constants.js';
import { matchesFilters } from './filters.js';
import { buildEnvelope, selectData } from './payload.js';
import type { Snapshot } from './snapshot.js';
import { decorateWithWhatsapp } from './whatsapp.js';
import { noteTemplateAtSend } from '../whatsappMeta/service.js';

/**
 * FAN-OUT — turn outbox events into deliveries. A LOCAL query loop (it costs nothing on any
 * receiver; no HTTP here).
 *
 * One short transaction per batch: take un-fanned events with FOR UPDATE SKIP LOCKED (two worker
 * instances never take the same event), find the client's enabled EVENT triggers of that type whose
 * destination is ACTIVE and whose filters match the snapshot, insert one delivery each with
 * ON CONFLICT DO NOTHING on the (trigger_id, event_id) unique index, mark the events fanned out.
 * Commit. A crash before commit releases the locks and leaves the events for the next pass; the
 * unique index makes the re-run harmless.
 *
 * NEVER delivered (the event row stays, for audit): source = 'import' (an imported future booking
 * must never trigger "your appointment was booked") and is_test_data = true.
 *
 * Trigger edits apply to events that happen AFTER the edit: the payload is built here, frozen into
 * the delivery, and never rebuilt.
 */

interface EventRow {
  id: string;
  tenant_id: string;
  client_id: string;
  type: string;
  occurred_at: Date;
  snapshot: Snapshot;
  source: string;
  is_test_data: boolean;
  client_name: string;
}

interface CandidateTrigger {
  id: string;
  name: string;
  kind: string;
  event_type: string | null;
  schedule: unknown;
  whatsapp_template: Record<string, unknown> | null;
  filters: Record<string, unknown>;
  fields: string[];
  destination_id: string;
}

export interface FanoutResult {
  events: number;
  deliveries: number;
  skipped: number;
}

export async function runFanoutOnce(opts: { batch?: number; tenantId?: string } = {}): Promise<FanoutResult> {
  return withTransaction(async (client) => {
    const params: unknown[] = [opts.batch ?? FANOUT_BATCH];
    const scope = opts.tenantId ? (params.push(opts.tenantId), `AND e.tenant_id = $2`) : '';
    const events = await client.query<EventRow>(
      `SELECT e.id, e.tenant_id, e.client_id, e.type, e.occurred_at, e.snapshot, e.source, e.is_test_data, cl.name AS client_name
         FROM outbound_events e
         JOIN clients cl ON cl.id = e.client_id AND cl.tenant_id = e.tenant_id
        WHERE e.fanned_out_at IS NULL ${scope}
        ORDER BY e.occurred_at
        LIMIT $1
        FOR UPDATE OF e SKIP LOCKED`,
      params,
    );
    let deliveries = 0;
    let skipped = 0;
    for (const e of events.rows) {
      if (e.source === 'import' || e.is_test_data) {
        skipped += 1;
        continue;
      }
      const triggers = await client.query<CandidateTrigger>(
        `SELECT t.id, t.name, t.kind, t.event_type, t.schedule, t.whatsapp_template, t.filters, t.fields, t.destination_id
           FROM outbound_triggers t
           JOIN outbound_destinations d
             ON d.id = t.destination_id AND d.tenant_id = t.tenant_id AND d.client_id = t.client_id
          WHERE t.tenant_id = $1 AND t.client_id = $2 AND t.kind = 'event' AND t.event_type = $3
            AND t.enabled AND t.deleted_at IS NULL
            AND d.status = 'active' AND d.deleted_at IS NULL`,
        [e.tenant_id, e.client_id, e.type],
      );
      for (const t of triggers.rows) {
        if (!matchesFilters(t.filters, e.snapshot)) continue;
        const deliveryId = randomUUID();
        // hooks-3: a trigger with a WhatsApp template adds data.whatsapp; a contact it can't be
        // built for (no WhatsApp, a required param empty) is recorded as cancelled with the reason.
        const wa = decorateWithWhatsapp(t, e.snapshot, selectData(e.snapshot, t.fields));
        if (!wa.ok) {
          const ins = await client.query(
            `INSERT INTO outbound_deliveries (id, tenant_id, client_id, trigger_id, destination_id, event_id, status, last_error)
             VALUES ($1, $2, $3, $4, $5, $6, 'cancelled', $7)
             ON CONFLICT (trigger_id, event_id) WHERE is_test = false AND resent_from_delivery_id IS NULL AND occurrence_key IS NULL
             DO NOTHING`,
            [deliveryId, e.tenant_id, e.client_id, t.id, t.destination_id, e.id, wa.reason],
          );
          skipped += ins.rowCount ?? 0;
          continue;
        }
        // WA-1: re-check a linked Meta template against the cache («Necesita revisión»). Outside this
        // transaction (pool) on purpose: it never throws and can never abort the fan-out.
        if (t.whatsapp_template) await noteTemplateAtSend(undefined, { ...t, tenant_id: e.tenant_id, client_id: e.client_id });
        const payload = buildEnvelope({
          eventId: e.id,
          deliveryId,
          type: e.type,
          occurredAt: e.occurred_at,
          test: false,
          client: { id: e.client_id, name: e.client_name },
          trigger: { id: t.id, name: t.name },
          data: wa.data,
        });
        const ins = await client.query(
          `INSERT INTO outbound_deliveries (id, tenant_id, client_id, trigger_id, destination_id, event_id, payload)
           VALUES ($1, $2, $3, $4, $5, $6, $7)
           ON CONFLICT (trigger_id, event_id) WHERE is_test = false AND resent_from_delivery_id IS NULL AND occurrence_key IS NULL
           DO NOTHING`,
          [deliveryId, e.tenant_id, e.client_id, t.id, t.destination_id, e.id, JSON.stringify(payload)],
        );
        deliveries += ins.rowCount ?? 0;
      }
    }
    if (events.rows.length > 0) {
      await client.query(`UPDATE outbound_events SET fanned_out_at = now() WHERE id = ANY($1::uuid[])`, [events.rows.map((e) => e.id)]);
    }
    return { events: events.rows.length, deliveries, skipped };
  });
}
