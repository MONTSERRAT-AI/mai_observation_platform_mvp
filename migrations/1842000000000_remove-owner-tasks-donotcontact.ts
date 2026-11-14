import type { MigrationBuilder } from 'node-pg-migrate';

/**
 * PHASE 3 §5 — permanently remove Dueño (contacts.assigned_to), Tareas (crm_tasks) and No contactar
 * (contacts.do_not_contact). Operator decision: these three were unused or inert in practice
 * (assigned_to set on 2 of 517; 0 tasks; do_not_contact honoured by no sender — audit G-04).
 *
 * BACKUP FIRST: run `npm run crm-legacy:export` in production before deploying this migration (it
 * writes the current owner/owner_changed/tasks/do_not_contact values to a timestamped JSON file).
 *
 * Reversible where it can be: `down` recreates the EMPTY columns + table (same shape as the original
 * migrations 1782000000000 / 1782700000000 / 1783300000000); the DATA restore comes from the backup
 * file, not from `down`.
 *
 * The crm_activity_events `owner_changed` / `task_*` rows are jsonb detail (not FKs); they are LEFT in
 * place as harmless orphans — the app no longer reads them (removed from the timeline source + copy).
 * The event-type CHECK still lists those values, deliberately: narrowing it would fail validation on
 * the existing rows, and it costs nothing to leave (no new writer ever produces them again).
 */
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    DROP TABLE IF EXISTS crm_tasks;
    DROP INDEX IF EXISTS contacts_assigned_idx;
    ALTER TABLE contacts DROP COLUMN assigned_to;
    ALTER TABLE contacts DROP COLUMN do_not_contact;
  `);
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    -- Dueño (empty) — same shape as migrations/1782000000000_crm-contacts.ts.
    ALTER TABLE contacts ADD COLUMN assigned_to text REFERENCES "user" (id) ON DELETE SET NULL;
    CREATE INDEX contacts_assigned_idx ON contacts (assigned_to);

    -- No contactar (empty) — same shape as migrations/1783300000000_contact-communication.ts.
    ALTER TABLE contacts ADD COLUMN do_not_contact boolean NOT NULL DEFAULT false;

    -- Tareas (empty) — same shape as migrations/1782700000000_crm-operational.ts.
    CREATE TABLE crm_tasks (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
      client_id uuid NOT NULL,
      contact_id uuid NOT NULL,
      title text NOT NULL CHECK (char_length(btrim(title)) BETWEEN 1 AND 300),
      description text CHECK (description IS NULL OR char_length(description) <= 10000),
      status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'completed', 'cancelled')),
      priority text NOT NULL DEFAULT 'normal' CHECK (priority IN ('low', 'normal', 'high')),
      due_at timestamptz,
      assigned_to_user_id text,
      created_by_user_id text,
      completed_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT crm_tasks_completed_consistency
        CHECK ((status = 'completed') = (completed_at IS NOT NULL)),
      CONSTRAINT crm_tasks_client_fkey FOREIGN KEY (client_id, tenant_id)
        REFERENCES clients (id, tenant_id),
      CONSTRAINT crm_tasks_contact_fkey FOREIGN KEY (contact_id, tenant_id, client_id)
        REFERENCES contacts (id, tenant_id, client_id) ON DELETE CASCADE,
      CONSTRAINT crm_tasks_assignee_fkey FOREIGN KEY (tenant_id, assigned_to_user_id)
        REFERENCES tenant_members (tenant_id, user_id) ON DELETE SET NULL (assigned_to_user_id),
      CONSTRAINT crm_tasks_author_fkey FOREIGN KEY (tenant_id, created_by_user_id)
        REFERENCES tenant_members (tenant_id, user_id) ON DELETE SET NULL (created_by_user_id)
    );
    CREATE INDEX crm_tasks_open_due_idx ON crm_tasks (tenant_id, client_id, due_at) WHERE status = 'open';
    CREATE INDEX crm_tasks_assignee_open_idx ON crm_tasks (tenant_id, client_id, assigned_to_user_id, due_at) WHERE status = 'open';
    CREATE INDEX crm_tasks_contact_idx ON crm_tasks (tenant_id, client_id, contact_id, due_at);
    CREATE INDEX crm_tasks_contact_created_idx ON crm_tasks (tenant_id, client_id, contact_id, created_at DESC);
  `);
}
