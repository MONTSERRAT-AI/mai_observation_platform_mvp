import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { query, withTransaction } from '../db/client.js';
import { INTERNAL_REMINDER } from './reminderRoute.js';
import { matchesFilters } from './filters.js';
import {
  MISSED_LOOKBACK_MS,
  SCHEDULER_BATCH_PER_TRIGGER,
  anchorDef,
  decideOccurrence,
  occurrenceKey,
  parseSchedule,
  type AnchorDef,
  type Schedule,
  type ScheduledEntity,
} from './schedule.js';
import { TEST_CONTACT_SQL, bookingChannelOf, type Snapshot } from './snapshot.js';

/**
 * THE SCHEDULER — turns due OCCURRENCES of scheduled triggers into deliveries (hooks-3). A LOCAL
 * query loop every 60 s: it never calls a receiver; the dispatcher sends what this creates.
 *
 * Per enabled scheduled trigger whose destination is ACTIVE (one short transaction each, the trigger
 * row taken FOR UPDATE SKIP LOCKED so two worker instances split the work):
 *   find the entity rows whose occurrence is due —
 *     fire_at = anchor + offset ≤ now,
 *     fire_at ≥ the trigger's enabled_at          (no backfill),
 *     deadline > now − 24 h                       (catch-up: still sendable, or missed recently),
 *     the trigger's filters match                 (same evaluator as hooks-1),
 *     no automatic delivery for (trigger, occurrence_key) yet;
 *   decide (schedule.ts decideOccurrence) and INSERT one delivery per occurrence with
 *   ON CONFLICT (trigger_id, occurrence_key) DO NOTHING — the unique index is the guarantee that an
 *   occurrence is never delivered twice, whatever runs in parallel.
 *
 * Every decision is RECORDED, sent or not: a cancelled/no-show appointment, a test contact, a booking
 * made after the reminder time, quiet hours, a deadline missed while the worker was down — each lands
 * in the Entregas log as `cancelled` / `expired` with a plain-Spanish reason.
 *
 * IMPORTED appointments are included on purpose (scaling-todo): reminders select from the
 * appointments table by time and do NOT reuse the event fan-out's `source = 'import'` exclusion.
 * Test data (NOT_TEST: a contact named TEST or a test-ad origin) is excluded — recorded as cancelled.
 *
 * The payload is NOT built here: it is built from live data right before each attempt (scheduled.ts).
 */

interface TriggerRowLite {
  id: string;
  tenant_id: string;
  client_id: string;
  schedule: unknown;
  filters: Record<string, unknown>;
  destination_id: string | null;
  enabled_at: Date | null;
}

interface CandidateRow {
  id: string;
  status: string;
  created_at: Date;
  anchor_at: Date;
  /** The anchor at full µs precision (UTC text) — the occurrence key and the stored anchor_at. */
  anchor_text: string;
  timezone: string;
  is_test: boolean;
  origin: string;
  has_source_conversation: boolean;
  service_id: string;
  staff_id: string;
  site_id: string;
}

/**
 * ENTITY SOURCES — how to list one entity's due occurrences for an anchor column. The appointment
 * source is the only one this phase ships; a contact / conversation anchor adds its own source.
 * `$1` tenant, `$2` client, `$3` offset minutes, `$4` enabled_at, `$5` lookback ms, `$6` trigger id,
 * `$7` limit. Must return CandidateRow columns.
 */
const ENTITY_SOURCES: Record<ScheduledEntity, (def: AnchorDef) => string> = {
  appointment: (def) => {
    const anchor = `a.${def.column}`;
    const fire = `(${anchor} + ($3::int * interval '1 minute'))`;
    const deadline = def.deadline.kind === 'anchor' ? anchor : `(${fire} + (${def.deadline.ms}::bigint * interval '1 millisecond'))`;
    return `
      SELECT a.id, a.status, a.created_at, ${anchor} AS anchor_at,
             to_char(${anchor} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS anchor_text,
             s.timezone, COALESCE(${TEST_CONTACT_SQL}, false) AS is_test,
             a.origin, a.source_conversation_id IS NOT NULL AS has_source_conversation,
             a.service_id, a.staff_id, a.site_id
        FROM appointments a
        JOIN sites s ON s.id = a.site_id AND s.tenant_id = a.tenant_id
        LEFT JOIN contacts ct ON ct.id = a.contact_id AND ct.tenant_id = a.tenant_id AND ct.client_id = a.client_id
       WHERE a.tenant_id = $1 AND a.client_id = $2 AND ${anchor} IS NOT NULL
         AND ${fire} <= now()
         AND ${fire} >= $4::timestamptz
         AND ${deadline} > now() - ($5::bigint * interval '1 millisecond')
         AND NOT EXISTS (
           SELECT 1 FROM outbound_deliveries d
            WHERE d.trigger_id = $6 AND d.is_test = false AND d.resent_from_delivery_id IS NULL
              AND d.occurrence_key = 'appointment:' || a.id || ':' || to_char(${anchor} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'))
       ORDER BY ${fire}
       LIMIT $7`;
  },
};

