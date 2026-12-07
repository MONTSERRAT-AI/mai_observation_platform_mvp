import type { MigrationBuilder } from 'node-pg-migrate';

/**
 * saas-2.4 — manual WhatsApp connection per client (design saas-1 §4, appendix A-2).
 *
 * ADDITIVE ONLY. Every new column on inbox_channel_accounts is NULL or has a default, so existing
 * rows (and the `connected_evidence` CHECK) are untouched. One new append-only log table holds the
 * six connection checks, the health checks and the test sends — never a token, never a raw Meta body.
 */
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    ALTER TABLE inbox_channel_accounts
      -- How the record was created. NULL = rows that existed before this piece.
      ADD COLUMN origin text CHECK (origin IS NULL OR origin IN ('manual','embedded_signup')),
      ADD COLUMN connection_type text NOT NULL DEFAULT 'api_only' CHECK (connection_type IN ('api_only','coexistence')),
      -- The Meta app the stored token belongs to (a token of another app is refused).
      ADD COLUMN app_id text CHECK (app_id IS NULL OR app_id ~ '^[0-9]{1,32}$'),
      -- NULL means 'inbox-channel:' || id. Not read by anything yet (piece 2.5).
      ADD COLUMN thread_namespace text CHECK (thread_namespace IS NULL OR char_length(thread_namespace) BETWEEN 1 AND 160),
      ADD COLUMN token_hint text CHECK (token_hint IS NULL OR char_length(token_hint) <= 8),
      ADD COLUMN token_key_version smallint CHECK (token_key_version IS NULL OR token_key_version > 0),
      ADD COLUMN token_expires_at timestamptz,
      ADD COLUMN token_scopes jsonb,
      ADD COLUMN send_verified_at timestamptz,
      -- Where Meta delivers this number's messages. Nothing in this piece changes it.
      ADD COLUMN webhook_route text NOT NULL DEFAULT 'app' CHECK (webhook_route IN ('app','phone_override')),
      ADD COLUMN webhook_override_set_at timestamptz,
      ADD COLUMN webhook_override_checked_at timestamptz,
      ADD COLUMN display_phone text CHECK (display_phone IS NULL OR char_length(display_phone) <= 40),
      ADD COLUMN verified_name text CHECK (verified_name IS NULL OR char_length(verified_name) <= 160),
      ADD COLUMN quality_rating text CHECK (quality_rating IS NULL OR char_length(quality_rating) <= 20),
      ADD COLUMN platform_type text CHECK (platform_type IS NULL OR char_length(platform_type) <= 40),
      ADD COLUMN health_checked_at timestamptz,
      ADD COLUMN health_token_checked_at timestamptz,
      ADD COLUMN health_number_checked_at timestamptz,
      ADD COLUMN health_issue text CHECK (health_issue IS NULL OR char_length(health_issue) <= 500),
      -- Meta's account split (WhatsApp account + Messaging account). Empty until Meta requires it.
      ADD COLUMN messaging_account_id text CHECK (messaging_account_id IS NULL OR messaging_account_id ~ '^[0-9]{1,80}$'),
      ADD COLUMN whatsapp_account_id text CHECK (whatsapp_account_id IS NULL OR whatsapp_account_id ~ '^[0-9]{1,80}$');

    CREATE TABLE inbox_channel_connection_log (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id uuid NOT NULL,
      client_id uuid NOT NULL,
      account_id uuid NOT NULL,
      -- One run of the checks shares a run_id; health and test sends get their own.
      run_id uuid NOT NULL,
      source text NOT NULL CHECK (source IN ('check','health_token','health_number','test_send')),
      step smallint CHECK (step IS NULL OR step BETWEEN 1 AND 6),
      -- NULL = waiting (a test send Meta accepted, not yet confirmed as received).
      ok boolean,
      code text NOT NULL CHECK (char_length(code) BETWEEN 1 AND 60),
      reason text NOT NULL CHECK (char_length(reason) BETWEEN 1 AND 500),
      -- Safe facts only (quality, expiry, masked recipient, Meta message id). Never a token.
      detail jsonb NOT NULL DEFAULT '{}'::jsonb,
      actor_user_id text REFERENCES "user"(id) ON DELETE SET NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      resolved_at timestamptz,
      CONSTRAINT inbox_channel_connection_log_account_fk FOREIGN KEY (account_id,tenant_id,client_id)
        REFERENCES inbox_channel_accounts(id,tenant_id,client_id) ON DELETE CASCADE
    );
    CREATE INDEX inbox_channel_connection_log_account_idx ON inbox_channel_connection_log(tenant_id,client_id,account_id,created_at DESC);
  `);
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    DROP TABLE IF EXISTS inbox_channel_connection_log;
    ALTER TABLE inbox_channel_accounts
      DROP COLUMN IF EXISTS whatsapp_account_id, DROP COLUMN IF EXISTS messaging_account_id,
      DROP COLUMN IF EXISTS health_issue, DROP COLUMN IF EXISTS health_number_checked_at,
      DROP COLUMN IF EXISTS health_token_checked_at, DROP COLUMN IF EXISTS health_checked_at,
      DROP COLUMN IF EXISTS platform_type, DROP COLUMN IF EXISTS quality_rating, DROP COLUMN IF EXISTS verified_name,
      DROP COLUMN IF EXISTS display_phone, DROP COLUMN IF EXISTS webhook_override_checked_at,
      DROP COLUMN IF EXISTS webhook_override_set_at, DROP COLUMN IF EXISTS webhook_route,
      DROP COLUMN IF EXISTS send_verified_at, DROP COLUMN IF EXISTS token_scopes, DROP COLUMN IF EXISTS token_expires_at,
      DROP COLUMN IF EXISTS token_key_version, DROP COLUMN IF EXISTS token_hint, DROP COLUMN IF EXISTS thread_namespace,
      DROP COLUMN IF EXISTS app_id, DROP COLUMN IF EXISTS connection_type, DROP COLUMN IF EXISTS origin;
  `);
}
