import type { MigrationBuilder } from 'node-pg-migrate';

/**
 * saas-3.2 — the neutral value 'bot' for what the bot creates and does (design saas-1 §7.6, option B).
 *
 * Today the bot's appointments carry origin = 'n8n' / created_by_type = 'n8n', and its changes
 * actor_type = 'n8n'. When the engine (3.4) answers, 'n8n' would be false, so it will write 'bot'.
 * Every reader treats 'n8n' and 'bot' as ONE bot origin (src/scheduling/botValues.ts).
 *
 * ADDITIVE ONLY. Writes no rows; every existing row keeps 'n8n', and 'n8n' stays valid (the n8n
 * routes keep writing it until n8n is retired). The three CHECKs that list the values today gain
 * 'bot'; nothing else changes. These are the only constraints on origin/actor values: the other
 * columns that mention 'n8n' (client_assistant_settings.mode, native_assistant_shared_allocations
 * .resource) name n8n THE SYSTEM, not the bot as an actor, and stay as they are.
 *
 * Lock: DROP/ADD CONSTRAINT takes ACCESS EXCLUSIVE on appointments and appointment_events for the
 * length of one scan of each (production: a few thousand rows, milliseconds).
 *
 * down: refuses while any 'bot' row exists (it never rewrites a row); with none, restores the
 * original lists exactly.
 */
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    ALTER TABLE appointments
      DROP CONSTRAINT appointments_origin_check,
      ADD CONSTRAINT appointments_origin_check
        CHECK (origin IN ('public', 'n8n', 'bot', 'internal', 'walk_in')),
      DROP CONSTRAINT appointments_created_by_type_check,
      ADD CONSTRAINT appointments_created_by_type_check
        CHECK (created_by_type IN ('system', 'agent', 'public', 'n8n', 'bot'));

    ALTER TABLE appointment_events
      DROP CONSTRAINT appointment_events_actor_type_check,
      ADD CONSTRAINT appointment_events_actor_type_check
        CHECK (actor_type IN ('system', 'agent', 'public', 'n8n', 'bot'));
  `);
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    DO $$
    BEGIN
      IF EXISTS (SELECT 1 FROM appointments WHERE origin = 'bot' OR created_by_type = 'bot')
         OR EXISTS (SELECT 1 FROM appointment_events WHERE actor_type = 'bot') THEN
        RAISE EXCEPTION 'saas-3.2 down refused: rows with the value ''bot'' exist (never rewritten here)';
      END IF;
    END $$;

    ALTER TABLE appointments
      DROP CONSTRAINT appointments_origin_check,
      ADD CONSTRAINT appointments_origin_check
        CHECK (origin IN ('public', 'n8n', 'internal', 'walk_in')),
      DROP CONSTRAINT appointments_created_by_type_check,
      ADD CONSTRAINT appointments_created_by_type_check
        CHECK (created_by_type IN ('system', 'agent', 'public', 'n8n'));

    ALTER TABLE appointment_events
      DROP CONSTRAINT appointment_events_actor_type_check,
      ADD CONSTRAINT appointment_events_actor_type_check
        CHECK (actor_type IN ('system', 'agent', 'public', 'n8n'));
  `);
}
