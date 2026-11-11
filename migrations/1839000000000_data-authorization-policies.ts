import type { MigrationBuilder } from 'node-pg-migrate';

/**
 * PHASE 2 §4 (B-02) — keep the EXACT policy text a customer accepted, recoverable after the policy
 * changes. Contacts store `data_authorization_policy_hash` + `data_authorization_policy_version`; this
 * table stores each distinct policy ONCE, content-addressed by that hash: the full text, its version,
 * and when it was first seen. A contact references its policy by hash, so showing "what exactly did
 * this person accept" is a hash lookup — and a later policy version never overwrites an older one
 * (a new text → a new hash → a new row).
 *
 * Content-addressed and tenant-agnostic: the hash is over the canonical policy text + version, which
 * is the same across clients (per-client wording only substitutes the business name / privacy-policy
 * link, not the substance). Reversible.
 */
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    CREATE TABLE data_authorization_policies (
      hash text PRIMARY KEY,
      version text NOT NULL,
      text text NOT NULL,
      first_seen_at timestamptz NOT NULL DEFAULT now()
    );
  `);
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`DROP TABLE IF EXISTS data_authorization_policies;`);
}
