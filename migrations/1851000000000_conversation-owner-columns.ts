import type { MigrationBuilder } from 'node-pg-migrate';

/**
 * saas-2.2 — a conversation can carry its owner directly (design saas-1 §3.2, appendix A-1).
 * ADDITIVE ONLY: three nullable columns, three foreign keys and one index. Nothing existing is
 * dropped, renamed, defaulted or tightened; every current row keeps NULL until the backfill
 * (src/scripts/conversationOwnerBackfill.ts) fills it, and the resolver (src/conversations/owner.ts)
 * falls back to today's workflow/native rule whenever a column is NULL.
 *
 *  client_id           the owning client. Composite FK (client_id, tenant_id) → clients, so a
 *                      conversation can never point at another tenant's client.
 *  channel_account_id  the WhatsApp connection. The connection table piece 2.4 extends
 *                      (inbox_channel_accounts) already exists with UNIQUE (id, tenant_id, client_id),
 *                      so the FK is added NOW (not left for 2.4).
 *  site_id             the chosen site (§8.1). Nothing fills it yet: the engine will (no site is
 *                      guessed).
 *
 * channel_account_id and site_id each get TWO foreign keys:
 *  - a composite one, (x, tenant_id, client_id) → (id, tenant_id, client_id): the connection / site
 *    must belong to the SAME tenant and client as the conversation;
 *  - a plain one, (x) → (id): it guarantees the column empties when the row is deleted. Needed
 *    because deleting a CLIENT nulls conversations.client_id first, after which the composite FK
 *    (MATCH SIMPLE) no longer matches and would leave a dangling id (seen in a test).
 *
 * ON DELETE SET NULL (<column>) everywhere — the conservative choice the design leaves open:
 * deleting a client, a connection or a site works exactly as today (no new RESTRICT that could
 * block an existing delete path) and never deletes a conversation; the column just empties and
 * the resolver falls back to the old rule. The composite FKs are MATCH SIMPLE (Postgres default):
 * with client_id NULL they are not checked, which is what a still-unfilled row needs.
 *
 * Index (tenant_id, client_id, last_message_at DESC): the per-client conversation list the engine
 * and the readers will use once they read the column.
 *
 * Indexes on channel_account_id and site_id: deleting a connection or a site looks up the referencing
 * conversations through them instead of scanning the table (SET NULL on every FK). Postgres is 18.6
 * in staging and production, so `ON DELETE SET NULL (column)` (Postgres 15+) is available.
 *
 * Cost: ADD COLUMN without a default is metadata-only; the FKs validate against all-NULL columns;
 * the indexes build over ~800 rows. lock_timeout makes the migration give up (and the deploy fail,
 * keeping the previous version running) instead of queueing behind a long transaction.
 */
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    SET LOCAL lock_timeout = '10s';

    ALTER TABLE conversations
      ADD COLUMN client_id uuid,
      ADD COLUMN channel_account_id uuid,
      ADD COLUMN site_id uuid;

    ALTER TABLE conversations
      ADD CONSTRAINT conversations_client_fk
        FOREIGN KEY (client_id, tenant_id) REFERENCES clients (id, tenant_id)
        ON DELETE SET NULL (client_id),
      ADD CONSTRAINT conversations_channel_account_fk
        FOREIGN KEY (channel_account_id) REFERENCES inbox_channel_accounts (id)
        ON DELETE SET NULL,
      ADD CONSTRAINT conversations_channel_account_scope_fk
        FOREIGN KEY (channel_account_id, tenant_id, client_id) REFERENCES inbox_channel_accounts (id, tenant_id, client_id)
        ON DELETE SET NULL (channel_account_id),
      ADD CONSTRAINT conversations_site_fk
        FOREIGN KEY (site_id) REFERENCES sites (id)
        ON DELETE SET NULL,
      ADD CONSTRAINT conversations_site_scope_fk
        FOREIGN KEY (site_id, tenant_id, client_id) REFERENCES sites (id, tenant_id, client_id)
        ON DELETE SET NULL (site_id);

    CREATE INDEX conversations_client_activity_idx
      ON conversations (tenant_id, client_id, last_message_at DESC);
    CREATE INDEX conversations_channel_account_idx ON conversations (channel_account_id);
    CREATE INDEX conversations_site_idx ON conversations (site_id);
  `);
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    DROP INDEX IF EXISTS conversations_site_idx;
    DROP INDEX IF EXISTS conversations_channel_account_idx;
    DROP INDEX IF EXISTS conversations_client_activity_idx;
    ALTER TABLE conversations
      DROP CONSTRAINT IF EXISTS conversations_site_scope_fk,
      DROP CONSTRAINT IF EXISTS conversations_site_fk,
      DROP CONSTRAINT IF EXISTS conversations_channel_account_scope_fk,
      DROP CONSTRAINT IF EXISTS conversations_channel_account_fk,
      DROP CONSTRAINT IF EXISTS conversations_client_fk,
      DROP COLUMN IF EXISTS site_id,
      DROP COLUMN IF EXISTS channel_account_id,
      DROP COLUMN IF EXISTS client_id;
  `);
}
