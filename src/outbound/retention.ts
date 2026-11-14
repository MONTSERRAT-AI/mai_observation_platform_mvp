import { query } from '../db/client.js';
import { PAYLOAD_RETENTION_DAYS, ROW_RETENTION_DAYS } from './constants.js';

/**
 * RETENTION — daily, idempotent, safe to run on several instances at once (every statement is a
 * set-based UPDATE/DELETE whose second run finds nothing).
 *
 *  > 30 days: the personal data goes — a finished delivery's payload + response excerpt, every
 *             attempt's response excerpt, and a fanned-out event's snapshot (emptied to {}).
 *  > 90 days: the rows go — deliveries (their attempts cascade), then events no delivery still
 *             references (a recent manual resend keeps its event alive).
 *  The config audit (outbound_config_audit) holds no personal data and is kept.
 *
 * Deletes are batched so no statement holds locks for long.
 */

const BATCH = 5000;

export interface RetentionResult {
  payloadsPurged: number;
  excerptsPurged: number;
  snapshotsPurged: number;
  deliveriesDeleted: number;
  eventsDeleted: number;
}

async function batched(sql: string, params: unknown[]): Promise<number> {
  let total = 0;
  for (;;) {
    const r = await query(sql, params);
    const n = r.rowCount ?? 0;
    total += n;
    if (n < BATCH) return total;
  }
}

export async function runRetentionOnce(): Promise<RetentionResult> {
  const payloadDays = PAYLOAD_RETENTION_DAYS;
  const rowDays = ROW_RETENTION_DAYS;
  const payloadsPurged = await batched(
    `UPDATE outbound_deliveries SET payload = NULL, last_response_excerpt = NULL, payload_purged_at = now()
      WHERE id IN (SELECT id FROM outbound_deliveries
                    WHERE created_at < now() - make_interval(days => $1) AND payload_purged_at IS NULL
                      AND status NOT IN ('pending', 'sending')
                    LIMIT ${BATCH})`,
    [payloadDays],
  );
  const excerptsPurged = await batched(
    `UPDATE outbound_delivery_attempts SET response_excerpt = NULL
      WHERE id IN (SELECT id FROM outbound_delivery_attempts
                    WHERE started_at < now() - make_interval(days => $1) AND response_excerpt IS NOT NULL
                    LIMIT ${BATCH})`,
    [payloadDays],
  );
  const snapshotsPurged = await batched(
    `UPDATE outbound_events SET snapshot = '{}'::jsonb, snapshot_purged_at = now()
      WHERE id IN (SELECT id FROM outbound_events
                    WHERE occurred_at < now() - make_interval(days => $1) AND snapshot_purged_at IS NULL
                      AND fanned_out_at IS NOT NULL
                    LIMIT ${BATCH})`,
    [payloadDays],
  );
  const deliveriesDeleted = await batched(
    `DELETE FROM outbound_deliveries
      WHERE id IN (SELECT id FROM outbound_deliveries
                    WHERE created_at < now() - make_interval(days => $1) AND status NOT IN ('pending', 'sending')
                    LIMIT ${BATCH})`,
    [rowDays],
  );
  const eventsDeleted = await batched(
    `DELETE FROM outbound_events e
      WHERE e.id IN (SELECT x.id FROM outbound_events x
                      WHERE x.occurred_at < now() - make_interval(days => $1) AND x.fanned_out_at IS NOT NULL
                        AND NOT EXISTS (SELECT 1 FROM outbound_deliveries d WHERE d.event_id = x.id)
                      LIMIT ${BATCH})`,
    [rowDays],
  );
  return { payloadsPurged, excerptsPurged, snapshotsPurged, deliveriesDeleted, eventsDeleted };
}
