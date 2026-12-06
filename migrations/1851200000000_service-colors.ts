import type { MigrationBuilder } from 'node-pg-migrate';

/**
 * fase-2 A — a COLOUR per service (Catálogo → Servicios), from a curated palette of 12
 * (src/scheduling/serviceColors.ts). The Agenda paints each appointment with it.
 *
 *  services.color  NULL = never chosen: the screens show the colour the service's family
 *                  (services.category) gave it until now, so nothing changes colour on deploy.
 *
 * Backfill: a service that already HAD a colour (a stored category) keeps it as its starting
 * value — cut → blue, grooming → orange, color → violet, feature → green, the Agenda's dots
 * until now. Uncategorised services stay NULL (the screens keep inferring them exactly as
 * before); a migration does not make catalogue decisions (see backfillServiceCategory.ts).
 *
 * ADDITIVE ONLY: one nullable column (metadata-only), one CHECK and one UPDATE over the
 * catalogue (tens of rows). Not PII, not money. lock_timeout makes the deploy fail (keeping the
 * old version) instead of queueing behind a long transaction. The keys are spelled out here on
 * purpose: a migration must not change if the palette module later grows.
 */
const COLORS = ['blue', 'orange', 'violet', 'green', 'pink', 'teal', 'sand', 'sky', 'coral', 'lime', 'plum', 'slate'];

export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    SET LOCAL lock_timeout = '10s';
    ALTER TABLE services
      ADD COLUMN color text,
      ADD CONSTRAINT services_color_valid CHECK (color IS NULL OR color IN (${COLORS.map((c) => `'${c}'`).join(', ')}));
    UPDATE services
       SET color = CASE category
                     WHEN 'cut' THEN 'blue'
                     WHEN 'grooming' THEN 'orange'
                     WHEN 'color' THEN 'violet'
                     WHEN 'feature' THEN 'green'
                   END
     WHERE color IS NULL AND category IS NOT NULL;
  `);
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    ALTER TABLE services
      DROP CONSTRAINT IF EXISTS services_color_valid,
      DROP COLUMN IF EXISTS color;
  `);
}
