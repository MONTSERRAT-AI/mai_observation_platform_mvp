import type { MigrationBuilder } from 'node-pg-migrate';

/**
 * saas-2.6 — who answers each client's WhatsApp (design saas-1 §15, §5.3, appendix A-3).
 *
 * ADDITIVE ONLY, and it writes no rows. A client WITHOUT a row is on 'n8n' (today's behavior), so
 * after this migration every client is on n8n without touching any data. A row appears the first
 * time MAI staff change the switch.
 *
 *  - client_assistant_settings: the switch (n8n | shadow | mai) plus the other per-client settings
 *    appendix A-3 lists. Only `mode` is read in this piece; the media flags (piece 4.4) and the turn
 *    limits (piece 3.4) are stored with their defaults and read by nothing yet.
 *  - client_assistant_settings_audit: every attempt to change the switch, applied OR refused, with
 *    who, when, from, to, the reason and the result of each prerequisite check. Insert-only: a
 *    trigger refuses UPDATE and DELETE, except the ones Postgres itself runs for a foreign key
 *    (deleting a client or tenant removes its rows; deleting a user empties actor_user_id).
 *
 * Choices where appendix A leaves details open (the conservative option each time):
 *  - no backfill: absence of a row = 'n8n';
 *  - the boolean and integer settings are NOT NULL with their defaults (A-3 only says DEFAULT);
 *  - the audit keeps the actor's name as it was (actor_name), so «who» survives a deleted user;
 *  - the audit records the environment, because staging is refreshed from a copy of production.
 */
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    CREATE TABLE client_assistant_settings (
      tenant_id uuid NOT NULL,
      client_id uuid NOT NULL PRIMARY KEY,
      mode text NOT NULL DEFAULT 'n8n' CHECK (mode IN ('n8n','shadow','mai')),
      media_store_enabled boolean NOT NULL DEFAULT false,
      media_bot_enabled boolean NOT NULL DEFAULT false,
      turns_per_conversation_hour integer NOT NULL DEFAULT 30 CHECK (turns_per_conversation_hour BETWEEN 1 AND 1000),
      daily_token_budget integer CHECK (daily_token_budget IS NULL OR daily_token_budget > 0),
      updated_by text REFERENCES "user"(id) ON DELETE SET NULL,
      updated_at timestamptz NOT NULL DEFAULT now(),
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT client_assistant_settings_client_fk FOREIGN KEY (client_id, tenant_id)
        REFERENCES clients(id, tenant_id) ON DELETE CASCADE
    );

    CREATE TABLE client_assistant_settings_audit (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id uuid NOT NULL,
      client_id uuid NOT NULL,
      actor_user_id text REFERENCES "user"(id) ON DELETE SET NULL,
      actor_name text CHECK (actor_name IS NULL OR char_length(actor_name) <= 200),
      created_at timestamptz NOT NULL DEFAULT now(),
      environment text NOT NULL CHECK (environment IN ('production','staging')),
      from_mode text NOT NULL CHECK (from_mode IN ('n8n','shadow','mai')),
      to_mode text NOT NULL CHECK (to_mode IN ('n8n','shadow','mai')),
      outcome text NOT NULL CHECK (outcome IN ('applied','refused')),
      -- Why MAI staff made the change (free text). Optional when going back to n8n.
      reason text CHECK (reason IS NULL OR char_length(reason) BETWEEN 1 AND 500),
      -- The first failed prerequisite of a refused change; NULL exactly when applied.
      refusal_code text CHECK (refusal_code IS NULL OR char_length(refusal_code) BETWEEN 1 AND 60),
      -- [{key, ok, detail}] — every prerequisite that was evaluated. Never a token or a Meta value.
      checks jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(checks) = 'array'),
      CONSTRAINT client_assistant_settings_audit_refusal CHECK ((outcome = 'refused') = (refusal_code IS NOT NULL)),
      CONSTRAINT client_assistant_settings_audit_client_fk FOREIGN KEY (client_id, tenant_id)
        REFERENCES clients(id, tenant_id) ON DELETE CASCADE
    );
    CREATE INDEX client_assistant_settings_audit_client_idx
      ON client_assistant_settings_audit (tenant_id, client_id, created_at DESC);

    -- Insert-only. pg_trigger_depth() = 1 means the statement came from a person or the app; a
    -- foreign-key action (client/tenant deleted → CASCADE, user deleted → SET NULL) runs deeper.
    CREATE FUNCTION client_assistant_settings_audit_insert_only() RETURNS trigger
      LANGUAGE plpgsql AS $$
      BEGIN
        IF pg_trigger_depth() <= 1 THEN
          RAISE EXCEPTION 'client_assistant_settings_audit is insert-only (% refused)', TG_OP
            USING ERRCODE = 'insufficient_privilege';
        END IF;
        RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
      END $$;
    CREATE TRIGGER client_assistant_settings_audit_insert_only
      BEFORE UPDATE OR DELETE ON client_assistant_settings_audit
      FOR EACH ROW EXECUTE FUNCTION client_assistant_settings_audit_insert_only();
  `);
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    DROP TABLE IF EXISTS client_assistant_settings_audit;
    DROP FUNCTION IF EXISTS client_assistant_settings_audit_insert_only();
    DROP TABLE IF EXISTS client_assistant_settings;
  `);
}
