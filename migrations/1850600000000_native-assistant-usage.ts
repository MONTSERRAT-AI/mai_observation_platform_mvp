import type { MigrationBuilder } from 'node-pg-migrate';

/** Append-only pilot evidence. No legacy owner inference or historical backfill. */
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    CREATE TABLE native_assistant_ai_usage (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
      client_id uuid NOT NULL,
      channel_account_id uuid NOT NULL,
      conversation_id uuid NOT NULL,
      inbound_message_id uuid NOT NULL,
      job_id uuid NOT NULL,
      assistant_version text NOT NULL,
      attempt_no integer NOT NULL CHECK(attempt_no>0),
      call_index integer NOT NULL CHECK(call_index BETWEEN 1 AND 2),
      engine_id text NOT NULL,
      n8n_connection_id uuid,
      execution_id text NOT NULL,
      parent_execution_id text,
      provider text NOT NULL,
      provider_request_id text,
      provider_response_id text,
      model text,
      occurred_at timestamptz NOT NULL,
      quantities_source text NOT NULL CHECK(quantities_source IN ('provider','estimate','unknown')),
      input_tokens bigint CHECK(input_tokens>=0),
      output_tokens bigint CHECK(output_tokens>=0),
      cached_input_tokens bigint CHECK(cached_input_tokens>=0),
      reasoning_output_tokens bigint CHECK(reasoning_output_tokens>=0),
      service_tier text NOT NULL,
      outcome text NOT NULL CHECK(outcome IN ('succeeded','failed','unknown')),
      cost_usd numeric(24,12),
      tariff_version text,
      tariff_checked_at date,
      tariff_snapshot jsonb NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      FOREIGN KEY(client_id,tenant_id) REFERENCES clients(id,tenant_id) ON DELETE CASCADE,
      CHECK(provider_request_id IS NOT NULL OR provider_response_id IS NOT NULL),
      CHECK(cached_input_tokens IS NULL OR input_tokens IS NULL OR cached_input_tokens<=input_tokens),
      CHECK(reasoning_output_tokens IS NULL OR output_tokens IS NULL OR reasoning_output_tokens<=output_tokens)
    );
    CREATE UNIQUE INDEX native_ai_request_key ON native_assistant_ai_usage(provider,provider_request_id) WHERE provider_request_id IS NOT NULL;
    CREATE UNIQUE INDEX native_ai_response_key ON native_assistant_ai_usage(provider,provider_response_id) WHERE provider_response_id IS NOT NULL;
    CREATE INDEX native_ai_scope_time ON native_assistant_ai_usage(tenant_id,client_id,occurred_at);
    CREATE INDEX native_ai_job_call ON native_assistant_ai_usage(job_id,attempt_no,call_index);

    CREATE TABLE native_assistant_ai_usage_reports (
      usage_id uuid NOT NULL REFERENCES native_assistant_ai_usage(id) ON DELETE CASCADE,
      execution_id text NOT NULL,
      parent_execution_id text,
      reported_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY(usage_id,execution_id)
    );

    CREATE TABLE native_assistant_execution_usage (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
      client_id uuid NOT NULL,
      channel_account_id uuid NOT NULL,
      job_id uuid NOT NULL,
      assistant_version text NOT NULL,
      attempt_no integer NOT NULL,
      engine_id text NOT NULL,
      n8n_connection_id uuid,
      execution_id text NOT NULL,
      parent_execution_id text,
      kind text NOT NULL CHECK(kind IN ('dispatch','generation','model_call','tool','callback')),
      status text NOT NULL CHECK(status IN ('started','succeeded','failed','unknown')),
      call_index integer,
      duration_ms integer CHECK(duration_ms>=0),
      occurred_at timestamptz NOT NULL DEFAULT now(),
      FOREIGN KEY(client_id,tenant_id) REFERENCES clients(id,tenant_id) ON DELETE CASCADE,
      UNIQUE(engine_id,job_id,attempt_no,execution_id,kind,status,call_index)
    );
    CREATE UNIQUE INDEX native_execution_event_key ON native_assistant_execution_usage(engine_id,job_id,attempt_no,execution_id,kind,status,COALESCE(call_index,0));
    CREATE INDEX native_execution_correlation ON native_assistant_execution_usage(tenant_id,n8n_connection_id,execution_id);

    CREATE TABLE native_assistant_delivery_usage (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
      client_id uuid NOT NULL,
      channel_account_id uuid NOT NULL,
      job_id uuid NOT NULL,
      assistant_version text NOT NULL,
      attempt_no integer NOT NULL,
      message_id uuid NOT NULL,
      provider_message_id text,
      status text NOT NULL CHECK(status IN ('accepted','sent','delivered','read','failed','unknown')),
      category text CHECK(category IN ('service','utility','marketing','authentication')),
      recipient_market text,
      billable boolean,
      pricing_source text NOT NULL CHECK(pricing_source IN ('provider','policy','unknown')),
      evidence_key text NOT NULL,
      estimated_amount numeric(24,12),
      currency text CHECK(currency ~ '^[A-Z]{3}$'),
      tariff_version text,
      tariff_snapshot jsonb NOT NULL DEFAULT '{}',
      occurred_at timestamptz NOT NULL DEFAULT now(),
      FOREIGN KEY(client_id,tenant_id) REFERENCES clients(id,tenant_id) ON DELETE CASCADE,
      UNIQUE(channel_account_id,message_id,evidence_key)
    );
    CREATE INDEX native_delivery_scope_time ON native_assistant_delivery_usage(tenant_id,client_id,occurred_at);

    CREATE TABLE native_assistant_meta_tariffs (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
      version text NOT NULL,
      recipient_market text NOT NULL,
      category text NOT NULL CHECK(category IN ('utility','marketing','authentication')),
      currency text NOT NULL CHECK(currency ~ '^[A-Z]{3}$'),
      amount numeric(24,12) NOT NULL CHECK(amount>=0),
      effective_from date NOT NULL,
      effective_to date NOT NULL CHECK(effective_to>=effective_from),
      source_ref text NOT NULL,
      recorded_by text NOT NULL REFERENCES "user"(id),
      created_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE(tenant_id,version,recipient_market,category)
    );

    CREATE TABLE native_assistant_charge_reconciliations (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
      client_id uuid NOT NULL,
      channel_account_id uuid NOT NULL,
      provider text NOT NULL CHECK(provider IN ('meta','openai')),
      usage_id uuid,
      message_id uuid,
      provider_line_id text NOT NULL,
      source_ref text NOT NULL,
      currency text NOT NULL CHECK(currency ~ '^[A-Z]{3}$'),
      amount numeric(24,12) NOT NULL CHECK(amount>=0),
      occurred_at timestamptz NOT NULL,
      recorded_by text NOT NULL REFERENCES "user"(id),
      created_at timestamptz NOT NULL DEFAULT now(),
      FOREIGN KEY(client_id,tenant_id) REFERENCES clients(id,tenant_id) ON DELETE CASCADE,
      UNIQUE(tenant_id,provider,provider_line_id),
      CHECK((provider='openai' AND usage_id IS NOT NULL AND message_id IS NULL) OR (provider='meta' AND message_id IS NOT NULL AND usage_id IS NULL))
    );

    CREATE TABLE native_assistant_shared_allocations (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
      client_id uuid NOT NULL,
      pool_key text NOT NULL,
      rule_version text NOT NULL,
      rule_description text NOT NULL,
      resource text NOT NULL CHECK(resource IN ('n8n','infrastructure')),
      from_day date NOT NULL,
      to_day date NOT NULL CHECK(to_day>=from_day),
      currency text NOT NULL CHECK(currency ~ '^[A-Z]{3}$'),
      pool_amount numeric(24,12) NOT NULL CHECK(pool_amount>=0),
      weight numeric(18,12) NOT NULL CHECK(weight>0 AND weight<=1),
      allocated_amount numeric(24,12) NOT NULL CHECK(allocated_amount>=0),
      recorded_by text NOT NULL REFERENCES "user"(id),
      created_at timestamptz NOT NULL DEFAULT now(),
      FOREIGN KEY(client_id,tenant_id) REFERENCES clients(id,tenant_id) ON DELETE CASCADE,
      UNIQUE(tenant_id,pool_key,rule_version,from_day,to_day,client_id)
    );

    CREATE FUNCTION native_assistant_usage_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'native assistant usage is immutable; append verified reconciliation instead' USING ERRCODE='23514'; END;
    $$;
    CREATE TRIGGER native_ai_immutable BEFORE UPDATE ON native_assistant_ai_usage FOR EACH ROW EXECUTE FUNCTION native_assistant_usage_immutable();
    CREATE TRIGGER native_exec_immutable BEFORE UPDATE ON native_assistant_execution_usage FOR EACH ROW EXECUTE FUNCTION native_assistant_usage_immutable();
    CREATE TRIGGER native_delivery_immutable BEFORE UPDATE ON native_assistant_delivery_usage FOR EACH ROW EXECUTE FUNCTION native_assistant_usage_immutable();
    CREATE TRIGGER native_tariff_immutable BEFORE UPDATE ON native_assistant_meta_tariffs FOR EACH ROW EXECUTE FUNCTION native_assistant_usage_immutable();
    CREATE TRIGGER native_charge_immutable BEFORE UPDATE ON native_assistant_charge_reconciliations FOR EACH ROW EXECUTE FUNCTION native_assistant_usage_immutable();
    CREATE TRIGGER native_shared_immutable BEFORE UPDATE ON native_assistant_shared_allocations FOR EACH ROW EXECUTE FUNCTION native_assistant_usage_immutable();
  `);
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`DROP TABLE native_assistant_shared_allocations,native_assistant_charge_reconciliations,native_assistant_meta_tariffs,native_assistant_delivery_usage,native_assistant_execution_usage,native_assistant_ai_usage_reports,native_assistant_ai_usage;
    DROP FUNCTION native_assistant_usage_immutable();`);
}
