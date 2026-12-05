import type { MigrationBuilder } from 'node-pg-migrate';

/**
 * FASE 3 · PR B — closing margin PER PROFESSIONAL («Permitir terminar después de la hora de
 * salida» · «Margen: N minutos»).
 *
 * Rule (src/scheduling/availability.ts): a service must START inside the professional's working
 * hours and the site's opening hours; with the margin ON it may END up to N minutes after the
 * professional's end of shift (the end of their last range that day), even after the site's
 * closing time — the professional stays to finish. Breaks, time off, closures and other
 * appointments still block that time. With the margin OFF, behaviour is exactly as before.
 *
 *  closing_margin_enabled  default false — every existing professional keeps today's behaviour.
 *  closing_margin_min      the N, remembered even while off (default 20); 5–120 minutes.
 *
 * ADDITIVE ONLY: two NOT NULL columns with constant defaults (metadata-only in Postgres 11+, no
 * table rewrite) and one CHECK, validated over ~tens of rows. Not PII, not money: read by the
 * availability loader and the Equipo ficha. lock_timeout makes the deploy fail (keeping the old
 * version) instead of queueing behind a long transaction.
 */
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    SET LOCAL lock_timeout = '10s';
    ALTER TABLE staff
      ADD COLUMN closing_margin_enabled boolean NOT NULL DEFAULT false,
      ADD COLUMN closing_margin_min integer NOT NULL DEFAULT 20,
      ADD CONSTRAINT staff_closing_margin_min_check CHECK (closing_margin_min BETWEEN 5 AND 120);
  `);
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    ALTER TABLE staff
      DROP CONSTRAINT IF EXISTS staff_closing_margin_min_check,
      DROP COLUMN IF EXISTS closing_margin_min,
      DROP COLUMN IF EXISTS closing_margin_enabled;
  `);
}
