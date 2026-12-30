import type { MigrationBuilder } from 'node-pg-migrate';

/**
 * saas-ES coexistence follow-up — edits and deletions whose original message is not in MAI (yet).
 * ADDITIVE:
 *  - inbox_channel_pending_updates: an edit/delete made in the WhatsApp Business app (an echo) or found
 *    in the imported history, whose original message MAI does not have. It waits here, encrypted (it can
 *    carry the new text), and is applied the moment the original arrives (src/inboxChannels/coexistenceIngress.ts).
 *    `noticed_at` = a notice about it was left in the connection's history (once).
 *  - connection-log source 'whatsapp_app' for that notice («Sincronización con WhatsApp Business»).
 * No existing row is touched.
 */
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    CREATE TABLE inbox_channel_pending_updates (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), account_id uuid NOT NULL, tenant_id uuid NOT NULL, client_id uuid NOT NULL,
      conversation_ref text NOT NULL CHECK (length(conversation_ref) BETWEEN 1 AND 200),
      original_message_id text NOT NULL CHECK (length(original_message_id) BETWEEN 1 AND 240),
      update_id text NOT NULL CHECK (length(update_id) BETWEEN 1 AND 240),
      original_sender text NOT NULL CHECK (original_sender IN ('user','human_agent')),
      action text NOT NULL CHECK (action IN ('edit','revoke')),
      origin text NOT NULL CHECK (origin IN ('history','app_echo','live')),
      payload_encrypted text,
      occurred_at timestamptz NOT NULL,
      noticed_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (account_id, update_id),
      FOREIGN KEY (account_id, tenant_id, client_id) REFERENCES inbox_channel_accounts(id, tenant_id, client_id) ON DELETE CASCADE
    );
    CREATE INDEX inbox_channel_pending_updates_original ON inbox_channel_pending_updates(account_id, original_message_id);
    ALTER TABLE inbox_channel_connection_log DROP CONSTRAINT inbox_channel_connection_log_source_check;
    ALTER TABLE inbox_channel_connection_log ADD CONSTRAINT inbox_channel_connection_log_source_check
      CHECK (source IN ('check','health_token','health_number','test_send','signup','namespace','activation','entry','meta_notice','whatsapp_app'));
  `);
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    DELETE FROM inbox_channel_connection_log WHERE source = 'whatsapp_app';
    ALTER TABLE inbox_channel_connection_log DROP CONSTRAINT inbox_channel_connection_log_source_check;
    ALTER TABLE inbox_channel_connection_log ADD CONSTRAINT inbox_channel_connection_log_source_check
      CHECK (source IN ('check','health_token','health_number','test_send','signup','namespace','activation','entry','meta_notice'));
    DROP TABLE inbox_channel_pending_updates;
  `);
}
