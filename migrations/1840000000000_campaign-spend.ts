import type { MigrationBuilder } from 'node-pg-migrate';

/**
 * PHASE 4 §1 — CAMPAIGN SPEND (Inversión), entered by hand until a Meta connection exists.
 *
 *  campaign_spend_entries — what was spent on ONE campaign in ONE week (Monday–Sunday in the
 *                           business timezone; `week_start` is that Monday as a calendar date).
 *                           Amount in COP. Campaign level only (no allocation to ads yet).
 *                           A deleted entry is SOFT-deleted (deleted_at/by) so history is never lost;
 *                           at most one LIVE entry per (campaign, week, source).
 *  campaign_spend_events  — the audit trail: every create / update / delete with who, when, and the
 *                           before/after values (amount, note, week).
 *
 * FUTURE META SYNC: it writes the SAME table with source = 'meta' and external_ref = the Meta insights
 * row it came from (created_by = 'meta-sync'). Manual rows are source = 'manual'. The partial unique
 * index is per source, so a synced week never collides with a hand-entered one; the reader decides
 * precedence when the sync lands (today every live row counts — there is no 'meta' writer yet).
 *
 * Every row is tenant_id + client_id scoped with the composite FK (client_id, tenant_id) → clients,
 * like attribution, the pipeline and payments. Generic: nothing names a business or a vertical.
 * Reversible: DOWN drops both tables.
 */
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    CREATE TABLE campaign_spend_entries (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
      client_id uuid NOT NULL,
      campaign_id uuid NOT NULL REFERENCES campaigns (id) ON DELETE CASCADE,
      -- The Monday that starts the week (ISO weekday 1). The week is [week_start, week_start + 7 days)
      -- in the client's business timezone.
      week_start date NOT NULL CHECK (extract(isodow FROM week_start) = 1),
      amount numeric(14, 2) NOT NULL CHECK (amount >= 0),
      currency text NOT NULL DEFAULT 'COP' CHECK (currency = 'COP'),
      note text CHECK (note IS NULL OR (char_length(note) <= 500 AND btrim(note) <> '')),
      source text NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'meta')),
      external_ref text CHECK (external_ref IS NULL OR char_length(external_ref) <= 255),
      created_by text NOT NULL CHECK (btrim(created_by) <> '' AND char_length(created_by) <= 255),
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_by text CHECK (updated_by IS NULL OR char_length(updated_by) <= 255),
      updated_at timestamptz NOT NULL DEFAULT now(),
      deleted_by text CHECK (deleted_by IS NULL OR char_length(deleted_by) <= 255),
      deleted_at timestamptz,
      CONSTRAINT campaign_spend_entries_client_fkey FOREIGN KEY (client_id, tenant_id) REFERENCES clients (id, tenant_id) ON DELETE CASCADE,
      CONSTRAINT campaign_spend_entries_deleted_chk CHECK ((deleted_at IS NULL) = (deleted_by IS NULL))
    );
    -- One LIVE entry per campaign, week and source (a deleted week can be entered again).
    CREATE UNIQUE INDEX campaign_spend_one_live_per_week
      ON campaign_spend_entries (tenant_id, campaign_id, week_start, source) WHERE deleted_at IS NULL;
    CREATE INDEX campaign_spend_client_week_idx
      ON campaign_spend_entries (tenant_id, client_id, week_start) WHERE deleted_at IS NULL;

    CREATE TABLE campaign_spend_events (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
      client_id uuid NOT NULL,
      entry_id uuid NOT NULL REFERENCES campaign_spend_entries (id) ON DELETE CASCADE,
      campaign_id uuid NOT NULL REFERENCES campaigns (id) ON DELETE CASCADE,
      action text NOT NULL CHECK (action IN ('created', 'updated', 'deleted')),
      actor text NOT NULL CHECK (btrim(actor) <> '' AND char_length(actor) <= 255),
      -- { week_start, amount, note } before / after the change (null before a create / after a delete).
      before jsonb,
      after jsonb,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT campaign_spend_events_client_fkey FOREIGN KEY (client_id, tenant_id) REFERENCES clients (id, tenant_id) ON DELETE CASCADE
    );
    CREATE INDEX campaign_spend_events_campaign_idx ON campaign_spend_events (tenant_id, campaign_id, created_at DESC);
  `);
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    DROP TABLE IF EXISTS campaign_spend_events;
    DROP TABLE IF EXISTS campaign_spend_entries;
  `);
}
