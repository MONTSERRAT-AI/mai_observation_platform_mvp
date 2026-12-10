import type { MigrationBuilder } from 'node-pg-migrate';

/**
 * saas-3.3 — layered configuration: the versions of each client's «personalidad y conversación»
 * layer (design saas-1 §8.0, appendix A-5).
 *
 * ADDITIVE ONLY, and it writes no rows. Nothing in production reads these tables yet; the engine
 * (3.4) will.
 *
 *  - agent_profile_versions: one row per version of a client's configuration. At most ONE draft and
 *    ONE published version per client (partial unique indexes). A published version is frozen: its
 *    payload and the core/pack versions it was built against never change (trigger). Publishing
 *    turns the draft into the published version and the previous published one into «superseded»,
 *    in one transaction. Rolling back publishes a copy of an older version as a NEW version
 *    (restored_from_version_no), so the history only grows. Versions are never deleted, except a
 *    discarded draft, or by the cascade when the client or tenant is deleted.
 *  - agent_profile_audit: every draft save, discard, publication, refused publication and rollback,
 *    with who, when and the result. Insert-only (trigger), like client_assistant_settings_audit.
 *
 * Choices where appendix A leaves details open (the conservative option each time):
 *  - version_no is per client and never reused; the payload carries its own schema_version;
 *  - the actor's name is kept as it was (actor_name), so «who» survives a deleted user;
 *  - the audit records the environment, because staging is refreshed from a copy of production.
 */
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    CREATE TABLE agent_profile_versions (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id uuid NOT NULL,
      client_id uuid NOT NULL,
      version_no integer NOT NULL CHECK (version_no > 0),
      status text NOT NULL CHECK (status IN ('draft','published','superseded')),
      payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
      core_version text NOT NULL CHECK (core_version ~ '^core@[1-9][0-9]*$'),
      pack_version text NOT NULL CHECK (pack_version ~ '^[a-z_]+@[1-9][0-9]*$'),
      -- The validator's result when the version was last saved or published (validate.ts).
      validation_report jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(validation_report) = 'object'),
      -- A rollback publishes a copy of this older version.
      restored_from_version_no integer CHECK (restored_from_version_no IS NULL OR restored_from_version_no > 0),
      created_by text REFERENCES "user"(id) ON DELETE SET NULL,
      created_by_name text CHECK (created_by_name IS NULL OR char_length(created_by_name) <= 200),
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      published_by text REFERENCES "user"(id) ON DELETE SET NULL,
      published_by_name text CHECK (published_by_name IS NULL OR char_length(published_by_name) <= 200),
      published_at timestamptz,
      superseded_at timestamptz,
      CONSTRAINT agent_profile_versions_no_key UNIQUE (client_id, version_no),
      -- A draft was never published; a published or superseded version was.
      CONSTRAINT agent_profile_versions_published_stamp CHECK ((status = 'draft') = (published_at IS NULL)),
      CONSTRAINT agent_profile_versions_superseded_stamp CHECK ((status = 'superseded') = (superseded_at IS NOT NULL)),
      CONSTRAINT agent_profile_versions_client_fk FOREIGN KEY (client_id, tenant_id)
        REFERENCES clients(id, tenant_id) ON DELETE CASCADE
    );
    CREATE UNIQUE INDEX agent_profile_versions_one_draft ON agent_profile_versions (client_id) WHERE status = 'draft';
    CREATE UNIQUE INDEX agent_profile_versions_one_published ON agent_profile_versions (client_id) WHERE status = 'published';
    CREATE INDEX agent_profile_versions_client_idx ON agent_profile_versions (tenant_id, client_id, version_no DESC);

    -- Frozen once published; only draft → published → superseded; only a draft may be deleted.
    -- pg_trigger_depth() > 1 is a foreign-key action (client/tenant deleted, user deleted).
    CREATE FUNCTION agent_profile_versions_guard() RETURNS trigger
      LANGUAGE plpgsql AS $$
      BEGIN
        IF pg_trigger_depth() > 1 THEN
          RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
        END IF;
        IF TG_OP = 'DELETE' THEN
          IF OLD.status <> 'draft' THEN
            RAISE EXCEPTION 'agent_profile_versions: a % version cannot be deleted', OLD.status
              USING ERRCODE = 'insufficient_privilege';
          END IF;
          RETURN OLD;
        END IF;
        IF NEW.id <> OLD.id OR NEW.tenant_id <> OLD.tenant_id OR NEW.client_id <> OLD.client_id
           OR NEW.version_no <> OLD.version_no OR NEW.created_at <> OLD.created_at THEN
          RAISE EXCEPTION 'agent_profile_versions: identity columns are immutable'
            USING ERRCODE = 'insufficient_privilege';
        END IF;
        IF OLD.status <> 'draft' AND (NEW.payload IS DISTINCT FROM OLD.payload
           OR NEW.core_version IS DISTINCT FROM OLD.core_version OR NEW.pack_version IS DISTINCT FROM OLD.pack_version
           OR NEW.restored_from_version_no IS DISTINCT FROM OLD.restored_from_version_no
           OR NEW.published_at IS DISTINCT FROM OLD.published_at) THEN
          RAISE EXCEPTION 'agent_profile_versions: a % version is frozen', OLD.status
            USING ERRCODE = 'insufficient_privilege';
        END IF;
        IF NOT (NEW.status = OLD.status
                OR (OLD.status = 'draft' AND NEW.status = 'published')
                OR (OLD.status = 'published' AND NEW.status = 'superseded')) THEN
          RAISE EXCEPTION 'agent_profile_versions: % → % is not allowed', OLD.status, NEW.status
            USING ERRCODE = 'insufficient_privilege';
        END IF;
        RETURN NEW;
      END $$;
    CREATE TRIGGER agent_profile_versions_guard
      BEFORE UPDATE OR DELETE ON agent_profile_versions
      FOR EACH ROW EXECUTE FUNCTION agent_profile_versions_guard();

    CREATE TABLE agent_profile_audit (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id uuid NOT NULL,
      client_id uuid NOT NULL,
      action text NOT NULL CHECK (action IN ('draft_saved','draft_discarded','published','publish_refused','rolled_back')),
      -- The version the action produced or touched (no FK: a discarded draft is gone, its trace stays).
      version_no integer CHECK (version_no IS NULL OR version_no > 0),
      -- The version that was published before the action (publication and rollback).
      previous_published_version_no integer CHECK (previous_published_version_no IS NULL OR previous_published_version_no > 0),
      core_version text,
      pack_version text,
      actor_user_id text REFERENCES "user"(id) ON DELETE SET NULL,
      actor_name text CHECK (actor_name IS NULL OR char_length(actor_name) <= 200),
      environment text NOT NULL CHECK (environment IN ('production','staging')),
      -- The validator's issues for a refused publication; never a secret.
      detail jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(detail) = 'object'),
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT agent_profile_audit_client_fk FOREIGN KEY (client_id, tenant_id)
        REFERENCES clients(id, tenant_id) ON DELETE CASCADE
    );
    CREATE INDEX agent_profile_audit_client_idx ON agent_profile_audit (tenant_id, client_id, created_at DESC);

    CREATE FUNCTION agent_profile_audit_insert_only() RETURNS trigger
      LANGUAGE plpgsql AS $$
      BEGIN
        IF pg_trigger_depth() <= 1 THEN
          RAISE EXCEPTION 'agent_profile_audit is insert-only (% refused)', TG_OP
            USING ERRCODE = 'insufficient_privilege';
        END IF;
        RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
      END $$;
    CREATE TRIGGER agent_profile_audit_insert_only
      BEFORE UPDATE OR DELETE ON agent_profile_audit
      FOR EACH ROW EXECUTE FUNCTION agent_profile_audit_insert_only();
  `);
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    DROP TABLE IF EXISTS agent_profile_audit;
    DROP FUNCTION IF EXISTS agent_profile_audit_insert_only();
    DROP TABLE IF EXISTS agent_profile_versions;
    DROP FUNCTION IF EXISTS agent_profile_versions_guard();
  `);
}
