import type { MigrationBuilder } from 'node-pg-migrate';

/** New connector only; no legacy credentials, ownership or message timestamps are rewritten. */
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    ALTER TABLE inbox_channel_accounts ADD COLUMN catalog_authorized_at timestamptz;
    CREATE TABLE inbox_channel_coexistence (
      account_id uuid PRIMARY KEY, tenant_id uuid NOT NULL, client_id uuid NOT NULL,
      authorized_at timestamptz NOT NULL DEFAULT now(),
      contacts_state text NOT NULL DEFAULT 'not_requested', history_state text NOT NULL DEFAULT 'not_requested',
      contacts_request_id text, history_request_id text,
      history_progress integer NOT NULL DEFAULT 0 CHECK(history_progress BETWEEN 0 AND 100),
      issue text CHECK(issue IS NULL OR char_length(issue)<=500), updated_at timestamptz NOT NULL DEFAULT now(),
      CHECK(contacts_state IN ('not_requested','requesting','requested','receiving','unknown','error')),
      CHECK(history_state IN ('not_requested','requesting','requested','receiving','complete','not_authorized','unknown','error')),
      FOREIGN KEY(account_id,tenant_id,client_id) REFERENCES inbox_channel_accounts(id,tenant_id,client_id) ON DELETE CASCADE
    );
    CREATE TABLE inbox_channel_sync_events (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), account_id uuid NOT NULL, tenant_id uuid NOT NULL, client_id uuid NOT NULL,
      event_key text NOT NULL, field text NOT NULL CHECK(field IN ('history','smb_app_state_sync','smb_message_echoes','account_update','message_update','unsupported_message')),
      payload_encrypted text, occurred_at timestamptz NOT NULL,
      state text NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','processing','done','error')),
      attempts integer NOT NULL DEFAULT 0, available_at timestamptz NOT NULL DEFAULT now(), lease_until timestamptz,
      created_at timestamptz NOT NULL DEFAULT now(), processed_at timestamptz, issue text,
      UNIQUE(account_id,event_key),
      FOREIGN KEY(account_id,tenant_id,client_id) REFERENCES inbox_channel_accounts(id,tenant_id,client_id) ON DELETE CASCADE
    );
    CREATE INDEX inbox_channel_sync_events_ready ON inbox_channel_sync_events(available_at) WHERE state IN ('pending','processing');
    CREATE TABLE inbox_channel_app_contacts (
      account_id uuid NOT NULL, tenant_id uuid NOT NULL, client_id uuid NOT NULL,
      identity text NOT NULL, active boolean NOT NULL, occurred_at timestamptz NOT NULL,
      PRIMARY KEY(account_id,identity),
      FOREIGN KEY(account_id,tenant_id,client_id) REFERENCES inbox_channel_accounts(id,tenant_id,client_id) ON DELETE CASCADE
    );
  `);
}
export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`DROP TABLE inbox_channel_app_contacts; DROP TABLE inbox_channel_sync_events; DROP TABLE inbox_channel_coexistence;
    ALTER TABLE inbox_channel_accounts DROP COLUMN catalog_authorized_at;`);
}
