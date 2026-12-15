import type { MigrationBuilder } from 'node-pg-migrate';

/**
 * saas-3.4a — the engine's queue on the 2.7 turn tables (design saas-1 §6, approved at stop A on
 * 2026-12-11).
 *
 * ADDITIVE ONLY, and writes no rows. agent_turns has no rows anywhere (nothing writes it before this
 * piece), so swapping its two partial indexes and widening its status rule cannot fail on data.
 *
 *  1. ONE TURN AT A TIME also while sending (correction to the design / 2.7). 2.7's unique index
 *     covered only status 'running', so a new turn could start while another was still 'sending': it
 *     would not see that reply in its history and could answer the same thing again — the «two
 *     replies in a row» gap (R7). The new index covers 'running' AND 'sending'.
 *     Both one-at-a-time indexes leave out 'replay' turns (piece 3.5 replays past conversations
 *     next to live ones; a replay must never block — or be blocked by — the real queue).
 *  2. status 'drafted': a turn whose reply was written down but, by design, not sent (output mode
 *     'draft': shadow, replay, or a turn of a client not cleared to send). Its text lives in the
 *     turn's 'send' step payload, never in the Inbox.
 *  3. output_mode ('send' | 'draft'), fixed when the turn is queued.
 *  4. started_at: when the current attempt took the turn (the «stuck for 3 minutes» alert).
 *  5. client_assistant_settings.daily_budget_usd: the client's daily AI budget (D12). NULL = the
 *     default in code (2 USD, decided by the operator). The 2.6 column daily_token_budget stays as
 *     it is and unused: the operator chose a budget in dollars.
 */
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    DROP INDEX agent_turns_one_running;
    DROP INDEX agent_turns_one_waiting;
    CREATE UNIQUE INDEX agent_turns_one_active ON agent_turns (conversation_id)
      WHERE status IN ('running','sending') AND kind <> 'replay';
    CREATE UNIQUE INDEX agent_turns_one_waiting ON agent_turns (conversation_id)
      WHERE status = 'waiting' AND kind <> 'replay';

    ALTER TABLE agent_turns DROP CONSTRAINT agent_turns_status_check;
    ALTER TABLE agent_turns ADD CONSTRAINT agent_turns_status_check CHECK (status IN
      ('waiting','running','sending','sent','drafted','superseded','skipped_mode','escalated','failed','unknown','stale','capped'));

    ALTER TABLE agent_turns ADD COLUMN output_mode text NOT NULL DEFAULT 'send'
      CONSTRAINT agent_turns_output_mode_check CHECK (output_mode IN ('send','draft'));
    ALTER TABLE agent_turns ADD COLUMN started_at timestamptz;
    CREATE INDEX agent_turns_active_idx ON agent_turns (status, lease_until) WHERE status IN ('running','sending');

    ALTER TABLE client_assistant_settings ADD COLUMN daily_budget_usd numeric(10,2)
      CONSTRAINT client_assistant_settings_daily_budget_usd_check CHECK (daily_budget_usd IS NULL OR daily_budget_usd > 0);
  `);
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    ALTER TABLE client_assistant_settings DROP COLUMN daily_budget_usd;
    DROP INDEX agent_turns_active_idx;
    ALTER TABLE agent_turns DROP COLUMN started_at;
    ALTER TABLE agent_turns DROP COLUMN output_mode;
    ALTER TABLE agent_turns DROP CONSTRAINT agent_turns_status_check;
    ALTER TABLE agent_turns ADD CONSTRAINT agent_turns_status_check CHECK (status IN
      ('waiting','running','sending','sent','superseded','skipped_mode','escalated','failed','unknown','stale','capped'));
    DROP INDEX agent_turns_one_waiting;
    DROP INDEX agent_turns_one_active;
    CREATE UNIQUE INDEX agent_turns_one_running ON agent_turns (conversation_id) WHERE status = 'running';
    CREATE UNIQUE INDEX agent_turns_one_waiting ON agent_turns (conversation_id) WHERE status = 'waiting';
  `);
}
