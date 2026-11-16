import type { MigrationBuilder } from 'node-pg-migrate';

/**
 * HOOKS-3 — OUTBOUND WEBHOOKS: SCHEDULED TRIGGERS + WHATSAPP TEMPLATES. Additive on top of
 * 1843 (hooks-1); nothing existing changes meaning.
 *
 *  appointments.completed_at     — the instant an appointment became `completed` (set by setStatus,
 *                                  the ONE status write; `completed` is terminal, so it never moves).
 *                                  The anchor of "after the appointment is completed" triggers.
 *                                  Backfilled only for the last 8 days from appointment_events
 *                                  (the longest offset is 7 days + a 24 h deadline; older values can
 *                                  never be an anchor again, so they are left NULL).
 *  outbound_triggers.whatsapp_template — optional WhatsApp Cloud API template mapping (jsonb object).
 *  outbound_triggers.enabled_at  — the last time the trigger was enabled. A scheduled trigger never
 *                                  fires an occurrence whose fire time is before it ("no backfill").
 *  outbound_deliveries.{entity_type, entity_id, anchor_at, fire_at}
 *                                — what a SCHEDULED delivery is about: the occurrence
 *                                  (trigger, entity, anchor value). `occurrence_key` (reserved in
 *                                  1843) = "<entity_type>:<entity_id>:<anchor_at µs UTC>".
 *  outbound_deliveries_occurrence_key — THE scheduled guarantee: one automatic delivery per
 *                                  (trigger, occurrence). A rescheduled appointment has a new
 *                                  anchor_at, hence a new key, hence its own reminder.
 *
 * Scheduled deliveries have no outbox event, so the "real delivery" CHECK accepts an occurrence in
 * place of an event.
 */
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    ALTER TABLE appointments ADD COLUMN completed_at timestamptz;
    CREATE INDEX appointments_completed_at_idx ON appointments (tenant_id, client_id, completed_at)
      WHERE completed_at IS NOT NULL;
    UPDATE appointments a
       SET completed_at = ev.at
      FROM (SELECT appointment_id, max(created_at) AS at
              FROM appointment_events
             WHERE event_type = 'appointment_completed' AND created_at > now() - interval '8 days'
             GROUP BY appointment_id) ev
     WHERE a.id = ev.appointment_id AND a.status = 'completed' AND a.completed_at IS NULL;

    ALTER TABLE outbound_triggers
      ADD COLUMN whatsapp_template jsonb
        CONSTRAINT outbound_triggers_whatsapp_template_shape
        CHECK (whatsapp_template IS NULL OR jsonb_typeof(whatsapp_template) = 'object'),
      ADD COLUMN enabled_at timestamptz;
    UPDATE outbound_triggers SET enabled_at = updated_at WHERE enabled AND enabled_at IS NULL;
    -- The scheduler's lookup: every live, enabled scheduled trigger.
    CREATE INDEX outbound_triggers_scheduled_idx ON outbound_triggers (tenant_id, client_id)
      WHERE kind = 'scheduled' AND enabled AND deleted_at IS NULL;

    ALTER TABLE outbound_deliveries
      ADD COLUMN entity_type text CHECK (entity_type IS NULL OR char_length(entity_type) <= 40),
      ADD COLUMN entity_id uuid,
      ADD COLUMN anchor_at timestamptz,
      ADD COLUMN fire_at timestamptz,
      ADD CONSTRAINT outbound_deliveries_occurrence_shape
        CHECK (occurrence_key IS NULL OR (entity_type IS NOT NULL AND entity_id IS NOT NULL AND anchor_at IS NOT NULL AND fire_at IS NOT NULL));
    ALTER TABLE outbound_deliveries DROP CONSTRAINT outbound_deliveries_real_shape;
    ALTER TABLE outbound_deliveries ADD CONSTRAINT outbound_deliveries_real_shape
      CHECK (is_test OR (trigger_id IS NOT NULL AND (event_id IS NOT NULL OR occurrence_key IS NOT NULL)));
    CREATE UNIQUE INDEX outbound_deliveries_occurrence_key
      ON outbound_deliveries (trigger_id, occurrence_key)
      WHERE is_test = false AND resent_from_delivery_id IS NULL AND occurrence_key IS NOT NULL;
  `);
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    DROP INDEX IF EXISTS outbound_deliveries_occurrence_key;
    -- Scheduled deliveries cannot satisfy the hooks-1 shape (they have no event).
    DELETE FROM outbound_deliveries WHERE is_test = false AND event_id IS NULL;
    ALTER TABLE outbound_deliveries DROP CONSTRAINT outbound_deliveries_real_shape;
    ALTER TABLE outbound_deliveries ADD CONSTRAINT outbound_deliveries_real_shape
      CHECK (is_test OR (trigger_id IS NOT NULL AND event_id IS NOT NULL));
    ALTER TABLE outbound_deliveries DROP CONSTRAINT IF EXISTS outbound_deliveries_occurrence_shape;
    ALTER TABLE outbound_deliveries DROP COLUMN fire_at, DROP COLUMN anchor_at, DROP COLUMN entity_id, DROP COLUMN entity_type;
    DROP INDEX IF EXISTS outbound_triggers_scheduled_idx;
    ALTER TABLE outbound_triggers DROP COLUMN enabled_at, DROP COLUMN whatsapp_template;
    DROP INDEX IF EXISTS appointments_completed_at_idx;
    ALTER TABLE appointments DROP COLUMN completed_at;
  `);
}
