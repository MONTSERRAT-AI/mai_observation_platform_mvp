import type { MigrationBuilder } from 'node-pg-migrate';

/**
 * saas-3.4-0 (optional piece 6) — the n8n drift watch.
 *
 * ADDITIVE ONLY, and it writes no rows. Two nullable columns on `workflows`, filled by the workflow
 * sync that already runs every ingestion cycle (GET /workflows, read-only; no extra call to n8n):
 *  - n8n_version_id: the version n8n is RUNNING for the workflow (its `activeVersionId`, or
 *    `versionId` on an n8n without publishing). Only the opaque id is kept — never the definition.
 *  - n8n_version_seen_at: when that id was first seen.
 * A change of a workflow that answers conversations opens an `bot_workflow_changed` alert
 * (src/watcher/n8nVersionWatch.ts). The first observation only records.
 */
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    ALTER TABLE workflows
      ADD COLUMN n8n_version_id text CHECK (n8n_version_id IS NULL OR char_length(n8n_version_id) BETWEEN 1 AND 128),
      ADD COLUMN n8n_version_seen_at timestamptz;
  `);
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`ALTER TABLE workflows DROP COLUMN IF EXISTS n8n_version_seen_at, DROP COLUMN IF EXISTS n8n_version_id;`);
}
