import type { MigrationBuilder } from 'node-pg-migrate';

/** A personal reminder preference, never a resolution or a message-send queue. */
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    CREATE TABLE mai_task_snoozes (
      tenant_id uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
      client_id uuid NOT NULL,
      user_id text NOT NULL REFERENCES "user" (id) ON DELETE CASCADE,
      task_kind text NOT NULL CHECK (task_kind IN ('conversation', 'appointment')),
      task_id uuid NOT NULL,
      snoozed_until timestamptz NOT NULL,
      updated_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (tenant_id, client_id, user_id, task_kind, task_id),
      FOREIGN KEY (client_id, tenant_id) REFERENCES clients (id, tenant_id) ON DELETE CASCADE
    );
  `);
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.sql('DROP TABLE IF EXISTS mai_task_snoozes');
}
