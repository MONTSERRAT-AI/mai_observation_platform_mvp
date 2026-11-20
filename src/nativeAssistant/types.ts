/** MAI-issued identity. Neither a sender number nor a workflow owner authorizes a job. */
export interface AssistantJobIdentity {
  tenantId:string;clientId:string;channelAccountId:string;conversationId:string;
  inboundMessageId:string;jobId:string;assistantVersion:string;engineId:string;attempt:number;
}
export type NativeAssistantJobState='queued'|'dispatching'|'dispatch_unknown'|'generating'|'result_ready'|'sending'|'sent'|'send_unknown'|'handoff'|'cancelled'|'failed'|'attention';
export interface NativeAssistantAccountRow {
  channel_account_id:string;tenant_id:string;client_id:string;enabled:boolean;pilot_approved:boolean;
  revision:number;assistant_version:string;label:string;max_daily_jobs:number;max_daily_calls:number;
  max_daily_reserved_tokens:number;max_output_tokens:number;max_input_bytes:number;max_reply_chars:number;
  allowed_recipients:string[];approved_by:string|null;approved_at:Date|null;updated_at:Date;
}
export interface NativeAssistantJobRow {
  id:string;tenant_id:string;client_id:string;channel_account_id:string;conversation_id:string;inbound_message_id:string;
  assistant_version:string;account_revision:number;engine_id:string;n8n_connection_id:string|null;
  state:NativeAssistantJobState;attempt_no:number;dispatch_attempts:number;execution_id:string|null;
  generation_claimed_at:Date|null;model:string;max_output_tokens:number;max_model_calls:number;max_input_bytes:number;
  max_reply_chars:number;tool_calls:number;response_text:string|null;result_hash:string|null;outbound_message_id:string|null;
  lease_token:string|null;lease_until:Date|null;available_at:Date;expires_at:Date;quota_day:string;
  failure_code:string|null;created_at:Date;updated_at:Date;
}
export interface NativeAssistantAttemptRow {
  job_id:string;attempt_no:number;nonce:string;execution_id:string|null;generation_claimed_at:Date|null;
  expires_at:Date;state:'prepared'|'claimed'|'completed'|'failed'|'abandoned';
}
export type NativeAssistantScope='claim'|'context'|'tools'|'model-calls'|'result'|'usage';
export function identityForJob(job:NativeAssistantJobRow,attempt=job.attempt_no):AssistantJobIdentity {
  return {tenantId:job.tenant_id,clientId:job.client_id,channelAccountId:job.channel_account_id,
    conversationId:job.conversation_id,inboundMessageId:job.inbound_message_id,jobId:job.id,
    assistantVersion:job.assistant_version,engineId:job.engine_id,attempt};
}
