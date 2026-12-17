import type { MigrationBuilder } from 'node-pg-migrate';

/**
 * saas-ES PR 3a — coexistence (the WhatsApp Business app number) receiving rules. ADDITIVE:
 *  - two more sync states, kept apart from the existing ones (docs/saas/saas-es-coexistencia.md §1.3, operator
 *    decision 3 of 2026-12-16):
 *      'unconfirmed' — Meta answered 135000 to the one-time sync request. Meta documents 135000 as a
 *                      GENERIC error, so it counts as done but stays visible to the MAI team;
 *      'expired'     — Meta answered 2593108: the 24-hour window after the signup ended;
 *  - the Graph error code of each sync request (visible to the MAI team, never shown to the owner);
 *  - when each sync request was sent.
 * 'not_authorized' keeps meaning «the business declined history» (webhook error 2593109), which is not
 * the same as a complete history with no messages. No row is touched.
 */
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    ALTER TABLE inbox_channel_coexistence DROP CONSTRAINT inbox_channel_coexistence_contacts_state_check;
    ALTER TABLE inbox_channel_coexistence ADD CONSTRAINT inbox_channel_coexistence_contacts_state_check
      CHECK (contacts_state IN ('not_requested','requesting','requested','receiving','unknown','error','unconfirmed','expired'));
    ALTER TABLE inbox_channel_coexistence DROP CONSTRAINT inbox_channel_coexistence_history_state_check;
    ALTER TABLE inbox_channel_coexistence ADD CONSTRAINT inbox_channel_coexistence_history_state_check
      CHECK (history_state IN ('not_requested','requesting','requested','receiving','complete','not_authorized','unknown','error','unconfirmed','expired'));
    ALTER TABLE inbox_channel_coexistence
      ADD COLUMN contacts_error_code integer CHECK (contacts_error_code IS NULL OR contacts_error_code BETWEEN 0 AND 99999999),
      ADD COLUMN history_error_code integer CHECK (history_error_code IS NULL OR history_error_code BETWEEN 0 AND 99999999),
      ADD COLUMN contacts_requested_at timestamptz,
      ADD COLUMN history_requested_at timestamptz;
  `);
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    UPDATE inbox_channel_coexistence SET contacts_state = 'unknown' WHERE contacts_state IN ('unconfirmed','expired');
    UPDATE inbox_channel_coexistence SET history_state = 'unknown' WHERE history_state IN ('unconfirmed','expired');
    ALTER TABLE inbox_channel_coexistence
      DROP COLUMN history_requested_at, DROP COLUMN contacts_requested_at,
      DROP COLUMN history_error_code, DROP COLUMN contacts_error_code;
    ALTER TABLE inbox_channel_coexistence DROP CONSTRAINT inbox_channel_coexistence_history_state_check;
    ALTER TABLE inbox_channel_coexistence ADD CONSTRAINT inbox_channel_coexistence_history_state_check
      CHECK (history_state IN ('not_requested','requesting','requested','receiving','complete','not_authorized','unknown','error'));
    ALTER TABLE inbox_channel_coexistence DROP CONSTRAINT inbox_channel_coexistence_contacts_state_check;
    ALTER TABLE inbox_channel_coexistence ADD CONSTRAINT inbox_channel_coexistence_contacts_state_check
      CHECK (contacts_state IN ('not_requested','requesting','requested','receiving','unknown','error'));
  `);
}