/** The fields the hooks-1 filters read, from a candidate row (no full snapshot needed to filter). */
function filterSnapshot(r: CandidateRow): Snapshot {
  return {
    'appointment.booking_channel': bookingChannelOf(r.origin, r.has_source_conversation),
    'service.id': r.service_id,
    'staff.id': r.staff_id,
    'site.id': r.site_id,
  };
}

export interface SchedulerResult {
  triggers: number;
  scheduled: number;
  cancelled: number;
  expired: number;
}

async function scheduleTrigger(c: PoolClient, t: TriggerRowLite, schedule: Schedule, def: AnchorDef, now: Date, res: SchedulerResult): Promise<void> {
  const rows = await c.query<CandidateRow>(ENTITY_SOURCES[def.entity](def), [
    t.tenant_id,
    t.client_id,
    schedule.offset_minutes,
    t.enabled_at,
    MISSED_LOOKBACK_MS,
    t.id,
    SCHEDULER_BATCH_PER_TRIGGER,
  ]);
  for (const r of rows.rows) {
    if (!matchesFilters(t.filters, filterSnapshot(r))) continue;
    const d = decideOccurrence(
      def,
      schedule,
      { status: r.status, createdAt: new Date(r.created_at), anchor: new Date(r.anchor_at), isTestData: r.is_test, timeZone: r.timezone },
      now,
    );
    const status = d.kind === 'send' ? 'pending' : d.kind;
    const ins = await c.query(
      `INSERT INTO outbound_deliveries (id, tenant_id, client_id, trigger_id, destination_id, occurrence_key, entity_type, entity_id,
                                        anchor_at, fire_at, status, next_attempt_at, deadline_at, last_error)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::timestamptz, $10, $11, $12, $13, $14)
       ON CONFLICT (trigger_id, occurrence_key) WHERE is_test = false AND resent_from_delivery_id IS NULL AND occurrence_key IS NOT NULL
       DO NOTHING`,
      [
        randomUUID(),
        t.tenant_id,
        t.client_id,
        t.id,
        t.destination_id,
        occurrenceKey(def.entity, r.id, r.anchor_text),
        def.entity,
        r.id,
        r.anchor_text,
        d.fireAt,
        status,
        d.kind === 'send' ? d.sendAt : now,
        d.deadline,
        d.kind === 'send' ? null : d.reason,
      ],
    );
    if (!ins.rowCount) continue;
    if (d.kind === 'send') res.scheduled += 1;
    else if (d.kind === 'cancelled') res.cancelled += 1;
    else res.expired += 1;
  }
}

export async function runSchedulerOnce(opts: { tenantId?: string; now?: () => Date } = {}): Promise<SchedulerResult> {
  const res: SchedulerResult = { triggers: 0, scheduled: 0, cancelled: 0, expired: 0 };
  const params: unknown[] = [];
  const scope = opts.tenantId ? (params.push(opts.tenantId), 'AND t.tenant_id = $1') : '';
  const triggers = await query<{ id: string }>(
    `SELECT t.id FROM outbound_triggers t
       LEFT JOIN outbound_destinations ds ON ds.id = t.destination_id AND ds.tenant_id = t.tenant_id AND ds.client_id = t.client_id
      WHERE t.kind = 'scheduled' AND t.enabled AND t.deleted_at IS NULL
        AND ((ds.status = 'active' AND ds.deleted_at IS NULL) OR ${INTERNAL_REMINDER}) ${scope}
      ORDER BY t.id`,
    params,
  );
  for (const { id } of triggers.rows) {
    await withTransaction(async (c) => {
      // Re-read under a row lock (SKIP LOCKED: another instance is doing this trigger right now).
      const locked = await c.query<TriggerRowLite>(
        `SELECT t.id, t.tenant_id, t.client_id, t.schedule, t.filters, t.enabled_at,
                CASE WHEN ${INTERNAL_REMINDER} THEN NULL ELSE t.destination_id END AS destination_id
           FROM outbound_triggers t
           LEFT JOIN outbound_destinations ds ON ds.id=t.destination_id AND ds.tenant_id=t.tenant_id AND ds.client_id=t.client_id
          WHERE t.id = $1 AND t.kind = 'scheduled' AND t.enabled AND t.deleted_at IS NULL
            AND ((ds.status = 'active' AND ds.deleted_at IS NULL) OR ${INTERNAL_REMINDER})
          FOR UPDATE OF t SKIP LOCKED`,
        [id],
      );
      const t = locked.rows[0];
      if (!t || !t.enabled_at) return;
      const parsed = parseSchedule(t.schedule);
      if (!parsed.ok) return; // validated on save; a row that no longer parses is skipped, never guessed
      const def = anchorDef(parsed.value.anchor)!;
      res.triggers += 1;
      await scheduleTrigger(c, t, parsed.value, def, opts.now ? opts.now() : new Date(), res);
    });
  }
  return res;
}
