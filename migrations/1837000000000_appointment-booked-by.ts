import type { MigrationBuilder } from 'node-pg-migrate';

/**
 * PHASE 2 §2 (audit G-12) — durable third-party ("booked-by") capture.
 *
 * Until now the booker was recorded only as the ATTENDEE contact's origin (booked_by_contact +
 * origin_ref_contact_id), and only when that attendee contact was NEWLY created by the booking — so a
 * returning attendee re-booked by someone else recorded nothing, and there was no per-appointment
 * fact (G-12, 0 recorded in production). This adds `appointments.booked_by_contact_id`: the contact
 * of the person who MADE the booking, when they differ from the attendee. It is captured on every
 * third-party booking, regardless of whether the attendee already existed.
 *
 * Reversible.
 */
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    ALTER TABLE appointments
      ADD COLUMN booked_by_contact_id uuid REFERENCES contacts (id) ON DELETE SET NULL;
    -- Find "everything X booked for other people" without scanning.
    CREATE INDEX appointments_booked_by_idx
      ON appointments (tenant_id, client_id, booked_by_contact_id)
      WHERE booked_by_contact_id IS NOT NULL;
  `);
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    DROP INDEX IF EXISTS appointments_booked_by_idx;
    ALTER TABLE appointments DROP COLUMN IF EXISTS booked_by_contact_id;
  `);
}
