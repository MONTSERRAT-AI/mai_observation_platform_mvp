import type { MigrationBuilder } from 'node-pg-migrate';

/**
 * WA-1 — WHATSAPP TEMPLATES FROM META (read-only). Additive; nothing existing changes meaning, no
 * existing row is rewritten (Gallery's hand-configured trigger keeps its `whatsapp_template` as is;
 * it is linked to the Meta template at RUNTIME, after its business connects, by the catalog refresh).
 *
 *  whatsapp_meta_connections — one per client: the WhatsApp Business Account id + a System User
 *                              token that holds ONLY `whatsapp_business_management` (it cannot send).
 *                              The token is encrypted at rest with the existing AES-256-GCM
 *                              mechanism (src/crypto.ts, ENCRYPTION_KEY), like n8n_connections and
 *                              openai_connections; only its last 4 characters are kept in clear
 *                              (token_hint) for the screen. MAI only ever issues GET requests with it.
 *  whatsapp_meta_templates   — the cached catalog (a snapshot per template: status, category,
 *                              parameter format, components, a hash of their STRUCTURE, fetched_at).
 *                              Replaced as a whole on every successful refresh.
 *  outbound_triggers.review_reason / review_flagged_at
 *                            — «Necesita revisión»: set when the Meta template a trigger is linked to
 *                              is no longer approved, was deleted, or changed structure. Nothing is
 *                              paused; the reason is shown on the list and in the trigger detail.
 */
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    CREATE TABLE whatsapp_meta_connections (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
      client_id uuid NOT NULL,
      waba_id text NOT NULL CHECK (waba_id ~ '^[0-9]{5,25}$'),
      waba_name text CHECK (waba_name IS NULL OR char_length(waba_name) <= 200),
      access_token_encrypted text NOT NULL,
      token_hint text NOT NULL CHECK (char_length(token_hint) <= 4),
      graph_api_version text NOT NULL DEFAULT 'v25.0' CHECK (graph_api_version ~ '^v[0-9]{1,3}\\.[0-9]{1,2}$'),
      status text NOT NULL DEFAULT 'unchecked' CHECK (status IN ('ok', 'invalid', 'unchecked')),
      last_checked_at timestamptz,
      last_error text CHECK (last_error IS NULL OR char_length(last_error) <= 300),
      templates_fetched_at timestamptz,
      templates_error text CHECK (templates_error IS NULL OR char_length(templates_error) <= 300),
      -- The daily sweep's lease (2+ worker instances never refresh the same connection at once).
      refresh_lease_until timestamptz,
      created_by text REFERENCES "user" (id) ON DELETE SET NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT whatsapp_meta_connections_client_key UNIQUE (tenant_id, client_id),
      CONSTRAINT whatsapp_meta_connections_client_fkey FOREIGN KEY (client_id, tenant_id)
        REFERENCES clients (id, tenant_id) ON DELETE CASCADE
    );

    CREATE TABLE whatsapp_meta_templates (
      tenant_id uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
      client_id uuid NOT NULL,
      meta_id text NOT NULL CHECK (meta_id ~ '^[0-9]{1,30}$'),
      name text NOT NULL CHECK (char_length(name) <= 512),
      language text NOT NULL CHECK (char_length(language) <= 20),
      status text NOT NULL CHECK (char_length(status) <= 40),
      category text NOT NULL CHECK (char_length(category) <= 40),
      parameter_format text NOT NULL CHECK (parameter_format IN ('POSITIONAL', 'NAMED')),
      components jsonb NOT NULL CHECK (jsonb_typeof(components) = 'array'),
      structure_hash text NOT NULL CHECK (char_length(structure_hash) = 64),
      fetched_at timestamptz NOT NULL,
      PRIMARY KEY (tenant_id, client_id, meta_id),
      CONSTRAINT whatsapp_meta_templates_client_fkey FOREIGN KEY (client_id, tenant_id)
        REFERENCES clients (id, tenant_id) ON DELETE CASCADE
    );
    CREATE INDEX whatsapp_meta_templates_name_idx ON whatsapp_meta_templates (tenant_id, client_id, name, language);

    ALTER TABLE outbound_triggers
      ADD COLUMN review_reason text CHECK (review_reason IS NULL OR char_length(review_reason) <= 300),
      ADD COLUMN review_flagged_at timestamptz;

    -- The connection's save/delete is audited with the outbound config (never the token).
    ALTER TABLE outbound_config_audit DROP CONSTRAINT outbound_config_audit_action_check;
    ALTER TABLE outbound_config_audit ADD CONSTRAINT outbound_config_audit_action_check CHECK (action IN (
      'destination.created', 'destination.updated', 'destination.deleted', 'destination.paused',
      'destination.resumed', 'destination.secret_rotated', 'destination.auto_paused', 'destination.tested',
      'trigger.created', 'trigger.updated', 'trigger.deleted', 'trigger.enabled', 'trigger.disabled',
      'delivery.resent', 'whatsapp.connected', 'whatsapp.disconnected'
    ));
    ALTER TABLE outbound_config_audit DROP CONSTRAINT outbound_config_audit_target_type_check;
    ALTER TABLE outbound_config_audit ADD CONSTRAINT outbound_config_audit_target_type_check
      CHECK (target_type IN ('destination', 'trigger', 'delivery', 'whatsapp_connection'));
  `);
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    DELETE FROM outbound_config_audit WHERE target_type = 'whatsapp_connection' OR action IN ('whatsapp.connected', 'whatsapp.disconnected');
    ALTER TABLE outbound_config_audit DROP CONSTRAINT outbound_config_audit_target_type_check;
    ALTER TABLE outbound_config_audit ADD CONSTRAINT outbound_config_audit_target_type_check
      CHECK (target_type IN ('destination', 'trigger', 'delivery'));
    ALTER TABLE outbound_config_audit DROP CONSTRAINT outbound_config_audit_action_check;
    ALTER TABLE outbound_config_audit ADD CONSTRAINT outbound_config_audit_action_check CHECK (action IN (
      'destination.created', 'destination.updated', 'destination.deleted', 'destination.paused',
      'destination.resumed', 'destination.secret_rotated', 'destination.auto_paused', 'destination.tested',
      'trigger.created', 'trigger.updated', 'trigger.deleted', 'trigger.enabled', 'trigger.disabled',
      'delivery.resent'
    ));
    ALTER TABLE outbound_triggers DROP COLUMN review_flagged_at, DROP COLUMN review_reason;
    DROP TABLE whatsapp_meta_templates;
    DROP TABLE whatsapp_meta_connections;
  `);
}
