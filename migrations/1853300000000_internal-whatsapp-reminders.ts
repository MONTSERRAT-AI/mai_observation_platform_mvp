import type { MigrationBuilder } from 'node-pg-migrate';

// Existing trigger destinations stay available for an explicit switch back.
// Only scheduled WhatsApp rules and real occurrences can use the per-business queue.
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    SET LOCAL lock_timeout = '5s';
    ALTER TABLE outbound_triggers
      ADD CONSTRAINT outbound_trigger_internal_whatsapp CHECK (
        destination_id IS NOT NULL OR (kind = 'scheduled' AND whatsapp_template IS NOT NULL)
      ) NOT VALID,
      ALTER COLUMN destination_id DROP NOT NULL;
    ALTER TABLE outbound_deliveries
      ADD CONSTRAINT outbound_delivery_internal_whatsapp CHECK (
        destination_id IS NOT NULL OR
        (NOT is_test AND trigger_id IS NOT NULL AND occurrence_key IS NOT NULL AND event_id IS NULL)
      ) NOT VALID,
      ALTER COLUMN destination_id DROP NOT NULL;
  `);
}

// Refuse a destructive rollback if native-only reminders have already been created.
export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    ALTER TABLE outbound_deliveries ALTER COLUMN destination_id SET NOT NULL,
      DROP CONSTRAINT outbound_delivery_internal_whatsapp;
    ALTER TABLE outbound_triggers ALTER COLUMN destination_id SET NOT NULL,
      DROP CONSTRAINT outbound_trigger_internal_whatsapp;
  `);
}
