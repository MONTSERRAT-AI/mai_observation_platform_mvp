import type { MigrationBuilder } from 'node-pg-migrate';

/**
 * saas-ES — a message from Meta's own official WhatsApp account («WhatsApp Business», e.g. «Continue
 * setting up your account») is not a customer: it is never registered as a contact or conversation
 * and is kept as a notice in the connection's history instead (src/inboxChannels/metaOfficialSender.ts).
 * ADDITIVE: one widened CHECK, keeping every value of 1852700000000. No row is touched.
 */
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    ALTER TABLE inbox_channel_connection_log DROP CONSTRAINT inbox_channel_connection_log_source_check;
    ALTER TABLE inbox_channel_connection_log ADD CONSTRAINT inbox_channel_connection_log_source_check
      CHECK (source IN ('check','health_token','health_number','test_send','signup','namespace','activation','entry','meta_notice'));
  `);
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    DELETE FROM inbox_channel_connection_log WHERE source = 'meta_notice';
    ALTER TABLE inbox_channel_connection_log DROP CONSTRAINT inbox_channel_connection_log_source_check;
    ALTER TABLE inbox_channel_connection_log ADD CONSTRAINT inbox_channel_connection_log_source_check
      CHECK (source IN ('check','health_token','health_number','test_send','signup','namespace','activation','entry'));
  `);
}
