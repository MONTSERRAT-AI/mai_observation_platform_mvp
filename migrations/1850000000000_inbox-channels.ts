import type { MigrationBuilder } from 'node-pg-migrate';

/** Additive only: existing automation credentials, workflows and conversations are untouched. */
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    CREATE TABLE inbox_channel_accounts (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
      client_id uuid NOT NULL,
      kind text NOT NULL CHECK (kind IN ('whatsapp','instagram','messenger')),
      transport text NOT NULL DEFAULT 'meta' CHECK (transport IN ('meta','automation')),
      label text NOT NULL CHECK (char_length(label) BETWEEN 1 AND 160),
      address text CHECK (address IS NULL OR char_length(address) <= 160),
      state text NOT NULL DEFAULT 'never_connected' CHECK (state IN ('never_connected','configuring','verification_pending','connected','attention','disconnected')),
      external_account_id text,
      waba_id text,
      access_token_encrypted text,
      registration_pin_encrypted text,
      connected_at timestamptz,
      disconnected_at timestamptz,
      last_verified_at timestamptz,
      webhook_verified_at timestamptz,
      issue text CHECK (issue IS NULL OR char_length(issue) <= 500),
      created_by text REFERENCES "user"(id) ON DELETE SET NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT inbox_channel_accounts_client_fk FOREIGN KEY (client_id,tenant_id) REFERENCES clients(id,tenant_id) ON DELETE CASCADE,
      CONSTRAINT inbox_channel_accounts_scope_key UNIQUE (id,tenant_id,client_id),
      CONSTRAINT inbox_channel_accounts_connected_evidence CHECK (
        state <> 'connected' OR transport = 'automation' OR
        (kind = 'whatsapp' AND external_account_id IS NOT NULL AND waba_id IS NOT NULL AND access_token_encrypted IS NOT NULL AND last_verified_at IS NOT NULL AND webhook_verified_at IS NOT NULL)
      )
    );
    CREATE INDEX inbox_channel_accounts_scope_idx ON inbox_channel_accounts(tenant_id,client_id,kind);
    -- An official receiving identity cannot be assigned to two businesses, even while disconnected.
    CREATE UNIQUE INDEX inbox_channel_accounts_external_key ON inbox_channel_accounts(kind,external_account_id)
      WHERE external_account_id IS NOT NULL;

    CREATE TABLE inbox_channel_onboarding (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id uuid NOT NULL,
      client_id uuid NOT NULL,
      account_id uuid NOT NULL,
      situation text CHECK (situation IS NULL OR situation IN ('business_app','new_number','other_platform')),
      step integer NOT NULL DEFAULT 1 CHECK (step BETWEEN 1 AND 5),
      status text NOT NULL DEFAULT 'in_progress' CHECK (status IN ('in_progress','awaiting_meta','verification_pending','completed','cancelled')),
      readiness_confirmed boolean NOT NULL DEFAULT false,
      oauth_state_hash text,
      oauth_expires_at timestamptz,
      authorization_claimed_at timestamptz,
      error text CHECK (error IS NULL OR char_length(error) <= 500),
      created_by text REFERENCES "user"(id) ON DELETE SET NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT inbox_channel_onboarding_account_fk FOREIGN KEY (account_id,tenant_id,client_id) REFERENCES inbox_channel_accounts(id,tenant_id,client_id) ON DELETE CASCADE
    );
    CREATE UNIQUE INDEX inbox_channel_onboarding_active_key ON inbox_channel_onboarding(account_id)
      WHERE status <> 'completed';
    CREATE INDEX inbox_channel_onboarding_scope_idx ON inbox_channel_onboarding(tenant_id,client_id);

    -- Composite account FK and tenant-aware conversation FK make forged associations impossible.
    ALTER TABLE conversations ADD CONSTRAINT conversations_id_tenant_scope_key UNIQUE (id,tenant_id);
    CREATE TABLE inbox_channel_conversations (
      tenant_id uuid NOT NULL,
      client_id uuid NOT NULL,
      account_id uuid NOT NULL,
      conversation_id uuid PRIMARY KEY,
      recipient_address text NOT NULL CHECK (char_length(recipient_address) BETWEEN 1 AND 160),
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT inbox_channel_conversations_account_fk FOREIGN KEY (account_id,tenant_id,client_id) REFERENCES inbox_channel_accounts(id,tenant_id,client_id) ON DELETE CASCADE,
      CONSTRAINT inbox_channel_conversations_conversation_fk FOREIGN KEY (conversation_id,tenant_id) REFERENCES conversations(id,tenant_id) ON DELETE CASCADE,
      CONSTRAINT inbox_channel_conversations_recipient_key UNIQUE (account_id,recipient_address)
    );
    CREATE INDEX inbox_channel_conversations_scope_idx ON inbox_channel_conversations(tenant_id,client_id,account_id);

    -- No raw webhook body or tokens: only normalized supported events are retained/deduplicated.
    CREATE TABLE inbox_channel_events (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id uuid NOT NULL,
      client_id uuid NOT NULL,
      account_id uuid NOT NULL,
      provider_event_id text NOT NULL CHECK (char_length(provider_event_id) <= 300),
      kind text NOT NULL CHECK (kind IN ('message','status')),
      occurred_at timestamptz NOT NULL,
      processed_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT inbox_channel_events_account_fk FOREIGN KEY (account_id,tenant_id,client_id) REFERENCES inbox_channel_accounts(id,tenant_id,client_id) ON DELETE CASCADE,
      CONSTRAINT inbox_channel_events_dedup UNIQUE(account_id,provider_event_id)
    );
  `);
}
export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`DROP TABLE IF EXISTS inbox_channel_events;
    DROP TABLE IF EXISTS inbox_channel_conversations;
    ALTER TABLE conversations DROP CONSTRAINT IF EXISTS conversations_id_tenant_scope_key;
    DROP TABLE IF EXISTS inbox_channel_onboarding;
    DROP TABLE IF EXISTS inbox_channel_accounts;`);
}
