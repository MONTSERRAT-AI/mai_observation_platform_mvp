import type { MigrationBuilder } from 'node-pg-migrate';

/**
 * BOOKING PAGE ADDRESSES NEVER DIE. Additive; no existing row changes (every current slug —
 * Gallery's `test` included — stays exactly as it is and keeps resolving).
 *
 *  site_slug_history   one row per RETIRED address: slug (globally unique) → the site it belonged
 *                      to. /book/{old} answers 308 to the site's CURRENT address, however many
 *                      times it was renamed (each old slug points at the site, not at the next
 *                      slug, so there is no chain to walk). A site that is ever hard-deleted keeps
 *                      its retired slugs reserved (site_id → NULL, the link 404s, nobody else can
 *                      take it).
 *
 *  sites_slug_guard    BEFORE INSERT / UPDATE OF slug on sites: a slug retired by ANOTHER site is
 *                      refused (unique_violation, constraint sites_slug_retired). A site may take
 *                      back one of its own old slugs. Takes one transaction-level advisory lock so
 *                      two concurrent writes cannot both pass the check (sites.slug's own UNIQUE
 *                      covers the current slugs).
 *  sites_slug_retire   AFTER UPDATE OF slug: the old slug goes into the history; the new slug, if
 *                      it was this site's own retired one, leaves it.
 *
 * Every path that writes sites.slug (the booking-page screen, site creation, scripts) is covered
 * because the rule lives in the database.
 */
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    CREATE TABLE site_slug_history (
      slug text PRIMARY KEY CHECK (slug ~ '^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$'),
      site_id uuid REFERENCES sites (id) ON DELETE SET NULL,
      tenant_id uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
      client_id uuid NOT NULL,
      retired_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX site_slug_history_site_idx ON site_slug_history (site_id);

    CREATE FUNCTION sites_slug_guard() RETURNS trigger LANGUAGE plpgsql AS $fn$
    BEGIN
      IF TG_OP = 'UPDATE' AND NEW.slug = OLD.slug THEN
        RETURN NEW;
      END IF;
      PERFORM pg_advisory_xact_lock(hashtext('sites.slug'));
      IF EXISTS (SELECT 1 FROM site_slug_history h WHERE h.slug = NEW.slug AND h.site_id IS DISTINCT FROM NEW.id) THEN
        RAISE EXCEPTION 'booking address % is retired by another page', NEW.slug
          USING ERRCODE = 'unique_violation', CONSTRAINT = 'sites_slug_retired';
      END IF;
      RETURN NEW;
    END
    $fn$;

    CREATE FUNCTION sites_slug_retire() RETURNS trigger LANGUAGE plpgsql AS $fn$
    BEGIN
      DELETE FROM site_slug_history WHERE slug = NEW.slug AND site_id = NEW.id;
      INSERT INTO site_slug_history (slug, site_id, tenant_id, client_id) VALUES (OLD.slug, NEW.id, NEW.tenant_id, NEW.client_id);
      RETURN NULL;
    END
    $fn$;

    CREATE TRIGGER sites_slug_guard BEFORE INSERT OR UPDATE OF slug ON sites
      FOR EACH ROW EXECUTE FUNCTION sites_slug_guard();
    CREATE TRIGGER sites_slug_retire AFTER UPDATE OF slug ON sites
      FOR EACH ROW WHEN (OLD.slug IS DISTINCT FROM NEW.slug) EXECUTE FUNCTION sites_slug_retire();
  `);
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    DROP TRIGGER sites_slug_retire ON sites;
    DROP TRIGGER sites_slug_guard ON sites;
    DROP FUNCTION sites_slug_retire();
    DROP FUNCTION sites_slug_guard();
    DROP TABLE site_slug_history;
  `);
}
