import type { MigrationBuilder } from 'node-pg-migrate';

/**
 * PHASE 2 §4 (audit B-02) — persist the data-processing authorization the customer gives on the
 * PUBLIC BOOKING PAGE (the existing required checkbox). Until now that checkbox was validated and
 * discarded, so every booking-page contact stayed messaging_consent='unknown' → "Sin confirmar".
 *
 * This is a SEPARATE concept from messaging_consent (which is untouched here): it is the habeas-data /
 * data-processing authorization the operator relies on, collected ONLY on the booking page (the bot
 * never asks for it). A row with `data_authorization_at` set means "authorized: yes, on that date,
 * from that source, having accepted that policy version". Absent = "No aplica" (a WhatsApp/agenda
 * contact that never saw the checkbox) — never "Sin confirmar".
 *
 *  - data_authorization_at             when they authorized (NULL = not authorized / not applicable)
 *  - data_authorization_source         'booking_page'
 *  - data_authorization_policy_hash    SHA-256 of the exact policy text shown (tamper-evident)
 *  - data_authorization_policy_version a human version label for the policy in effect
 *  - data_authorization_reconstructed  true when recorded by the §4 backfill (the checkbox was
 *                                      mandatory to submit, so a past booking-page booking DID accept)
 *
 * Reversible.
 */
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    ALTER TABLE contacts
      ADD COLUMN data_authorization_at timestamptz,
      ADD COLUMN data_authorization_source text CHECK (data_authorization_source IS NULL OR char_length(data_authorization_source) <= 100),
      ADD COLUMN data_authorization_policy_hash text CHECK (data_authorization_policy_hash IS NULL OR char_length(data_authorization_policy_hash) <= 128),
      ADD COLUMN data_authorization_policy_version text CHECK (data_authorization_policy_version IS NULL OR char_length(data_authorization_policy_version) <= 100),
      ADD COLUMN data_authorization_reconstructed boolean NOT NULL DEFAULT false;
  `);
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    ALTER TABLE contacts
      DROP COLUMN IF EXISTS data_authorization_at,
      DROP COLUMN IF EXISTS data_authorization_source,
      DROP COLUMN IF EXISTS data_authorization_policy_hash,
      DROP COLUMN IF EXISTS data_authorization_policy_version,
      DROP COLUMN IF EXISTS data_authorization_reconstructed;
  `);
}
