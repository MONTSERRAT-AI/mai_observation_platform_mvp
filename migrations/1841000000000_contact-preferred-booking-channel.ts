import type { MigrationBuilder } from 'node-pg-migrate';

/**
 * PHASE 3 §3 — "Canal preferido" becomes a DERIVED, maintained value, never typed by hand.
 *
 * The old manual `preferred_channel` (whatsapp/email/phone/sms) had a near-empty fill-rate (G-05:
 * only the contact form ever wrote it; in Gallery it is set on 0 of 517 contacts) and conflated
 * "how to reach them" with "how they book". It is replaced by a derived booking channel computed
 * from the facts — the contact's own appointments:
 *   - the channel of their last ≤10 NON-CANCELLED bookings, by count, ties broken by the most
 *     recent booking. A booking's channel is read from appointments.origin:
 *        n8n → whatsapp · public → pagina_reservas · internal/walk_in → presencial
 *   - with no bookings yet: the channel of their FIRST CONTACT (whatsapp for an organic/ad origin,
 *     pagina_reservas for a booking-page origin), flagged `is_first_contact` so the UI can label it
 *     "(primer contacto)". Indeterminate first contact → NULL ("—").
 *
 * Like Tipo de cliente, the app MAINTAINS this live (every booking / cancellation / merge, plus the
 * periodic worker refresh); the single-sourced derivation lives in recomputePreferredChannel()
 * (src/db/repositories/contacts.ts). This migration only adds the columns and retires the manual
 * one — the initial fill is done by `npm run canal-preferido:backfill` (DRY-RUN first, then --apply),
 * so the operator previews the distribution before writing. Additive + reversible: `down` recreates
 * the (empty) manual column with its original CHECK and drops the derived columns. No data is lost
 * on `down` because the manual column carries nothing in production.
 */
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    ALTER TABLE contacts
      ADD COLUMN preferred_booking_channel text
        CONSTRAINT contacts_preferred_booking_channel_valid
        CHECK (preferred_booking_channel IS NULL OR preferred_booking_channel IN ('whatsapp','pagina_reservas','presencial')),
      ADD COLUMN preferred_booking_channel_is_first_contact boolean NOT NULL DEFAULT false;

    -- Retire the manual field (G-05). Empty in production, so no backup is needed.
    ALTER TABLE contacts DROP CONSTRAINT contacts_preferred_channel_valid;
    ALTER TABLE contacts DROP COLUMN preferred_channel;
  `);
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    ALTER TABLE contacts
      ADD COLUMN preferred_channel text
        CONSTRAINT contacts_preferred_channel_valid
        CHECK (preferred_channel IS NULL OR preferred_channel IN ('whatsapp','email','phone','sms'));

    ALTER TABLE contacts DROP COLUMN preferred_booking_channel_is_first_contact;
    ALTER TABLE contacts DROP COLUMN preferred_booking_channel;
  `);
}
