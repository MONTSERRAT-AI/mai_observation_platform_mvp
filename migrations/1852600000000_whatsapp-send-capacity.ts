import type { MigrationBuilder } from 'node-pg-migrate';

/**
 * saas-ES follow-up — the SENDING CAPACITY of a WhatsApp connection (Meta's `health_status`).
 *
 * Found in the staging sandbox (2026-12-16): checks 1–5 passed and the test send was accepted, but
 * Meta failed it a second later because the business skipped the payment method — Meta then blocks
 * every message the business starts (templates: reminders, the test), while replies still go out.
 *
 *  - send_capacity: NULL = Meta says it can send (or it was never read); 'payment_method' = blocked
 *    for lack of a valid payment method; 'blocked' = blocked for another reason; 'limited' = it can
 *    send, with limits (e.g. business not verified). The Dueño sees the first two, in plain words.
 *  - send_capacity_detail: Meta's health errors ({entity, code, description}) for MAI staff.
 *  - send_capacity_checked_at: when it was last read (checks, health worker, test send, «Ya lo agregué»).
 *
 * ADDITIVE ONLY: three nullable columns, no rows written. Down drops them.
 */
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    ALTER TABLE inbox_channel_accounts
      ADD COLUMN send_capacity text CHECK (send_capacity IS NULL OR send_capacity IN ('payment_method', 'blocked', 'limited')),
      ADD COLUMN send_capacity_detail jsonb,
      ADD COLUMN send_capacity_checked_at timestamptz;
  `);
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    ALTER TABLE inbox_channel_accounts
      DROP COLUMN send_capacity_checked_at,
      DROP COLUMN send_capacity_detail,
      DROP COLUMN send_capacity;
  `);
}
