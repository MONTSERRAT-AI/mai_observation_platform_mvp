import type {MigrationBuilder} from 'node-pg-migrate';

/** Keep accounting evidence when an existing account/user deletion unlinks its actor. */
export async function up(pgm:MigrationBuilder):Promise<void>{pgm.sql(`
  ALTER TABLE native_assistant_meta_tariffs
    DROP CONSTRAINT native_assistant_meta_tariffs_recorded_by_fkey,
    ALTER COLUMN recorded_by DROP NOT NULL,
    ADD CONSTRAINT native_assistant_meta_tariffs_recorded_by_fkey FOREIGN KEY(recorded_by) REFERENCES "user"(id) ON DELETE SET NULL;
  ALTER TABLE native_assistant_charge_reconciliations
    DROP CONSTRAINT native_assistant_charge_reconciliations_recorded_by_fkey,
    ALTER COLUMN recorded_by DROP NOT NULL,
    ADD CONSTRAINT native_assistant_charge_reconciliations_recorded_by_fkey FOREIGN KEY(recorded_by) REFERENCES "user"(id) ON DELETE SET NULL;
  ALTER TABLE native_assistant_shared_allocations
    DROP CONSTRAINT native_assistant_shared_allocations_recorded_by_fkey,
    ALTER COLUMN recorded_by DROP NOT NULL,
    ADD CONSTRAINT native_assistant_shared_allocations_recorded_by_fkey FOREIGN KEY(recorded_by) REFERENCES "user"(id) ON DELETE SET NULL;

  CREATE OR REPLACE FUNCTION native_assistant_usage_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN
    -- FK SET NULL runs inside the user-deletion trigger. Direct UPDATE (depth 1),
    -- another actor, or any change to the rest of the evidence stays forbidden.
    IF pg_trigger_depth()>1
      AND TG_TABLE_NAME IN ('native_assistant_meta_tariffs','native_assistant_charge_reconciliations','native_assistant_shared_allocations')
      AND to_jsonb(OLD)->>'recorded_by' IS NOT NULL
      AND to_jsonb(NEW)->>'recorded_by' IS NULL
      AND (to_jsonb(NEW)-'recorded_by')=(to_jsonb(OLD)-'recorded_by')
      AND NOT EXISTS(SELECT 1 FROM "user" u WHERE u.id=to_jsonb(OLD)->>'recorded_by')
    THEN RETURN NEW; END IF;
    RAISE EXCEPTION 'native assistant usage is immutable; append verified reconciliation instead' USING ERRCODE='23514';
  END;
  $$;
`);}

export async function down(pgm:MigrationBuilder):Promise<void>{pgm.sql(`
  DO $$ BEGIN
    IF EXISTS(SELECT 1 FROM native_assistant_meta_tariffs WHERE recorded_by IS NULL)
      OR EXISTS(SELECT 1 FROM native_assistant_charge_reconciliations WHERE recorded_by IS NULL)
      OR EXISTS(SELECT 1 FROM native_assistant_shared_allocations WHERE recorded_by IS NULL)
    THEN RAISE EXCEPTION 'Cannot restore required usage actors after user deletion; keep the forward migration to retain evidence' USING ERRCODE='23514'; END IF;
  END $$;
  ALTER TABLE native_assistant_meta_tariffs
    DROP CONSTRAINT native_assistant_meta_tariffs_recorded_by_fkey,
    ALTER COLUMN recorded_by SET NOT NULL,
    ADD CONSTRAINT native_assistant_meta_tariffs_recorded_by_fkey FOREIGN KEY(recorded_by) REFERENCES "user"(id);
  ALTER TABLE native_assistant_charge_reconciliations
    DROP CONSTRAINT native_assistant_charge_reconciliations_recorded_by_fkey,
    ALTER COLUMN recorded_by SET NOT NULL,
    ADD CONSTRAINT native_assistant_charge_reconciliations_recorded_by_fkey FOREIGN KEY(recorded_by) REFERENCES "user"(id);
  ALTER TABLE native_assistant_shared_allocations
    DROP CONSTRAINT native_assistant_shared_allocations_recorded_by_fkey,
    ALTER COLUMN recorded_by SET NOT NULL,
    ADD CONSTRAINT native_assistant_shared_allocations_recorded_by_fkey FOREIGN KEY(recorded_by) REFERENCES "user"(id);
  CREATE OR REPLACE FUNCTION native_assistant_usage_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'native assistant usage is immutable; append verified reconciliation instead' USING ERRCODE='23514'; END;
  $$;
`);}
