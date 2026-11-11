import type { MigrationBuilder } from 'node-pg-migrate';

/**
 * PHASE 1 §6 (G-02) — data correction for the QA10 overlap.
 *
 * How it happened: when a sale was qualified IMPLICITLY (a direct booking / a payment that skipped
 * the qualify step), the engine still stamped `qualified_by` with the ACTOR who booked (e.g. 'bot').
 * So a bot-booked sale was `qualified_implicitly = true` AND `qualified_by = 'bot'` at once, and the
 * QA10 query — which read `qualified_by = 'bot'` as "explicitly qualified by bot" — double-counted
 * those sales (114 implicit + 62 by bot > 157 reached).
 *
 * The invariant going forward (enforced in the engine): a sale is EITHER implicitly qualified (no
 * qualifier) OR explicitly qualified (qualified_by set by the qualify step) — never both. This
 * migration brings existing rows in line: any implicitly-qualified sale loses its stray qualifier.
 *
 * One-way data correction: `down` cannot restore the old actor values (they carried no information
 * the booking event does not already hold), so it is an intentional no-op.
 */
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    UPDATE opportunities
       SET qualified_by = NULL, updated_at = now()
     WHERE qualified_implicitly = true
       AND qualified_by IS NOT NULL;
  `);
}

export async function down(): Promise<void> {
  // No-op: the stray qualifier on implicitly-qualified sales carried no information beyond the
  // booking/payment event, so there is nothing to restore.
}
