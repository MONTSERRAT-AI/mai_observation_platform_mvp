import type { MigrationBuilder } from 'node-pg-migrate';

/**
 * saas-2.7 — turn log, business alerts and the entry watcher's state (design saas-1 §11.1, §12,
 * §5.4, appendix A-4 and A-7).
 *
 * ADDITIVE ONLY: eight new tables and one view. Nothing existing is altered, and the migration writes
 * no rows. Nothing writes to the turn tables yet (the engine, piece 3.4, will); alerts and the
 * watcher's state are written by this piece's worker loops.
 *
 * TURN LOG (A-4)
 *  - agent_turns: one row per turn (a burst of customer messages and what the engine did with it).
 *    Tenant + client on every row with the composite FK to clients; conversation, connection and site
 *    are each pinned to the same tenant (and client, where the target has it). Two columns beyond the
 *    appendix, because §11.1 asks to show «what the customer wrote» and «the history the engine saw»
 *    after the 90-day text purge: inbound_message_ids and context_message_ids — REFERENCES to Inbox
 *    messages (ids, never text). The reply's text, Meta id and delivery state live on the reply
 *    message itself (handoff_messages + its receipts), so they are not copied here.
 *  - agent_turn_steps: each model call, tool call, send or error of a turn, in order. Texts go in
 *    `payload` (capped at 64 KB) and are purged after 90 days (payload_purged_at). During the
 *    equivalence phase the design keeps them until phase 7, so no purge job runs yet.
 *  - agent_usage_monthly: a VIEW over live turns (shadow and replay excluded) per client and UTC
 *    month: turns, tokens, AI cost, Meta cost and replies — the input of the usage cap and billing.
 *
 * ALERTS (A-7)
 *  - ops_alerts: one row per open incident (dedupe_key), counting repeats instead of duplicating.
 *    tenant_id / client_id are NULL for installation-wide alerts (the Meta app's subscription,
 *    payloads for unknown numbers, health). `kind` is validated by format here and by the catalog in
 *    code (src/alerts/catalog.ts), so later pieces add kinds without a migration.
 *  - ops_alert_notifications: every email attempt for an alert and audience (sent / failed /
 *    skipped), so «one email, no repeat within the cooldown» is provable. Recipients are a COUNT here,
 *    never addresses.
 *  - ops_alert_recipients: who receives the emails, edited in MAI («Alertas») by MAI's platform
 *    administrators. Scope 'mai_team' receives every alert; scope 'client' receives only that client's
 *    alerts (ready, no owner screen yet). One address per scope target, stored lower-case.
 *  - ops_alert_recipients_audit: every addition and removal, who did it and when. Insert-only.
 *
 * WATCHER (§5.4)
 *  - entry_watch_state: the last observation per watched subject (a number's override, a WABA's
 *    subscription to the MAI app, the app's general subscription). URLs are stored as a KIND plus a
 *    SHA-256 fingerprint, never in clear.
 *  - ops_heartbeats: last run / last success of each background loop (watcher, alert notifier,
 *    health monitor, OpenAI billing), read by /api/health.
 *
 * No column name matches the staging drift guard's secret pattern; src/staging/sanitize.ts clears the
 * ops tables on refresh (production alerts must not be re-sent from staging).
 */
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    CREATE TABLE agent_turns (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id uuid NOT NULL,
      client_id uuid NOT NULL,
      conversation_id uuid NOT NULL,
      channel_account_id uuid,
      site_id uuid,
      kind text NOT NULL DEFAULT 'live' CHECK (kind IN ('live','shadow','replay')),
      status text NOT NULL DEFAULT 'waiting' CHECK (status IN
        ('waiting','running','sending','sent','superseded','skipped_mode','escalated','failed','unknown','stale','capped')),
      -- The turn's window: when it may run (the 7 s wait), its first and last customer message, and
      -- the last message the engine consumed.
      due_at timestamptz NOT NULL,
      first_inbound_at timestamptz NOT NULL,
      last_inbound_at timestamptz NOT NULL,
      inbound_cursor_message_id uuid REFERENCES handoff_messages(id) ON DELETE SET NULL,
      inbound_message_ids uuid[] NOT NULL DEFAULT '{}',
      context_message_ids uuid[] NOT NULL DEFAULT '{}',
      -- Lease and attempts (one engine instance runs a turn at a time).
      lease_token uuid,
      lease_until timestamptz,
      attempt_no integer NOT NULL DEFAULT 0 CHECK (attempt_no >= 0),
      -- What configuration the engine ran with.
      core_version text CHECK (core_version IS NULL OR char_length(core_version) <= 40),
      pack_version text CHECK (pack_version IS NULL OR char_length(pack_version) <= 40),
      config_version_id uuid,
      prompt_hash text CHECK (prompt_hash IS NULL OR prompt_hash ~ '^[0-9a-f]{64}$'),
      reply_message_id uuid REFERENCES handoff_messages(id) ON DELETE SET NULL,
      -- {from_first_inbound_ms, from_last_inbound_ms, wait_ms, model_ms, tools_ms, send_ms}
      timings jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(timings) = 'object'),
      tokens_in integer NOT NULL DEFAULT 0 CHECK (tokens_in >= 0),
      tokens_cached integer NOT NULL DEFAULT 0 CHECK (tokens_cached >= 0),
      tokens_out integer NOT NULL DEFAULT 0 CHECK (tokens_out >= 0),
      tokens_reasoning integer NOT NULL DEFAULT 0 CHECK (tokens_reasoning >= 0),
      cost_usd numeric(14,6) NOT NULL DEFAULT 0 CHECK (cost_usd >= 0),
      meta_cost_usd numeric(14,6) CHECK (meta_cost_usd IS NULL OR meta_cost_usd >= 0),
      -- A fixed code plus a short explanation. Never a token, a secret or a raw provider body.
      error_code text CHECK (error_code IS NULL OR error_code ~ '^[a-z0-9_]{1,60}$'),
      error_detail text CHECK (error_detail IS NULL OR char_length(error_detail) <= 500),
      created_at timestamptz NOT NULL DEFAULT now(),
      finished_at timestamptz,
      CONSTRAINT agent_turns_scope_key UNIQUE (id, tenant_id, client_id),
      CONSTRAINT agent_turns_window CHECK (last_inbound_at >= first_inbound_at),
      CONSTRAINT agent_turns_client_fk FOREIGN KEY (client_id, tenant_id)
        REFERENCES clients(id, tenant_id) ON DELETE CASCADE,
      CONSTRAINT agent_turns_conversation_fk FOREIGN KEY (conversation_id, tenant_id)
        REFERENCES conversations(id, tenant_id) ON DELETE CASCADE,
      CONSTRAINT agent_turns_channel_account_fk FOREIGN KEY (channel_account_id, tenant_id, client_id)
        REFERENCES inbox_channel_accounts(id, tenant_id, client_id) ON DELETE SET NULL (channel_account_id),
      CONSTRAINT agent_turns_site_fk FOREIGN KEY (site_id, tenant_id, client_id)
        REFERENCES sites(id, tenant_id, client_id) ON DELETE SET NULL (site_id)
    );
    -- One turn running and one waiting per conversation, at most.
    CREATE UNIQUE INDEX agent_turns_one_running ON agent_turns (conversation_id) WHERE status = 'running';
    CREATE UNIQUE INDEX agent_turns_one_waiting ON agent_turns (conversation_id) WHERE status = 'waiting';
    CREATE INDEX agent_turns_due_idx ON agent_turns (status, due_at);
    CREATE INDEX agent_turns_client_idx ON agent_turns (tenant_id, client_id, created_at DESC);
    CREATE INDEX agent_turns_conversation_idx ON agent_turns (tenant_id, conversation_id, created_at DESC);
    CREATE INDEX agent_turns_channel_account_idx ON agent_turns (channel_account_id) WHERE channel_account_id IS NOT NULL;
    CREATE INDEX agent_turns_site_idx ON agent_turns (site_id) WHERE site_id IS NOT NULL;

    CREATE TABLE agent_turn_steps (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id uuid NOT NULL,
      client_id uuid NOT NULL,
      turn_id uuid NOT NULL,
      seq integer NOT NULL CHECK (seq >= 0),
      kind text NOT NULL CHECK (kind IN ('model_call','tool_call','send','error')),
      name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
      started_at timestamptz NOT NULL,
      duration_ms integer CHECK (duration_ms IS NULL OR duration_ms >= 0),
      ok boolean NOT NULL,
      error_code text CHECK (error_code IS NULL OR error_code ~ '^[a-z0-9_]{1,60}$'),
      -- {input, output}: the texts (prompt, tool arguments and results), cut to 64 KB. Same care as
      -- Inbox messages. Emptied (NULL) by the 90-day purge, which stamps payload_purged_at.
      payload jsonb CHECK (payload IS NULL OR octet_length(payload::text) <= 65536),
      payload_purged_at timestamptz,
      -- model_call only.
      provider text CHECK (provider IS NULL OR char_length(provider) <= 40),
      model text CHECK (model IS NULL OR char_length(model) <= 80),
      request_id text CHECK (request_id IS NULL OR char_length(request_id) <= 200),
      tokens_in integer CHECK (tokens_in IS NULL OR tokens_in >= 0),
      tokens_cached integer CHECK (tokens_cached IS NULL OR tokens_cached >= 0),
      tokens_out integer CHECK (tokens_out IS NULL OR tokens_out >= 0),
      tokens_reasoning integer CHECK (tokens_reasoning IS NULL OR tokens_reasoning >= 0),
      -- The model's price per token AT THE TIME of the call, so later price changes never rewrite cost.
      tariff_snapshot jsonb CHECK (tariff_snapshot IS NULL OR jsonb_typeof(tariff_snapshot) = 'object'),
      cost_usd numeric(14,6) CHECK (cost_usd IS NULL OR cost_usd >= 0),
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT agent_turn_steps_seq_key UNIQUE (turn_id, seq),
      CONSTRAINT agent_turn_steps_purged CHECK (payload_purged_at IS NULL OR payload IS NULL),
      CONSTRAINT agent_turn_steps_turn_fk FOREIGN KEY (turn_id, tenant_id, client_id)
        REFERENCES agent_turns(id, tenant_id, client_id) ON DELETE CASCADE
    );
    CREATE INDEX agent_turn_steps_purge_idx ON agent_turn_steps (created_at) WHERE payload IS NOT NULL;
    CREATE INDEX agent_turn_steps_client_idx ON agent_turn_steps (tenant_id, client_id, created_at DESC);

    CREATE VIEW agent_usage_monthly AS
      SELECT tenant_id, client_id,
             date_trunc('month', created_at AT TIME ZONE 'UTC')::date AS month,
             count(*)::int AS turns,
             count(*) FILTER (WHERE reply_message_id IS NOT NULL)::int AS replies,
             COALESCE(sum(tokens_in), 0)::bigint AS tokens_in,
             COALESCE(sum(tokens_cached), 0)::bigint AS tokens_cached,
             COALESCE(sum(tokens_out), 0)::bigint AS tokens_out,
             COALESCE(sum(tokens_reasoning), 0)::bigint AS tokens_reasoning,
             COALESCE(sum(cost_usd), 0)::numeric(16,6) AS cost_usd,
             COALESCE(sum(meta_cost_usd), 0)::numeric(16,6) AS meta_cost_usd
        FROM agent_turns
       WHERE kind = 'live'
       GROUP BY tenant_id, client_id, date_trunc('month', created_at AT TIME ZONE 'UTC');

    CREATE TABLE ops_alerts (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id uuid REFERENCES tenants(id) ON DELETE CASCADE,
      client_id uuid,
      kind text NOT NULL CHECK (kind ~ '^[a-z_]{1,60}$'),
      severity text NOT NULL CHECK (severity IN ('info','warning','critical')),
      -- What the alert is about: our account id, a Meta business-asset id, 'app', 'health'. Never a
      -- customer's phone, name or message.
      subject_ref text NOT NULL CHECK (char_length(subject_ref) BETWEEN 1 AND 200),
      dedupe_key text NOT NULL CHECK (char_length(dedupe_key) BETWEEN 1 AND 400),
      -- Safe facts only (codes, counts, URL kinds). Never a token, a URL in clear or customer data.
      detail jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(detail) = 'object'),
      first_at timestamptz NOT NULL DEFAULT now(),
      last_at timestamptz NOT NULL DEFAULT now(),
      count integer NOT NULL DEFAULT 1 CHECK (count >= 1),
      -- Email only once count reaches this (e.g. «more than N payloads for unknown numbers»).
      notify_threshold integer NOT NULL DEFAULT 1 CHECK (notify_threshold >= 1),
      last_notified_at timestamptz,
      acknowledged_by text REFERENCES "user"(id) ON DELETE SET NULL,
      acknowledged_at timestamptz,
      resolved_at timestamptz,
      resolved_reason text CHECK (resolved_reason IS NULL OR resolved_reason IN ('cleared','manual','quiet')),
      environment text NOT NULL CHECK (environment IN ('production','staging')),
      CONSTRAINT ops_alerts_client_needs_tenant CHECK (client_id IS NULL OR tenant_id IS NOT NULL),
      CONSTRAINT ops_alerts_client_fk FOREIGN KEY (client_id, tenant_id)
        REFERENCES clients(id, tenant_id) ON DELETE CASCADE
    );
    -- One OPEN alert per incident; repeats increment it.
    CREATE UNIQUE INDEX ops_alerts_open_key ON ops_alerts (dedupe_key) WHERE resolved_at IS NULL;
    CREATE INDEX ops_alerts_tenant_idx ON ops_alerts (tenant_id, last_at DESC);
    CREATE INDEX ops_alerts_recent_idx ON ops_alerts (last_at DESC);
    CREATE INDEX ops_alerts_key_notified_idx ON ops_alerts (dedupe_key, last_notified_at DESC);

    CREATE TABLE ops_alert_notifications (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      alert_id uuid NOT NULL REFERENCES ops_alerts(id) ON DELETE CASCADE,
      channel text NOT NULL DEFAULT 'email' CHECK (channel IN ('email')),
      status text NOT NULL CHECK (status IN ('sent','failed','skipped')),
      -- sent: the provider's id; failed/skipped: why (not_configured, staging_blocked, http_4xx …).
      reason text CHECK (reason IS NULL OR char_length(reason) <= 120),
      provider_message_id text CHECK (provider_message_id IS NULL OR char_length(provider_message_id) <= 200),
      recipients integer NOT NULL DEFAULT 0 CHECK (recipients >= 0),
      -- Which list the attempt went to: the MAI team, or the alert's client's own recipients.
      audience text NOT NULL DEFAULT 'mai_team' CHECK (audience IN ('mai_team','client')),
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX ops_alert_notifications_alert_idx ON ops_alert_notifications (alert_id, created_at DESC);

    CREATE TABLE ops_alert_recipients (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      scope text NOT NULL CHECK (scope IN ('mai_team','client')),
      tenant_id uuid,
      client_id uuid,
      email text NOT NULL CHECK (char_length(email) <= 254 AND email = lower(email) AND email ~ '^[^\\s@<>"]{1,64}@[a-z0-9.-]{1,190}\\.[a-z]{2,24}$'),
      created_by text REFERENCES "user"(id) ON DELETE SET NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      -- 'mai_team' has no tenant or client; 'client' has both.
      CONSTRAINT ops_alert_recipients_scope_target CHECK (
        (scope = 'mai_team' AND tenant_id IS NULL AND client_id IS NULL)
        OR (scope = 'client' AND tenant_id IS NOT NULL AND client_id IS NOT NULL)),
      CONSTRAINT ops_alert_recipients_client_fk FOREIGN KEY (client_id, tenant_id)
        REFERENCES clients(id, tenant_id) ON DELETE CASCADE
    );
    CREATE UNIQUE INDEX ops_alert_recipients_team_email ON ops_alert_recipients (email) WHERE scope = 'mai_team';
    CREATE UNIQUE INDEX ops_alert_recipients_client_email ON ops_alert_recipients (client_id, email) WHERE scope = 'client';

    CREATE TABLE ops_alert_recipients_audit (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      created_at timestamptz NOT NULL DEFAULT now(),
      environment text NOT NULL CHECK (environment IN ('production','staging')),
      actor_user_id text REFERENCES "user"(id) ON DELETE SET NULL,
      actor_name text CHECK (actor_name IS NULL OR char_length(actor_name) <= 200),
      action text NOT NULL CHECK (action IN ('added','removed')),
      -- The recipient row as it was (the row itself is deleted on removal, so no foreign key).
      recipient_id uuid NOT NULL,
      scope text NOT NULL CHECK (scope IN ('mai_team','client')),
      tenant_id uuid,
      client_id uuid,
      email text NOT NULL CHECK (char_length(email) <= 254),
      CONSTRAINT ops_alert_recipients_audit_client_fk FOREIGN KEY (client_id, tenant_id)
        REFERENCES clients(id, tenant_id) ON DELETE CASCADE
    );
    CREATE INDEX ops_alert_recipients_audit_recent_idx ON ops_alert_recipients_audit (created_at DESC);

    -- Insert-only (same rule as client_assistant_settings_audit): a person or the app can only add
    -- rows; a foreign-key action (client deleted → CASCADE, user deleted → SET NULL) runs deeper.
    CREATE FUNCTION ops_alert_recipients_audit_insert_only() RETURNS trigger
      LANGUAGE plpgsql AS $$
      BEGIN
        IF pg_trigger_depth() <= 1 THEN
          RAISE EXCEPTION 'ops_alert_recipients_audit is insert-only (% refused)', TG_OP
            USING ERRCODE = 'insufficient_privilege';
        END IF;
        RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
      END $$;
    CREATE TRIGGER ops_alert_recipients_audit_insert_only
      BEFORE UPDATE OR DELETE ON ops_alert_recipients_audit
      FOR EACH ROW EXECUTE FUNCTION ops_alert_recipients_audit_insert_only();

    CREATE TABLE entry_watch_state (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      scope text NOT NULL CHECK (scope IN ('phone_override','waba_subscription','app_subscription')),
      -- phone-number id, WABA id, or the app id. Business assets, not customer data.
      subject_ref text NOT NULL CHECK (subject_ref ~ '^[0-9]{1,80}$'),
      tenant_id uuid REFERENCES tenants(id) ON DELETE CASCADE,
      client_id uuid,
      account_id uuid REFERENCES inbox_channel_accounts(id) ON DELETE CASCADE,
      status text NOT NULL CHECK (status IN ('ok','changed','unreadable')),
      -- {kind, fingerprint, fields, active, subscribed} — never a URL in clear.
      observed jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(observed) = 'object'),
      -- app_subscription only: the observation every later one is compared with.
      baseline jsonb CHECK (baseline IS NULL OR jsonb_typeof(baseline) = 'object'),
      reason text CHECK (reason IS NULL OR reason ~ '^[a-z_]{1,60}$'),
      unreadable_runs integer NOT NULL DEFAULT 0 CHECK (unreadable_runs >= 0),
      checked_at timestamptz NOT NULL DEFAULT now(),
      changed_at timestamptz,
      CONSTRAINT entry_watch_state_subject_key UNIQUE (scope, subject_ref),
      CONSTRAINT entry_watch_state_client_fk FOREIGN KEY (client_id, tenant_id)
        REFERENCES clients(id, tenant_id) ON DELETE CASCADE
    );

    CREATE TABLE ops_heartbeats (
      name text PRIMARY KEY CHECK (name ~ '^[a-z_]{1,60}$'),
      status text NOT NULL CHECK (status IN ('ok','inert','error')),
      last_run_at timestamptz NOT NULL DEFAULT now(),
      last_ok_at timestamptz,
      -- Counts and codes only.
      detail jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(detail) = 'object')
    );
  `);
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    DROP TABLE IF EXISTS ops_heartbeats;
    DROP TABLE IF EXISTS entry_watch_state;
    DROP TABLE IF EXISTS ops_alert_recipients_audit;
    DROP FUNCTION IF EXISTS ops_alert_recipients_audit_insert_only();
    DROP TABLE IF EXISTS ops_alert_recipients;
    DROP TABLE IF EXISTS ops_alert_notifications;
    DROP TABLE IF EXISTS ops_alerts;
    DROP VIEW IF EXISTS agent_usage_monthly;
    DROP TABLE IF EXISTS agent_turn_steps;
    DROP TABLE IF EXISTS agent_turns;
  `);
}
