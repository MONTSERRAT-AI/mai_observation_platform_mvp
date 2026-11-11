import type { MigrationBuilder } from 'node-pg-migrate';

/**
 * PHASE 2 §1 — the escalation wait is safe and bounded.
 *
 * 1. Auto-return becomes 24 h (1440 min) for every client: the column default moves 60 → 1440, and
 *    every existing inbox_settings row is set to 1440. JP-2's rules are unchanged — a pending/human
 *    conversation returns to the bot after the threshold, and a person can always release it earlier.
 *    (The repo COALESCEs the default for a client with no row, so that path also becomes 24 h — see
 *    src/handoff/autoReturn.ts DEFAULT_MINUTES.)
 *
 * 2. Escalation alerts: when the bot escalates, the people with inbox access are emailed (best-effort,
 *    one per escalation, burst rate-limited). A per-client toggle (escalation_alert_enabled, default
 *    on) and an optional recipient list (inbox_escalation_recipients). An EMPTY list means the
 *    default — everyone with inbox access for the client (Client Owner + Setters). The
 *    escalation_alert_last_sent_at column backs a per-client cooldown so a burst can't spam.
 *
 * Reversible: down drops the new columns/table and restores the 60-minute default. The one-way part
 * is the data UPDATE to 1440 (the prior per-row values are not retained — in production every row was
 * on the 60-minute default, so this is the intended uniform change).
 */
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    -- 1. 24-hour auto-return for every client (new default + data change).
    ALTER TABLE inbox_settings ALTER COLUMN auto_return_minutes SET DEFAULT 1440;
    UPDATE inbox_settings SET auto_return_minutes = 1440, updated_at = now();

    -- 2. Escalation-alert toggle + burst cooldown, per client.
    ALTER TABLE inbox_settings
      ADD COLUMN escalation_alert_enabled boolean NOT NULL DEFAULT true,
      ADD COLUMN escalation_alert_last_sent_at timestamptz;

    -- Optional explicit recipient list. Empty => default to everyone with inbox access.
    CREATE TABLE inbox_escalation_recipients (
      tenant_id uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
      client_id uuid NOT NULL,
      user_id text NOT NULL REFERENCES "user" (id) ON DELETE CASCADE,
      created_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (tenant_id, client_id, user_id),
      CONSTRAINT inbox_escalation_recipients_client_fkey FOREIGN KEY (client_id, tenant_id) REFERENCES clients (id, tenant_id)
    );
  `);
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    DROP TABLE IF EXISTS inbox_escalation_recipients;
    ALTER TABLE inbox_settings
      DROP COLUMN IF EXISTS escalation_alert_enabled,
      DROP COLUMN IF EXISTS escalation_alert_last_sent_at;
    ALTER TABLE inbox_settings ALTER COLUMN auto_return_minutes SET DEFAULT 60;
  `);
}
