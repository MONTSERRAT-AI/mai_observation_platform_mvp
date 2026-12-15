import type { MigrationBuilder } from 'node-pg-migrate';

/**
 * saas-ES PR 2 — Embedded Signup finishes on the 2.4 connection. ADDITIVE: one widened CHECK, one
 * widened CHECK on the connection log, one nullable column, one new table. No row is touched.
 *
 *  - `inbox_channel_accounts.webhook_route` accepts 'waba_override' (operator, 2026-12-11): a signup
 *    routes the new business's WhatsApp ACCOUNT to MAI's own entry (`override_callback_uri` on
 *    POST /{waba}/subscribed_apps), so every number of that account — also one added later — reaches
 *    MAI and never the app's general webhook (Gallery's n8n). The entry watcher expects exactly that.
 *  - `inbox_channel_accounts.signup_registered_at`: MAI registered this number (POST /register with
 *    the stored PIN). A retried signup of the same account + number resumes on the same connection;
 *    a number already registered by anyone else is refused (operator, 2026-12-11).
 *  - `inbox_channel_connection_log.source` accepts 'signup': each signup step, in the same history
 *    the checks and test sends already write (never a token, a code or a PIN).
 *  - `whatsapp_signup_sessions`: one row per press of «Conectar WhatsApp». The browser holds a sealed
 *    state naming this row; completing consumes it ONCE (consumed_at). At most one signup runs per
 *    business at a time (partial unique index on status = 'running').
 */
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    ALTER TABLE inbox_channel_accounts DROP CONSTRAINT inbox_channel_accounts_webhook_route_check;
    ALTER TABLE inbox_channel_accounts ADD CONSTRAINT inbox_channel_accounts_webhook_route_check
      CHECK (webhook_route IN ('app','phone_override','waba_override'));
    ALTER TABLE inbox_channel_accounts ADD COLUMN signup_registered_at timestamptz;

    ALTER TABLE inbox_channel_connection_log DROP CONSTRAINT inbox_channel_connection_log_source_check;
    ALTER TABLE inbox_channel_connection_log ADD CONSTRAINT inbox_channel_connection_log_source_check
      CHECK (source IN ('check','health_token','health_number','test_send','signup'));

    CREATE TABLE whatsapp_signup_sessions (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id uuid NOT NULL,
      client_id uuid NOT NULL,
      actor_user_id text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
      -- SHA-256 of the random nonce inside the sealed state; the nonce itself is never stored.
      nonce_hash text NOT NULL CHECK (nonce_hash ~ '^[0-9a-f]{64}$'),
      status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','running','done','failed','cancelled','abandoned')),
      expires_at timestamptz NOT NULL,
      consumed_at timestamptz,
      finished_at timestamptz,
      -- The account the signup landed on (set once it has one), and a code-only outcome.
      account_id uuid,
      outcome text CHECK (outcome IS NULL OR outcome ~ '^[a-z_]{1,60}$'),
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT whatsapp_signup_sessions_client_fkey FOREIGN KEY (client_id, tenant_id)
        REFERENCES clients (id, tenant_id) ON DELETE CASCADE
    );
    CREATE INDEX whatsapp_signup_sessions_client_idx ON whatsapp_signup_sessions (tenant_id, client_id, created_at DESC);
    CREATE UNIQUE INDEX whatsapp_signup_sessions_one_running ON whatsapp_signup_sessions (tenant_id, client_id) WHERE status = 'running';
  `);
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    DROP TABLE IF EXISTS whatsapp_signup_sessions;
    DELETE FROM inbox_channel_connection_log WHERE source = 'signup';
    ALTER TABLE inbox_channel_connection_log DROP CONSTRAINT inbox_channel_connection_log_source_check;
    ALTER TABLE inbox_channel_connection_log ADD CONSTRAINT inbox_channel_connection_log_source_check
      CHECK (source IN ('check','health_token','health_number','test_send'));
    ALTER TABLE inbox_channel_accounts DROP COLUMN IF EXISTS signup_registered_at;
    -- A waba_override row cannot go back to the old CHECK: the down refuses rather than lie about Meta.
    DO $$ BEGIN
      IF EXISTS (SELECT 1 FROM inbox_channel_accounts WHERE webhook_route = 'waba_override') THEN
        RAISE EXCEPTION 'inbox_channel_accounts has waba_override routes: remove them in Meta and record the route first';
      END IF;
    END $$;
    ALTER TABLE inbox_channel_accounts DROP CONSTRAINT inbox_channel_accounts_webhook_route_check;
    ALTER TABLE inbox_channel_accounts ADD CONSTRAINT inbox_channel_accounts_webhook_route_check
      CHECK (webhook_route IN ('app','phone_override'));
  `);
}
