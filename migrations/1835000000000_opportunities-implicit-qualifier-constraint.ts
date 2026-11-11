import type { MigrationBuilder } from 'node-pg-migrate';

/**
 * PHASE 1 §6 (G-02) follow-up — make the implicit/explicit invariant unbreakable.
 *
 * Migration 1833 corrected the rows that carried BOTH `qualified_implicitly = true` and a
 * `qualified_by`, and the engine stopped producing them. But the pipeline backfill still stamped
 * `qualified_by = 'system'` on every implicitly-qualified sale, so after `pipeline:backfill --apply`
 * the overlap reappeared (the §6 verification check went from 0 back to 35). The backfill is fixed in
 * the same commit; this migration closes the gap for good:
 *
 *   1. Re-correct any surviving overlap rows the same way 1833 did (idempotent — 0 rows on a DB that
 *      is already clean, e.g. a fresh test DB).
 *   2. Add a CHECK constraint so NO write path — engine, backfill, or a future one — can ever store
 *      both again: a sale is either implicitly qualified (no qualifier) or explicitly qualified.
 *
 * Reversible: `down` drops the constraint. The data correction in step 1 is one-way (the stray
 * qualifier carried no information beyond the booking/payment event, exactly as in 1833), so `down`
 * does not — and cannot meaningfully — restore it.
 */
export async function up(pgm: MigrationBuilder): Promise<void> {
  // 1. Correct any existing overlap rows first, so the constraint validates cleanly.
  pgm.sql(`
    UPDATE opportunities
       SET qualified_by = NULL, updated_at = now()
     WHERE qualified_implicitly = true
       AND qualified_by IS NOT NULL;
  `);
  // 2. Forbid the overlap on every future write.
  pgm.sql(`
    ALTER TABLE opportunities
      ADD CONSTRAINT opportunities_implicit_qualifier_chk
      CHECK (qualified_implicitly = false OR qualified_by IS NULL);
  `);
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`ALTER TABLE opportunities DROP CONSTRAINT IF EXISTS opportunities_implicit_qualifier_chk;`);
}
