import type { MigrationBuilder } from 'node-pg-migrate';

/**
 * saas-B PR 2 — reminder button taps that arrive through MAI's NATIVE entry (Meta → MAI directly,
 * a `button` message whose payload is `confirm:<appointment id>` or `change:<appointment id>`).
 *
 * ADDITIVE ONLY (two CHECK constraints widened), and it writes no rows:
 *  - source: 'native' joins 'n8n_bridge'. A native tap is recorded by the registration hook, already
 *    linked to the `button` message it came in (linked_message_id), and handed to the engine.
 *  - action: 'change' joins 'confirm'. «Reprogramar» carries its appointment id in the payload, so the
 *    engine gives the agent THAT appointment's context instead of guessing it.
 *
 * Nothing else changes: the n8n bridge path ('n8n_bridge', 'confirm') writes exactly as before.
 * Down: rows of the new kinds are removed first (they cannot satisfy the old constraints).
 */
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    ALTER TABLE assistant_reminder_taps DROP CONSTRAINT assistant_reminder_taps_action_check;
    ALTER TABLE assistant_reminder_taps ADD CONSTRAINT assistant_reminder_taps_action_check CHECK (action IN ('confirm', 'change'));
    ALTER TABLE assistant_reminder_taps DROP CONSTRAINT assistant_reminder_taps_source_check;
    ALTER TABLE assistant_reminder_taps ADD CONSTRAINT assistant_reminder_taps_source_check CHECK (source IN ('n8n_bridge', 'native'));
  `);
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    DELETE FROM assistant_reminder_taps WHERE source = 'native' OR action = 'change';
    ALTER TABLE assistant_reminder_taps DROP CONSTRAINT assistant_reminder_taps_source_check;
    ALTER TABLE assistant_reminder_taps ADD CONSTRAINT assistant_reminder_taps_source_check CHECK (source IN ('n8n_bridge'));
    ALTER TABLE assistant_reminder_taps DROP CONSTRAINT assistant_reminder_taps_action_check;
    ALTER TABLE assistant_reminder_taps ADD CONSTRAINT assistant_reminder_taps_action_check CHECK (action IN ('confirm'));
  `);
}
