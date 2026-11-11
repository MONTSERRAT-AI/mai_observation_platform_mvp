import type { MigrationBuilder } from 'node-pg-migrate';

/**
 * PHASE 1 §7 (G-01) — "Tipo de cliente": a DERIVED, maintained relationship type that replaces the
 * manual contacts.stage lifecycle (which never auto-advanced, so a contact with visits still read
 * "Nuevo"). Computed from the facts — completed appointments — never edited by hand:
 *   - sin_visitas: no completed appointment
 *   - cliente:     exactly 1 completed appointment
 *   - recurrente:  2+ completed appointments
 *   - inactivo:    has visits, but none in the last 60 days (CUSTOMER_TYPE_INACTIVE_DAYS)
 * inactivo takes precedence over cliente/recurrente. The app maintains the column on every
 * completion / correction / cancellation / merge and a periodic worker refresh (so inactivity stays
 * fresh over time); this migration adds the column and does the initial derivation. The old `stage`
 * column stays (it still carries the archive action, stage='archived'); only its manual lifecycle
 * use is retired in the UI. Additive + reversible.
 */
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    ALTER TABLE contacts
      ADD COLUMN customer_type text NOT NULL DEFAULT 'sin_visitas'
        CONSTRAINT contacts_customer_type_check CHECK (customer_type IN ('sin_visitas','cliente','recurrente','inactivo'));
    CREATE INDEX contacts_customer_type_idx ON contacts (tenant_id, client_id, customer_type);

    -- Initial derivation (the same rule src/db/repositories/contacts.ts maintains live).
    UPDATE contacts c
       SET customer_type = CASE
             WHEN v.n = 0 THEN 'sin_visitas'
             WHEN v.last_at < now() - interval '60 days' THEN 'inactivo'
             WHEN v.n = 1 THEN 'cliente'
             ELSE 'recurrente' END
      FROM (
        SELECT ct.id,
               count(a.*) FILTER (WHERE a.status = 'completed') AS n,
               max(a.start_at) FILTER (WHERE a.status = 'completed') AS last_at
          FROM contacts ct
          LEFT JOIN appointments a ON a.contact_id = ct.id AND a.tenant_id = ct.tenant_id
         GROUP BY ct.id
      ) v
     WHERE c.id = v.id;
  `);
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    DROP INDEX IF EXISTS contacts_customer_type_idx;
    ALTER TABLE contacts DROP COLUMN customer_type;
  `);
}
