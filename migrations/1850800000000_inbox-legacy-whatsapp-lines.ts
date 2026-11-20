import type { MigrationBuilder } from 'node-pg-migrate';

export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    CREATE TABLE inbox_legacy_whatsapp_lines (
      receiver_number text PRIMARY KEY CHECK (receiver_number ~ '^[+][1-9][0-9]{6,14}$'),
      tenant_id uuid NOT NULL,
      client_id uuid NOT NULL,
      confirmed_by text REFERENCES "user"(id) ON DELETE SET NULL,
      confirmed_at timestamptz NOT NULL DEFAULT now(),
      FOREIGN KEY (client_id, tenant_id) REFERENCES clients(id, tenant_id) ON DELETE CASCADE
    );
    CREATE INDEX inbox_legacy_whatsapp_lines_scope_idx ON inbox_legacy_whatsapp_lines(tenant_id, client_id);
  `);
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.dropTable('inbox_legacy_whatsapp_lines');
}
