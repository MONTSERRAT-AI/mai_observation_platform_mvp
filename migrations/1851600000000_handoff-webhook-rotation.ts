import type { MigrationBuilder } from 'node-pg-migrate';

/**
 * saas-2.8 — rotate the human-reply webhook secret in two steps, with an audit (design saas-1 §10.3).
 *
 * Why two steps and not the reminder's 24 h overlap: Gallery's n8n receiver compares the WHOLE
 * `X-Handoff-Signature` header to one `sha256=<hex>` value, so MAI cannot send two signatures at once
 * (the reminder receiver reads a list of v1 values; this one does not). Operator decision 2026-12-08:
 * a quick cutover. «Preparar» mints the new secret and shows it once while MAI keeps signing with the
 * current one; «Activar» swaps it in. The gap is the seconds between «Activar» in MAI and saving in n8n.
 * A reply that fails in that gap is recorded as rejected (INVALID_SIGNATURE) and can be retried.
 *
 * ADDITIVE ONLY. Writes no rows.
 *  - handoff_webhooks.pending_secret_encrypted / pending_secret_created_at: the prepared, not yet
 *    active secret (AES-256-GCM like secret_encrypted). Both set or both NULL. Never used to sign.
 *  - handoff_webhooks.secret_rotated_at: when the current secret was activated (NULL = never rotated).
 *  - handoff_webhook_audit: every change to a webhook (created, URL, reveal, prepare, discard,
 *    activate, enable/disable, delete), who and when. NEVER a secret. Insert-only. No FK to the
 *    webhook row: the audit outlives a deleted webhook.
 */
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    ALTER TABLE handoff_webhooks
      ADD COLUMN pending_secret_encrypted text,
      ADD COLUMN pending_secret_created_at timestamptz,
      ADD COLUMN secret_rotated_at timestamptz,
      ADD CONSTRAINT handoff_webhooks_pending_secret_pair
        CHECK ((pending_secret_encrypted IS NULL) = (pending_secret_created_at IS NULL));

    CREATE TABLE handoff_webhook_audit (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      created_at timestamptz NOT NULL DEFAULT now(),
      tenant_id uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
      n8n_workflow_id text NOT NULL,
      webhook_id uuid,
      actor_user_id text REFERENCES "user" (id) ON DELETE SET NULL,
      action text NOT NULL CHECK (action IN (
        'created', 'url_changed', 'secret_revealed', 'secret_prepared', 'secret_discarded',
        'secret_activated', 'enabled', 'disabled', 'deleted'
      )),
      detail jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(detail) = 'object')
    );
    CREATE INDEX handoff_webhook_audit_workflow_idx
      ON handoff_webhook_audit (tenant_id, n8n_workflow_id, created_at DESC);

    -- Insert-only (same rule as ops_alert_recipients_audit): a person or the app can only add rows;
    -- a foreign-key action (tenant deleted → CASCADE, user deleted → SET NULL) runs deeper.
    CREATE FUNCTION handoff_webhook_audit_insert_only() RETURNS trigger
      LANGUAGE plpgsql AS $$
      BEGIN
        IF pg_trigger_depth() <= 1 THEN
          RAISE EXCEPTION 'handoff_webhook_audit is insert-only (% refused)', TG_OP
            USING ERRCODE = 'insufficient_privilege';
        END IF;
        RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
      END $$;
    CREATE TRIGGER handoff_webhook_audit_insert_only
      BEFORE UPDATE OR DELETE ON handoff_webhook_audit
      FOR EACH ROW EXECUTE FUNCTION handoff_webhook_audit_insert_only();
  `);
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    DROP TABLE IF EXISTS handoff_webhook_audit;
    DROP FUNCTION IF EXISTS handoff_webhook_audit_insert_only();
    ALTER TABLE handoff_webhooks
      DROP CONSTRAINT IF EXISTS handoff_webhooks_pending_secret_pair,
      DROP COLUMN IF EXISTS secret_rotated_at,
      DROP COLUMN IF EXISTS pending_secret_created_at,
      DROP COLUMN IF EXISTS pending_secret_encrypted;
  `);
}
