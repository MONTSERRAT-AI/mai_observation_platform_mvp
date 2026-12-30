import type { MigrationBuilder } from 'node-pg-migrate';

/**
 * saas-4A-3 — the automations' WhatsApp template catalog can be read through the client's WhatsApp
 * CONNECTION (saas-2.4, `inbox_channel_accounts`) instead of the WA-1 Integraciones token.
 *
 * The cached catalog itself stays where it is (`whatsapp_meta_templates`, one per client: the
 * triggers, «Necesita revisión» and the Inbox bubbles keep reading it unchanged). What WA-1 kept on
 * its own row — freshness, last error, the daily sweep's lease — needs a home when there is no WA-1
 * row, or when the connection is the one being read. That is this table: ONE row per client, written
 * only while the catalog is read through the connection.
 *
 * ADDITIVE ONLY. It writes no rows and touches no existing table: a client read through WA-1 (Gallery
 * in production today) behaves exactly as before. Down drops the table (the cache is untouched).
 */
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    CREATE TABLE whatsapp_template_catalog_state (
      tenant_id uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
      client_id uuid NOT NULL,
      -- The connection the catalog was last read through (informational; the resolver picks it live).
      account_id uuid REFERENCES inbox_channel_accounts (id) ON DELETE SET NULL,
      -- The WhatsApp Business Account the cached catalog belongs to: a different one empties the cache.
      waba_id text CHECK (waba_id IS NULL OR waba_id ~ '^[0-9]{5,25}$'),
      status text NOT NULL DEFAULT 'unchecked' CHECK (status IN ('ok', 'invalid', 'unchecked')),
      last_checked_at timestamptz,
      last_error text CHECK (last_error IS NULL OR char_length(last_error) <= 300),
      templates_fetched_at timestamptz,
      templates_error text CHECK (templates_error IS NULL OR char_length(templates_error) <= 300),
      -- The daily sweep's lease (2+ worker instances never refresh the same client at once).
      refresh_lease_until timestamptz,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (tenant_id, client_id),
      CONSTRAINT whatsapp_template_catalog_state_client_fkey FOREIGN KEY (client_id, tenant_id)
        REFERENCES clients (id, tenant_id) ON DELETE CASCADE
    );
  `);
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`DROP TABLE whatsapp_template_catalog_state;`);
}
