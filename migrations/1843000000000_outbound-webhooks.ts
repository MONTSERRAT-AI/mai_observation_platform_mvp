import type { MigrationBuilder } from 'node-pg-migrate';

/**
 * HOOKS-1 — OUTBOUND WEBHOOKS (engine). A business configures "when X happens in MAI, send the data
 * to this URL" (n8n, Make, Zapier, anything). PUSH ONLY: MAI calls out; nothing here is polled.
 * Named `outbound_*` throughout so it never collides with the INBOUND n8n surfaces nor with the
 * handoff reply webhook (`handoff_webhooks`, MAI → n8n for agent replies — a different contract).
 *
 *  outbound_destinations      — an https URL owned by the client + its signing secret (AES-256-GCM
 *                               at rest via src/crypto.ts / ENCRYPTION_KEY — the same helper as the n8n
 *                               API keys; decryptable because the worker signs with it). Rotation
 *                               keeps the previous secret valid for a grace window. Reusable by many
 *                               triggers. Soft-deleted.
 *  outbound_triggers          — the "when": kind 'event' (this phase) or 'scheduled' (hooks-3; the
 *                               `schedule` jsonb is reserved and must be NULL for event triggers),
 *                               the filters, the selected payload fields, the destination.
 *  outbound_events            — THE OUTBOX. Inserted in the SAME transaction as the domain write
 *                               (src/outbound/emit.ts), so a committed change always has its event
 *                               and a rolled-back one never does. `snapshot` = the full field catalog
 *                               at the moment it happened. fanned_out_at marks the worker's pass.
 *  outbound_deliveries        — one send of one trigger for one event, attempt-tracked. The partial
 *                               UNIQUE (trigger_id, event_id) on automatic deliveries is the "never
 *                               create the same delivery twice" guarantee. `occurrence_key` is reserved
 *                               for hooks-3 (scheduled occurrences get their own unique index then).
 *  outbound_delivery_attempts — every HTTP attempt of a delivery.
 *  outbound_config_audit      — every config change (create/update/delete/enable/disable/pause/resume/
 *                               rotate/resend/test) with actor + before/after. SECRETS NEVER STORED HERE.
 *                               A dedicated table (not access_audit_events, whose action/target CHECKs
 *                               are the access domain's vocabulary).
 *
 * Every table is tenant_id + client_id scoped with the composite FK (client_id, tenant_id) → clients
 * (CASCADE with the client), and the trigger→destination / delivery→trigger/destination FKs are
 * composite on (id, tenant_id, client_id) so a row can NEVER point at another client's row.
 * Reversible: DOWN drops all six tables.
 */
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    CREATE TABLE outbound_destinations (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
      client_id uuid NOT NULL,
      name text NOT NULL CHECK (btrim(name) <> '' AND char_length(name) <= 120),
      url text NOT NULL CHECK (char_length(url) <= 2048 AND url LIKE 'https://%'),
      secret_encrypted text NOT NULL,
      previous_secret_encrypted text,
      previous_secret_expires_at timestamptz,
      status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'auto_paused')),
      consecutive_failures integer NOT NULL DEFAULT 0 CHECK (consecutive_failures >= 0),
      -- First failed attempt since the last success (NULL = healthy) — drives the "failing for 24 h" rule.
      failing_since timestamptz,
      auto_paused_at timestamptz,
      auto_paused_reason text,
      created_by text REFERENCES "user" (id) ON DELETE SET NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      deleted_at timestamptz,
      CONSTRAINT outbound_destinations_client_fkey FOREIGN KEY (client_id, tenant_id)
        REFERENCES clients (id, tenant_id) ON DELETE CASCADE,
      CONSTRAINT outbound_destinations_scope_key UNIQUE (id, tenant_id, client_id),
      CONSTRAINT outbound_destinations_previous_secret_pair
        CHECK ((previous_secret_encrypted IS NULL) = (previous_secret_expires_at IS NULL))
    );
    CREATE INDEX outbound_destinations_client_idx
      ON outbound_destinations (tenant_id, client_id) WHERE deleted_at IS NULL;

    CREATE TABLE outbound_triggers (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
      client_id uuid NOT NULL,
      name text NOT NULL CHECK (btrim(name) <> '' AND char_length(name) <= 120),
      enabled boolean NOT NULL DEFAULT true,
      kind text NOT NULL CHECK (kind IN ('event', 'scheduled')),
      event_type text CHECK (event_type IS NULL OR char_length(event_type) <= 80),
      -- hooks-3: anchor field, offset, direction, quiet hours. NULL for every event trigger.
      schedule jsonb,
      filters jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(filters) = 'object'),
      fields text[] NOT NULL DEFAULT '{}',
      destination_id uuid NOT NULL,
      -- hooks-3: the ready-made template this trigger was created from.
      template_key text CHECK (template_key IS NULL OR char_length(template_key) <= 80),
      created_by text REFERENCES "user" (id) ON DELETE SET NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      deleted_at timestamptz,
      CONSTRAINT outbound_triggers_client_fkey FOREIGN KEY (client_id, tenant_id)
        REFERENCES clients (id, tenant_id) ON DELETE CASCADE,
      CONSTRAINT outbound_triggers_destination_fkey FOREIGN KEY (destination_id, tenant_id, client_id)
        REFERENCES outbound_destinations (id, tenant_id, client_id) ON DELETE CASCADE,
      CONSTRAINT outbound_triggers_scope_key UNIQUE (id, tenant_id, client_id),
      CONSTRAINT outbound_triggers_kind_shape CHECK (
        (kind = 'event' AND event_type IS NOT NULL AND schedule IS NULL)
        OR (kind = 'scheduled' AND schedule IS NOT NULL AND jsonb_typeof(schedule) = 'object')
      )
    );
    CREATE INDEX outbound_triggers_client_idx
      ON outbound_triggers (tenant_id, client_id) WHERE deleted_at IS NULL;
    -- The fan-out lookup: this client's live event triggers of one type.
    CREATE INDEX outbound_triggers_fanout_idx
      ON outbound_triggers (tenant_id, client_id, event_type)
      WHERE kind = 'event' AND enabled AND deleted_at IS NULL;
    CREATE INDEX outbound_triggers_destination_idx ON outbound_triggers (destination_id);

    CREATE TABLE outbound_events (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
      client_id uuid NOT NULL,
      type text NOT NULL CHECK (char_length(type) <= 80),
      occurred_at timestamptz NOT NULL DEFAULT now(),
      entity_type text NOT NULL CHECK (char_length(entity_type) <= 40),
      entity_id text NOT NULL CHECK (char_length(entity_id) <= 80),
      snapshot jsonb NOT NULL CHECK (jsonb_typeof(snapshot) = 'object'),
      source text NOT NULL CHECK (source IN ('bot', 'agenda', 'booking_page', 'import', 'system')),
      is_test_data boolean NOT NULL DEFAULT false,
      fanned_out_at timestamptz,
      -- Retention (src/outbound/retention.ts): the snapshot holds personal data; it is emptied after
      -- 30 days and the row removed after 90.
      snapshot_purged_at timestamptz,
      CONSTRAINT outbound_events_client_fkey FOREIGN KEY (client_id, tenant_id)
        REFERENCES clients (id, tenant_id) ON DELETE CASCADE,
      CONSTRAINT outbound_events_scope_key UNIQUE (id, tenant_id, client_id)
    );
    -- The fan-out queue: oldest un-fanned events first.
    CREATE INDEX outbound_events_pending_idx ON outbound_events (occurred_at) WHERE fanned_out_at IS NULL;
    CREATE INDEX outbound_events_client_idx ON outbound_events (tenant_id, client_id, occurred_at DESC);

    CREATE TABLE outbound_deliveries (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
      client_id uuid NOT NULL,
      -- NULL only for a test send made straight from a destination (no trigger, no real event).
      trigger_id uuid,
      destination_id uuid NOT NULL,
      event_id uuid,
      -- hooks-3: identifies one occurrence of a scheduled trigger (its own unique index lands then).
      occurrence_key text CHECK (occurrence_key IS NULL OR char_length(occurrence_key) <= 200),
      status text NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'sending', 'succeeded', 'failed', 'expired', 'cancelled')),
      attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
      next_attempt_at timestamptz NOT NULL DEFAULT now(),
      -- NULL = the default window (created_at + 24 h); hooks-3 reminders set "appointment start".
      deadline_at timestamptz,
      sending_started_at timestamptz,
      last_status_code integer,
      last_latency_ms integer,
      last_error text CHECK (last_error IS NULL OR char_length(last_error) <= 500),
      last_response_excerpt text CHECK (last_response_excerpt IS NULL OR char_length(last_response_excerpt) <= 2048),
      external_id text CHECK (external_id IS NULL OR char_length(external_id) <= 255),
      is_test boolean NOT NULL DEFAULT false,
      resent_from_delivery_id uuid REFERENCES outbound_deliveries (id) ON DELETE SET NULL,
      created_by text REFERENCES "user" (id) ON DELETE SET NULL,
      -- The exact JSON body sent (the envelope). Emptied by retention after 30 days.
      payload jsonb,
      payload_purged_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT outbound_deliveries_client_fkey FOREIGN KEY (client_id, tenant_id)
        REFERENCES clients (id, tenant_id) ON DELETE CASCADE,
      CONSTRAINT outbound_deliveries_trigger_fkey FOREIGN KEY (trigger_id, tenant_id, client_id)
        REFERENCES outbound_triggers (id, tenant_id, client_id) ON DELETE CASCADE,
      CONSTRAINT outbound_deliveries_destination_fkey FOREIGN KEY (destination_id, tenant_id, client_id)
        REFERENCES outbound_destinations (id, tenant_id, client_id) ON DELETE CASCADE,
      CONSTRAINT outbound_deliveries_event_fkey FOREIGN KEY (event_id, tenant_id, client_id)
        REFERENCES outbound_events (id, tenant_id, client_id) ON DELETE CASCADE,
      -- A real (automatic or resent) delivery always names its trigger and event.
      CONSTRAINT outbound_deliveries_real_shape CHECK (is_test OR (trigger_id IS NOT NULL AND event_id IS NOT NULL))
    );
    -- THE guarantee: one automatic delivery per (trigger, event). Tests and manual resends are not
    -- automatic (a resend is a NEW delivery on purpose), so they are outside the index.
    CREATE UNIQUE INDEX outbound_deliveries_trigger_event_key
      ON outbound_deliveries (trigger_id, event_id)
      WHERE is_test = false AND resent_from_delivery_id IS NULL AND occurrence_key IS NULL;
    -- The dispatch queue.
    CREATE INDEX outbound_deliveries_due_idx ON outbound_deliveries (next_attempt_at) WHERE status = 'pending';
    CREATE INDEX outbound_deliveries_due_destination_idx
      ON outbound_deliveries (destination_id, next_attempt_at) WHERE status = 'pending';
    CREATE INDEX outbound_deliveries_sending_idx ON outbound_deliveries (destination_id) WHERE status = 'sending';
    CREATE INDEX outbound_deliveries_client_idx ON outbound_deliveries (tenant_id, client_id, created_at DESC);
    CREATE INDEX outbound_deliveries_trigger_idx ON outbound_deliveries (trigger_id, created_at DESC);
    CREATE INDEX outbound_deliveries_resent_idx ON outbound_deliveries (resent_from_delivery_id) WHERE resent_from_delivery_id IS NOT NULL;

    CREATE TABLE outbound_delivery_attempts (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
      client_id uuid NOT NULL,
      delivery_id uuid NOT NULL REFERENCES outbound_deliveries (id) ON DELETE CASCADE,
      attempt_number integer NOT NULL CHECK (attempt_number >= 1),
      started_at timestamptz NOT NULL,
      status_code integer,
      latency_ms integer,
      error text CHECK (error IS NULL OR char_length(error) <= 500),
      response_excerpt text CHECK (response_excerpt IS NULL OR char_length(response_excerpt) <= 2048),
      CONSTRAINT outbound_delivery_attempts_client_fkey FOREIGN KEY (client_id, tenant_id)
        REFERENCES clients (id, tenant_id) ON DELETE CASCADE,
      CONSTRAINT outbound_delivery_attempts_number_key UNIQUE (delivery_id, attempt_number)
    );

    CREATE TABLE outbound_config_audit (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
      client_id uuid NOT NULL,
      actor_user_id text REFERENCES "user" (id) ON DELETE SET NULL,
      action text NOT NULL CHECK (action IN (
        'destination.created', 'destination.updated', 'destination.deleted', 'destination.paused',
        'destination.resumed', 'destination.secret_rotated', 'destination.auto_paused', 'destination.tested',
        'trigger.created', 'trigger.updated', 'trigger.deleted', 'trigger.enabled', 'trigger.disabled',
        'delivery.resent'
      )),
      target_type text NOT NULL CHECK (target_type IN ('destination', 'trigger', 'delivery')),
      target_id uuid NOT NULL,
      before jsonb,
      after jsonb,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT outbound_config_audit_client_fkey FOREIGN KEY (client_id, tenant_id)
        REFERENCES clients (id, tenant_id) ON DELETE CASCADE
    );
    CREATE INDEX outbound_config_audit_client_idx ON outbound_config_audit (tenant_id, client_id, created_at DESC);
  `);
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    DROP TABLE IF EXISTS outbound_config_audit;
    DROP TABLE IF EXISTS outbound_delivery_attempts;
    DROP TABLE IF EXISTS outbound_deliveries;
    DROP TABLE IF EXISTS outbound_events;
    DROP TABLE IF EXISTS outbound_triggers;
    DROP TABLE IF EXISTS outbound_destinations;
  `);
}
