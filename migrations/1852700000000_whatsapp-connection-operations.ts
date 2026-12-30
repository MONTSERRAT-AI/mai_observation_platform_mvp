import type { MigrationBuilder } from 'node-pg-migrate';

/**
 * saas-C2 — the staff operations on a WhatsApp connection are recorded in the SAME history as the
 * checks, health reviews, test sends and signup steps. ADDITIVE: one widened CHECK. No row is touched.
 *
 * `inbox_channel_connection_log.source` accepts:
 *  - 'namespace'  — the connection's n8n thread namespace set or cleared (pieza C2-1);
 *  - 'activation' — the connection deactivated without deleting it, or reactivated (pieza C2-2);
 *  - 'entry'      — the number's message entry moved to MAI, returned to n8n or restored (pieza C2-4).
 * Each operation is its own PR; the three values ship here together so the pieces never race on
 * migration numbers. A value no code writes yet is harmless.
 */
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    ALTER TABLE inbox_channel_connection_log DROP CONSTRAINT inbox_channel_connection_log_source_check;
    ALTER TABLE inbox_channel_connection_log ADD CONSTRAINT inbox_channel_connection_log_source_check
      CHECK (source IN ('check','health_token','health_number','test_send','signup','namespace','activation','entry'));
  `);
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    DELETE FROM inbox_channel_connection_log WHERE source IN ('namespace','activation','entry');
    ALTER TABLE inbox_channel_connection_log DROP CONSTRAINT inbox_channel_connection_log_source_check;
    ALTER TABLE inbox_channel_connection_log ADD CONSTRAINT inbox_channel_connection_log_source_check
      CHECK (source IN ('check','health_token','health_number','test_send','signup'));
  `);
}
