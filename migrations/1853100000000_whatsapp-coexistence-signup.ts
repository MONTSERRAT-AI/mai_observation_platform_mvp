import type { MigrationBuilder } from 'node-pg-migrate';

/**
 * saas-ES PR 3b: the coexistence signup ("Conectar el WhatsApp Business que ya uso").
 * Docs: docs/saas/saas-es-coexistencia.md §3–§5. ADDITIVE; no row is rewritten.
 *
 *  - whatsapp_signup_sessions:
 *      · the path the owner chose (`path`). The server decides with it, never with what the popup says alone;
 *      · Meta's session logging, which Meta requires for coexistence: the popup's last event, step,
 *        error code and Meta session id. Codes and ids only, never free text;
 *      · the ms between the popup's FINISH and the server receiving the code (the browser measures it,
 *        so clock skew does not matter). This is one part of the gap in which a live number has no route.
 *  - inbox_channel_coexistence: the health of a coexistence number.
 *      · checked every hour;
 *      · disconnected after 2 failed cycles in a row; a send that fails because of a disconnection
 *        counts as a failed cycle at once (operator decision 5, 2026-12-16);
 *      · when it disconnected and why (a code).
 */
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    ALTER TABLE whatsapp_signup_sessions
      ADD COLUMN path text NOT NULL DEFAULT 'new_number' CHECK (path IN ('new_number','coexistence')),
      ADD COLUMN meta_event text CHECK (meta_event IS NULL OR meta_event ~ '^[A-Z_]{1,60}$'),
      ADD COLUMN meta_step text CHECK (meta_step IS NULL OR meta_step ~ '^[A-Za-z0-9_.-]{1,80}$'),
      ADD COLUMN meta_error_code text CHECK (meta_error_code IS NULL OR meta_error_code ~ '^[A-Za-z0-9_.-]{1,40}$'),
      ADD COLUMN meta_session_id text CHECK (meta_session_id IS NULL OR meta_session_id ~ '^[A-Za-z0-9_.:-]{1,120}$'),
      ADD COLUMN finish_to_complete_ms integer CHECK (finish_to_complete_ms IS NULL OR finish_to_complete_ms BETWEEN 0 AND 3600000);

    ALTER TABLE inbox_channel_coexistence
      ADD COLUMN health_failures integer NOT NULL DEFAULT 0 CHECK (health_failures >= 0),
      ADD COLUMN health_checked_at timestamptz,
      ADD COLUMN disconnected_at timestamptz,
      ADD COLUMN disconnect_code text CHECK (disconnect_code IS NULL OR disconnect_code ~ '^[a-z0-9_]{1,60}$');
  `);
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    ALTER TABLE inbox_channel_coexistence
      DROP COLUMN disconnect_code, DROP COLUMN disconnected_at, DROP COLUMN health_checked_at, DROP COLUMN health_failures;
    ALTER TABLE whatsapp_signup_sessions
      DROP COLUMN finish_to_complete_ms, DROP COLUMN meta_session_id, DROP COLUMN meta_error_code,
      DROP COLUMN meta_step, DROP COLUMN meta_event, DROP COLUMN path;
  `);
}
