import type { MigrationBuilder } from 'node-pg-migrate';

/**
 * saas-3.4-0 — reminder «Confirmo» taps that the n8n bridge hands to the engine (option C).
 *
 * ADDITIVE ONLY, and it writes no rows. A row appears only when a client is on 'mai' with an
 * available engine (never in production before piece 3.4) and n8n's «Confirmar cita (recordatorio)»
 * calls POST /api/scheduling/v1/appointments/:id/confirm: instead of confirming (which would make n8n
 * send its fixed reply, a path with no mode check), the route records the tap here and answers 202.
 * n8n then registers the tap through check ①, which the bridge answers «human», so n8n sends
 * nothing; the registration is linked to this row, and the engine confirms and answers.
 *
 *  - appointment_id: the payload's appointment, as n8n sent it (validated as a UUID; it may not
 *    exist or belong to another client — the engine's confirmation then refuses, as /confirm would).
 *  - contact_id / conversation_id: the appointment's contact and booking conversation at tap time,
 *    the two ways the registration that follows is matched (NULL when the appointment is unknown).
 *  - linked_message_id / linked_at: the registered «Confirmo» this tap was matched to (once).
 *  - outcome: 'deferred' = the bridge handed the tap to the engine (above). 'answered_by_n8n' = n8n
 *    confirmed and sent its fixed text itself (e.g. /confirm could not read the switch and fell back to
 *    today's behavior) while the conversation's registration says MAI: the row is written by the
 *    registration hook, already linked, so the engine does NOT answer that «Confirmo» too.
 */
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    CREATE TABLE assistant_reminder_taps (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id uuid NOT NULL,
      client_id uuid NOT NULL,
      action text NOT NULL CHECK (action IN ('confirm')),
      source text NOT NULL CHECK (source IN ('n8n_bridge')),
      outcome text NOT NULL DEFAULT 'deferred' CHECK (outcome IN ('deferred', 'answered_by_n8n')),
      thread_namespace text NOT NULL CHECK (char_length(thread_namespace) BETWEEN 1 AND 256),
      appointment_id uuid NOT NULL,
      contact_id uuid REFERENCES contacts(id) ON DELETE SET NULL,
      conversation_id uuid REFERENCES conversations(id) ON DELETE SET NULL,
      received_at timestamptz NOT NULL DEFAULT now(),
      linked_message_id uuid REFERENCES handoff_messages(id) ON DELETE SET NULL,
      linked_at timestamptz,
      CONSTRAINT assistant_reminder_taps_linked CHECK ((linked_message_id IS NULL) OR (linked_at IS NOT NULL)),
      CONSTRAINT assistant_reminder_taps_client_fk FOREIGN KEY (client_id, tenant_id)
        REFERENCES clients(id, tenant_id) ON DELETE CASCADE
    );
    CREATE INDEX assistant_reminder_taps_open_idx
      ON assistant_reminder_taps (tenant_id, client_id, received_at DESC) WHERE linked_at IS NULL;
    CREATE INDEX assistant_reminder_taps_appointment_idx
      ON assistant_reminder_taps (tenant_id, appointment_id, received_at DESC);
    CREATE UNIQUE INDEX assistant_reminder_taps_message_uniq
      ON assistant_reminder_taps (linked_message_id) WHERE linked_message_id IS NOT NULL;
  `);
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`DROP TABLE IF EXISTS assistant_reminder_taps;`);
}
