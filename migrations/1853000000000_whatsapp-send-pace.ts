import type { MigrationBuilder } from 'node-pg-migrate';

/**
 * saas-ES PR 3d — the per-number sending pace (src/connections/sendPace.ts). Meta fixes a coexistence
 * number (WhatsApp Business app + MAI) at 20 messages per second; MAI paces every number at 15 per
 * second, shared by Web, Worker and Engine through this counter (one row per number and second).
 * UNLOGGED: a crash only forgets the last seconds, which is harmless. Rows older than a minute are
 * deleted by the pacer itself. ADDITIVE: a new table, nothing else touched.
 */
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    CREATE UNLOGGED TABLE whatsapp_send_pace (
      phone_number_id text NOT NULL CHECK (phone_number_id ~ '^[0-9]{1,80}$'),
      second timestamptz NOT NULL,
      sent integer NOT NULL CHECK (sent >= 1),
      PRIMARY KEY (phone_number_id, second)
    );
  `);
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`DROP TABLE whatsapp_send_pace;`);
}
