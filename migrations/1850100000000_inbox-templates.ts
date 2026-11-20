import type { MigrationBuilder } from 'node-pg-migrate';

/** Official, account-scoped snapshots; refreshing never edits Meta templates. */
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    CREATE TABLE inbox_template_catalogs (
      account_id uuid PRIMARY KEY,
      tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
      client_id uuid NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
      verified_at timestamptz,
      last_error text,
      updated_at timestamptz NOT NULL DEFAULT now(),
      FOREIGN KEY(account_id,tenant_id,client_id) REFERENCES inbox_channel_accounts(id,tenant_id,client_id) ON DELETE CASCADE
    );
    CREATE INDEX inbox_template_catalogs_scope ON inbox_template_catalogs(tenant_id, client_id);
    CREATE TABLE inbox_official_templates (
      account_id uuid NOT NULL,
      tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
      client_id uuid NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
      meta_id text NOT NULL,
      name text NOT NULL,
      language text NOT NULL,
      category text NOT NULL,
      status text NOT NULL,
      snapshot jsonb NOT NULL CHECK(jsonb_typeof(snapshot) = 'object'),
      verified_at timestamptz NOT NULL,
      PRIMARY KEY(account_id, meta_id),
      FOREIGN KEY(account_id,tenant_id,client_id) REFERENCES inbox_channel_accounts(id,tenant_id,client_id) ON DELETE CASCADE
    );
    CREATE INDEX inbox_official_templates_scope ON inbox_official_templates(tenant_id, client_id, account_id);
    CREATE TABLE inbox_template_attempts (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
      client_id uuid NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
      account_id uuid NOT NULL,
      conversation_id uuid NOT NULL,
      request_key uuid NOT NULL,
      fingerprint text NOT NULL,
      message_id uuid NOT NULL REFERENCES handoff_messages(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
      outcome text NOT NULL CHECK(outcome IN ('sent','rejected','unknown')) DEFAULT 'unknown',
      created_at timestamptz NOT NULL DEFAULT now(),
      finished_at timestamptz,
      UNIQUE(tenant_id, client_id, conversation_id, request_key),
      FOREIGN KEY(account_id,tenant_id,client_id) REFERENCES inbox_channel_accounts(id,tenant_id,client_id) ON DELETE CASCADE,
      FOREIGN KEY(conversation_id,tenant_id) REFERENCES conversations(id,tenant_id) ON DELETE CASCADE
    );
    CREATE INDEX inbox_template_attempts_message ON inbox_template_attempts(message_id);
  `);
}
export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.sql('DROP TABLE inbox_template_attempts; DROP TABLE inbox_official_templates; DROP TABLE inbox_template_catalogs;');
}
