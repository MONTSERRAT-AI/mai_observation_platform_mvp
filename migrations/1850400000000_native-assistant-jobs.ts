import type {MigrationBuilder} from 'node-pg-migrate';
/** Native-only opt-in; no legacy workflow/credential/conversation is rewritten. */
export async function up(pgm:MigrationBuilder):Promise<void>{pgm.sql(`
 CREATE TABLE native_assistant_accounts (
   channel_account_id uuid PRIMARY KEY,tenant_id uuid NOT NULL,client_id uuid NOT NULL,
   enabled boolean NOT NULL DEFAULT false,pilot_approved boolean NOT NULL DEFAULT false,
   revision integer NOT NULL DEFAULT 1,assistant_version text NOT NULL DEFAULT 'mai-native-v1',
   label text NOT NULL DEFAULT 'Asistente de atención',max_daily_jobs integer NOT NULL DEFAULT 20 CHECK(max_daily_jobs BETWEEN 1 AND 200),
   max_daily_calls integer NOT NULL DEFAULT 40 CHECK(max_daily_calls BETWEEN 1 AND 400),
   max_daily_reserved_tokens integer NOT NULL DEFAULT 500000 CHECK(max_daily_reserved_tokens BETWEEN 20000 AND 2000000),
   max_output_tokens integer NOT NULL DEFAULT 400 CHECK(max_output_tokens BETWEEN 64 AND 1000),
   max_input_bytes integer NOT NULL DEFAULT 16384 CHECK(max_input_bytes BETWEEN 1024 AND 32768),
   max_reply_chars integer NOT NULL DEFAULT 1500 CHECK(max_reply_chars BETWEEN 100 AND 4096),
   allowed_recipients text[] NOT NULL DEFAULT '{}',
   approved_by text REFERENCES "user"(id) ON DELETE SET NULL,approved_at timestamptz,
   updated_at timestamptz NOT NULL DEFAULT now(),
   CHECK(NOT enabled OR pilot_approved AND approved_at IS NOT NULL AND cardinality(allowed_recipients)>0),
   FOREIGN KEY(channel_account_id,tenant_id,client_id) REFERENCES inbox_channel_accounts(id,tenant_id,client_id) ON DELETE CASCADE
 );
 CREATE TABLE native_assistant_jobs (
   id uuid PRIMARY KEY DEFAULT gen_random_uuid(),tenant_id uuid NOT NULL,client_id uuid NOT NULL,channel_account_id uuid NOT NULL,
   conversation_id uuid NOT NULL,inbound_message_id uuid NOT NULL REFERENCES handoff_messages(id) ON DELETE CASCADE,
   assistant_version text NOT NULL,account_revision integer NOT NULL,engine_id text NOT NULL,
   n8n_connection_id uuid REFERENCES n8n_connections(id) ON DELETE SET NULL,
   state text NOT NULL DEFAULT 'queued' CHECK(state IN ('queued','dispatching','dispatch_unknown','generating','result_ready','sending','sent','send_unknown','handoff','cancelled','failed','attention')),
   attempt_no integer NOT NULL DEFAULT 1 CHECK(attempt_no BETWEEN 1 AND 3),dispatch_attempts integer NOT NULL DEFAULT 0,
   execution_id text,generation_claimed_at timestamptz,model text NOT NULL,max_output_tokens integer NOT NULL,
   max_model_calls integer NOT NULL DEFAULT 2 CHECK(max_model_calls BETWEEN 1 AND 2),max_input_bytes integer NOT NULL,max_reply_chars integer NOT NULL,
   tool_calls integer NOT NULL DEFAULT 0,response_text text,result_hash text,outbound_message_id uuid REFERENCES handoff_messages(id) ON DELETE SET NULL,
   lease_token uuid,lease_until timestamptz,available_at timestamptz NOT NULL DEFAULT now(),expires_at timestamptz NOT NULL,
   quota_day date NOT NULL DEFAULT (now() AT TIME ZONE 'UTC')::date,failure_code text,
   created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now(),
   FOREIGN KEY(channel_account_id,tenant_id,client_id) REFERENCES inbox_channel_accounts(id,tenant_id,client_id) ON DELETE CASCADE,
   FOREIGN KEY(conversation_id,tenant_id) REFERENCES conversations(id,tenant_id) ON DELETE CASCADE,
   UNIQUE(channel_account_id,inbound_message_id),UNIQUE(id,tenant_id,client_id)
 );
 CREATE INDEX native_assistant_jobs_due ON native_assistant_jobs(available_at,created_at) WHERE state IN ('queued','dispatching','dispatch_unknown','result_ready','sending','generating');
 CREATE INDEX native_assistant_jobs_conversation ON native_assistant_jobs(conversation_id,created_at);
 CREATE TABLE native_assistant_attempts (
   job_id uuid NOT NULL REFERENCES native_assistant_jobs(id) ON DELETE CASCADE,attempt_no integer NOT NULL,
   nonce uuid NOT NULL DEFAULT gen_random_uuid(),execution_id text,generation_claimed_at timestamptz,
   expires_at timestamptz NOT NULL,state text NOT NULL DEFAULT 'prepared' CHECK(state IN ('prepared','claimed','completed','failed','abandoned')),
   PRIMARY KEY(job_id,attempt_no)
 );
 CREATE TABLE native_assistant_model_calls (
   id uuid PRIMARY KEY DEFAULT gen_random_uuid(),job_id uuid NOT NULL,attempt_no integer NOT NULL,call_index integer NOT NULL CHECK(call_index IN(1,2)),
   execution_id text NOT NULL,claimed_at timestamptz NOT NULL DEFAULT now(),quota_day date NOT NULL,
   reserved_tokens integer NOT NULL CHECK(reserved_tokens>0),
   FOREIGN KEY(job_id,attempt_no) REFERENCES native_assistant_attempts(job_id,attempt_no) ON DELETE CASCADE,
   UNIQUE(job_id,attempt_no,call_index)
 );
 CREATE TABLE native_assistant_events (
   id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,job_id uuid NOT NULL REFERENCES native_assistant_jobs(id) ON DELETE CASCADE,
   event_code text NOT NULL,attempt_no integer NOT NULL,created_at timestamptz NOT NULL DEFAULT now()
 );
 CREATE FUNCTION native_assistant_cancel_on_take() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN
   IF NEW.mode IS DISTINCT FROM OLD.mode AND NEW.mode<>'bot' THEN
     UPDATE native_assistant_jobs SET state='cancelled',failure_code='human_takeover',updated_at=now()
     WHERE conversation_id=NEW.id AND state IN('queued','dispatching','dispatch_unknown','generating','result_ready');
   END IF;RETURN NEW;END$$;
 CREATE TRIGGER native_assistant_take AFTER UPDATE OF mode ON conversations FOR EACH ROW EXECUTE FUNCTION native_assistant_cancel_on_take();
 CREATE FUNCTION native_assistant_cancel_on_pause() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN
   IF NOT NEW.enabled OR NEW.revision IS DISTINCT FROM OLD.revision THEN
     UPDATE native_assistant_jobs SET state='cancelled',failure_code='assistant_paused',updated_at=now()
     WHERE channel_account_id=NEW.channel_account_id AND state IN('queued','dispatching','dispatch_unknown','generating','result_ready');
   END IF;RETURN NEW;END$$;
 CREATE TRIGGER native_assistant_pause AFTER UPDATE ON native_assistant_accounts FOR EACH ROW EXECUTE FUNCTION native_assistant_cancel_on_pause();
 CREATE FUNCTION native_assistant_cancel_on_disconnect() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN
   IF NEW.state<>'connected' OR NEW.access_token_encrypted IS NULL THEN
     UPDATE native_assistant_jobs SET state='cancelled',failure_code='channel_unavailable',updated_at=now()
     WHERE channel_account_id=NEW.id AND state IN('queued','dispatching','dispatch_unknown','generating','result_ready');
   END IF;RETURN NEW;END$$;
 CREATE TRIGGER native_assistant_disconnect AFTER UPDATE OF state,access_token_encrypted ON inbox_channel_accounts FOR EACH ROW EXECUTE FUNCTION native_assistant_cancel_on_disconnect();
 `);}
export async function down(pgm:MigrationBuilder):Promise<void>{pgm.sql(`
 DROP TRIGGER IF EXISTS native_assistant_disconnect ON inbox_channel_accounts;DROP FUNCTION IF EXISTS native_assistant_cancel_on_disconnect();
 DROP TRIGGER IF EXISTS native_assistant_pause ON native_assistant_accounts;DROP FUNCTION IF EXISTS native_assistant_cancel_on_pause();
 DROP TRIGGER IF EXISTS native_assistant_take ON conversations;DROP FUNCTION IF EXISTS native_assistant_cancel_on_take();
 DROP TABLE native_assistant_events,native_assistant_model_calls,native_assistant_attempts,native_assistant_jobs,native_assistant_accounts;
 `);}
