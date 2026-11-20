import {createHash,randomUUID} from 'node:crypto';
import type {PoolClient} from 'pg';
import {query,withTransaction} from '../client.js';
import {readNativeAssistantConfiguration} from '../../nativeAssistant/config.js';
import {identityForJob,type AssistantJobIdentity,type NativeAssistantAccountRow,type NativeAssistantAttemptRow,type NativeAssistantJobRow} from '../../nativeAssistant/types.js';
import {recordNativeAssistantExecutionUsage} from './nativeAssistantUsage.js';
import {isInboxEnabledForUpdate} from './clientModules.js';

export async function nativeAssistantEvent(db:PoolClient,job:Pick<NativeAssistantJobRow,'id'|'attempt_no'>,code:string):Promise<void>{
  await db.query('INSERT INTO native_assistant_events(job_id,attempt_no,event_code) VALUES($1,$2,$3)',[job.id,job.attempt_no,code]);
}
export async function getNativeAssistantAccount(tenantId:string,clientId:string,accountId:string):Promise<NativeAssistantAccountRow|null>{
  return (await query<NativeAssistantAccountRow>('SELECT * FROM native_assistant_accounts WHERE tenant_id=$1 AND client_id=$2 AND channel_account_id=$3',[tenantId,clientId,accountId])).rows[0]??null;
}
/** Explicit agency approval and recipient allow-list precede a customer's enable switch. */
export async function configureNativeAssistantAccount(input:{tenantId:string;clientId:string;accountId:string;actorUserId:string;enabled:boolean;approvePilot?:boolean;allowedRecipients?:string[];maxDailyJobs?:number;label?:string}):Promise<boolean>{
  if(input.enabled&&!readNativeAssistantConfiguration())return false;
  const recipients=input.allowedRecipients?.map(x=>x.replace(/^\+/,''));
  if(recipients&&(!recipients.length||recipients.length>5||recipients.some(x=>!/^[1-9]\d{6,14}$/.test(x))))return false;
  if(input.maxDailyJobs!==undefined&&(!Number.isInteger(input.maxDailyJobs)||input.maxDailyJobs<1||input.maxDailyJobs>200))return false;
  return withTransaction(async db=>{
    const a=(await db.query<{state:string}>(`SELECT state FROM inbox_channel_accounts WHERE tenant_id=$1 AND client_id=$2 AND id=$3 AND transport='meta' AND kind='whatsapp' FOR UPDATE`,[input.tenantId,input.clientId,input.accountId])).rows[0];
    if(!a||input.enabled&&a.state!=='connected')return false;
    await db.query(`INSERT INTO native_assistant_accounts(channel_account_id,tenant_id,client_id) VALUES($3,$1,$2) ON CONFLICT DO NOTHING`,[input.tenantId,input.clientId,input.accountId]);
    const old=(await db.query<NativeAssistantAccountRow>('SELECT * FROM native_assistant_accounts WHERE channel_account_id=$1 FOR UPDATE',[input.accountId])).rows[0];
    const approved=old.pilot_approved||input.approvePilot===true,allow=recipients??old.allowed_recipients;
    if(input.enabled&&(!approved||!allow.length))return false;
    // Lock conversations before the configuration trigger locks their jobs. A
    // concurrent human takeover uses conversation→job in the same order.
    const paused=old.enabled&&!input.enabled?(await db.query<{id:string}>(`SELECT c.id FROM conversations c JOIN inbox_channel_conversations cc ON cc.conversation_id=c.id
      WHERE cc.account_id=$1 AND c.mode='bot' ORDER BY c.id FOR UPDATE OF c`,[input.accountId])).rows:[];
    await db.query(`UPDATE native_assistant_accounts SET enabled=$2,pilot_approved=$3,allowed_recipients=$4,
      approved_by=CASE WHEN $5 THEN $6 ELSE approved_by END,approved_at=CASE WHEN $5 THEN now() ELSE approved_at END,
      revision=revision+1,label=$7,max_daily_jobs=$8,updated_at=now() WHERE channel_account_id=$1`,
      [input.accountId,input.enabled,approved,allow,input.approvePilot===true,input.actorUserId,(input.label??old.label).slice(0,120),input.maxDailyJobs??old.max_daily_jobs]);
    for(const c of paused)await markNativeConversationPending(db,input.tenantId,c.id,'assistant_paused');
    return true;
  });
}
export async function isNativeAssistantConversationAvailable(tenantId:string,clientId:string,conversationId:string):Promise<boolean>{
  if(!readNativeAssistantConfiguration())return false;
  return !!(await query(`SELECT 1 FROM inbox_channel_conversations cc
    JOIN inbox_channel_accounts a ON a.id=cc.account_id AND a.tenant_id=cc.tenant_id AND a.client_id=cc.client_id
    JOIN native_assistant_accounts n ON n.channel_account_id=a.id AND n.tenant_id=a.tenant_id AND n.client_id=a.client_id
    JOIN client_modules cm ON cm.tenant_id=a.tenant_id AND cm.client_id=a.client_id AND cm.module_key='inbox' AND cm.enabled
    WHERE cc.tenant_id=$1 AND cc.client_id=$2 AND cc.conversation_id=$3 AND a.transport='meta' AND a.kind='whatsapp'
      AND a.state='connected' AND a.access_token_encrypted IS NOT NULL AND n.enabled AND n.pilot_approved AND cc.recipient_address=ANY(n.allowed_recipients)`,[tenantId,clientId,conversationId])).rowCount;
}
/** Called inside the signed ingress transaction, before the message is acknowledged. */
export async function nativeAssistantCanStart(db:PoolClient,accountId:string,recipient:string):Promise<boolean>{
  if(!readNativeAssistantConfiguration())return false;
  return !!(await db.query(`SELECT 1 FROM native_assistant_accounts n JOIN inbox_channel_accounts a ON a.id=n.channel_account_id
    WHERE n.channel_account_id=$1 AND n.enabled AND n.pilot_approved AND $2=ANY(n.allowed_recipients)
      AND a.state='connected' AND a.transport='meta' AND a.kind='whatsapp'`,[accountId,recipient])).rowCount;
}
export async function enqueueNativeAssistantMessage(db:PoolClient,input:{tenantId:string;clientId:string;channelAccountId:string;conversationId:string;inboundMessageId:string;occurredAt:Date;contentType:string;text:string}):Promise<string|null>{
  const config=readNativeAssistantConfiguration();if(!config)return null;
  const n=(await db.query<NativeAssistantAccountRow>(`SELECT n.* FROM native_assistant_accounts n
    WHERE n.tenant_id=$1 AND n.client_id=$2 AND n.channel_account_id=$3 FOR UPDATE`,[input.tenantId,input.clientId,input.channelAccountId])).rows[0];
  if(!n?.enabled||!n.pilot_approved)return null;
  const c=(await db.query<{mode:string;recipient_address:string;last_user_message_at:Date|null}>(`SELECT c.mode,c.last_user_message_at,cc.recipient_address
    FROM conversations c JOIN inbox_channel_conversations cc ON cc.conversation_id=c.id AND cc.tenant_id=c.tenant_id
    WHERE c.tenant_id=$1 AND cc.client_id=$2 AND cc.account_id=$3 AND c.id=$4 FOR UPDATE OF c`,[input.tenantId,input.clientId,input.channelAccountId,input.conversationId])).rows[0];
  if(!c||c.mode!=='bot'||!n.allowed_recipients.includes(c.recipient_address))return null;
  if(input.contentType!=='text'||!input.text.trim()||Buffer.byteLength(input.text)>n.max_input_bytes/2){
    await markNativeConversationPending(db,input.tenantId,input.conversationId,'unsupported_message');return null;
  }
  // Old/out-of-order events cannot supersede the most recent customer request.
  if(input.occurredAt.getTime()<Date.now()-15*60_000||c.last_user_message_at&&input.occurredAt.getTime()<new Date(c.last_user_message_at).getTime())return null;
  const count=(await db.query<{n:number}>(`SELECT count(*)::int n FROM native_assistant_jobs WHERE channel_account_id=$1 AND quota_day=(now() AT TIME ZONE 'UTC')::date`,[n.channel_account_id])).rows[0].n;
  if(count>=n.max_daily_jobs){await markNativeConversationPending(db,input.tenantId,input.conversationId,'daily_job_limit');return null;}
  await db.query(`UPDATE native_assistant_jobs SET state='cancelled',failure_code='superseded_inbound',updated_at=now()
    WHERE conversation_id=$1 AND state IN('queued','dispatching','dispatch_unknown','generating','result_ready')`,[input.conversationId]);
  const job=(await db.query<NativeAssistantJobRow>(`INSERT INTO native_assistant_jobs(tenant_id,client_id,channel_account_id,conversation_id,inbound_message_id,
    assistant_version,account_revision,engine_id,n8n_connection_id,model,max_output_tokens,max_input_bytes,max_reply_chars,expires_at,created_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,now()+interval '15 minutes',clock_timestamp())
    ON CONFLICT(channel_account_id,inbound_message_id) DO NOTHING RETURNING *`,
    [input.tenantId,input.clientId,input.channelAccountId,input.conversationId,input.inboundMessageId,n.assistant_version,n.revision,
      config.engineId,config.n8nConnectionId,config.model,n.max_output_tokens,n.max_input_bytes,n.max_reply_chars])).rows[0];
  if(!job)return null;
  await db.query('INSERT INTO native_assistant_attempts(job_id,attempt_no,expires_at) VALUES($1,1,$2)',[job.id,job.expires_at]);
  await nativeAssistantEvent(db,job,'queued');return job.id;
}
export async function markNativeConversationPending(db:PoolClient,tenantId:string,conversationId:string,reason:string):Promise<void>{
  const c=(await db.query<{mode:string}>('SELECT mode FROM conversations WHERE tenant_id=$1 AND id=$2 FOR UPDATE',[tenantId,conversationId])).rows[0];
  if(!c||c.mode!=='bot')return;
  await db.query("UPDATE conversations SET mode='pending',assigned_agent_user_id=NULL,updated_at=now() WHERE id=$1",[conversationId]);
  await db.query(`INSERT INTO conversation_mode_transitions(tenant_id,conversation_id,from_mode,to_mode,source,reason_code,detail)
    VALUES($1,$2,'bot','pending','platform_rule','native_assistant',$3)`,[tenantId,conversationId,reason]);
}
export async function getNativeAssistantJob(jobId:string):Promise<NativeAssistantJobRow|null>{return (await query<NativeAssistantJobRow>('SELECT * FROM native_assistant_jobs WHERE id=$1',[jobId])).rows[0]??null;}
export async function getNativeAssistantAttempt(jobId:string,attempt:number):Promise<NativeAssistantAttemptRow|null>{return (await query<NativeAssistantAttemptRow>('SELECT * FROM native_assistant_attempts WHERE job_id=$1 AND attempt_no=$2',[jobId,attempt])).rows[0]??null;}

/** All operational actions acquire the same account→configuration→conversation→job order. */
export async function withCurrentNativeJob<T>(identity:AssistantJobIdentity,fn:(db:PoolClient,job:NativeAssistantJobRow,n:NativeAssistantAccountRow)=>Promise<T>,fallback:T):Promise<T>{
  const config=readNativeAssistantConfiguration();if(!config||config.engineId!==identity.engineId)return fallback;
  return withTransaction(async db=>{
    const a=(await db.query<{state:string;access_token_encrypted:string|null}>(`SELECT state,access_token_encrypted FROM inbox_channel_accounts WHERE tenant_id=$1 AND client_id=$2 AND id=$3 AND transport='meta' AND kind='whatsapp' FOR UPDATE`,[identity.tenantId,identity.clientId,identity.channelAccountId])).rows[0];
    if(a?.state!=='connected'||!a.access_token_encrypted)return fallback;
    if(!await isInboxEnabledForUpdate(db,identity.tenantId,identity.clientId))return fallback;
    const n=(await db.query<NativeAssistantAccountRow>('SELECT * FROM native_assistant_accounts WHERE channel_account_id=$1 AND tenant_id=$2 AND client_id=$3 FOR UPDATE',[identity.channelAccountId,identity.tenantId,identity.clientId])).rows[0];
    if(!n?.enabled||!n.pilot_approved)return fallback;
    const c=(await db.query<{mode:string;last_user_message_at:Date|null;recipient_address:string;inbox_enabled:boolean}>(`SELECT c.mode,c.last_user_message_at,cc.recipient_address,cm.enabled inbox_enabled
      FROM conversations c JOIN inbox_channel_conversations cc ON cc.conversation_id=c.id AND cc.tenant_id=c.tenant_id
      JOIN client_modules cm ON cm.tenant_id=cc.tenant_id AND cm.client_id=cc.client_id AND cm.module_key='inbox'
      WHERE c.id=$1 AND c.tenant_id=$2 AND cc.client_id=$3 AND cc.account_id=$4 FOR UPDATE OF c`,[identity.conversationId,identity.tenantId,identity.clientId,identity.channelAccountId])).rows[0];
    if(c?.mode!=='bot'||!c.inbox_enabled||!n.allowed_recipients.includes(c.recipient_address))return fallback;
    const j=(await db.query<NativeAssistantJobRow>('SELECT * FROM native_assistant_jobs WHERE id=$1 FOR UPDATE',[identity.jobId])).rows[0];
    if(!j||j.tenant_id!==identity.tenantId||j.client_id!==identity.clientId||j.channel_account_id!==identity.channelAccountId||j.conversation_id!==identity.conversationId||
      j.inbound_message_id!==identity.inboundMessageId||j.assistant_version!==identity.assistantVersion||j.engine_id!==identity.engineId||j.attempt_no!==identity.attempt||
      j.account_revision!==n.revision||j.expires_at.getTime()<=Date.now()||['cancelled','sent','send_unknown','handoff','failed','attention'].includes(j.state))return fallback;
    // A newer authenticated inbound, including media, invalidates the old generation.
    const newer=await db.query(`SELECT 1 FROM handoff_messages m JOIN handoff_messages base ON base.id=$2
      WHERE m.conversation_id=$1 AND m.sender='user' AND (m.occurred_at,m.created_at,m.id)>(base.occurred_at,base.created_at,base.id) LIMIT 1`,[j.conversation_id,j.inbound_message_id]);
    if(newer.rowCount)return fallback;
    return fn(db,j,n);
  });
}
export async function claimNativeAssistantGeneration(identity:AssistantJobIdentity,executionId:string):Promise<boolean>{
  if(!/^[A-Za-z0-9_.:-]{1,200}$/.test(executionId))return false;
  return withCurrentNativeJob(identity,async(db,j)=>{
    if(!['queued','dispatching','dispatch_unknown'].includes(j.state))return false;
    // Delayed requests may arrive after a dispatch lease elapsed. Recheck the
    // cluster-wide bound at the actual generation claim as well as at dispatch.
    if(!(await db.query<{locked:boolean}>("SELECT pg_try_advisory_xact_lock(hashtextextended('mai-native-dispatch',0)) locked")).rows[0].locked)return false;
    const active=(await db.query<{n:number}>(`SELECT count(*)::int n FROM native_assistant_jobs WHERE id<>$1 AND expires_at>now() AND
      (state IN('generating','result_ready') OR state IN('dispatching','sending') AND lease_until>now())`,[j.id])).rows[0].n;
    if(active>=2)return false;
    const a=await db.query(`UPDATE native_assistant_attempts SET generation_claimed_at=now(),execution_id=$3,state='claimed'
      WHERE job_id=$1 AND attempt_no=$2 AND generation_claimed_at IS NULL AND state='prepared' RETURNING job_id`,[j.id,j.attempt_no,executionId]);
    if(!a.rowCount)return false;
    await db.query("UPDATE native_assistant_jobs SET state='generating',generation_claimed_at=now(),execution_id=$2,lease_token=NULL,lease_until=NULL,updated_at=now() WHERE id=$1",[j.id,executionId]);
    await recordNativeAssistantExecutionUsage(identity,{executionId,kind:'generation',status:'started'},db);
    await nativeAssistantEvent(db,j,'generation_claimed');return true;
  },false);
}
export async function reserveNativeAssistantModelCall(identity:AssistantJobIdentity,callIndex:number,executionId:string):Promise<boolean>{
  if(![1,2].includes(callIndex))return false;
  return withCurrentNativeJob(identity,async(db,j,n)=>{
    if(j.state!=='generating'||j.execution_id!==executionId||callIndex>j.max_model_calls)return false;
    const exists=await db.query('SELECT 1 FROM native_assistant_model_calls WHERE job_id=$1 AND attempt_no=$2 AND call_index=$3',[j.id,j.attempt_no,callIndex]);if(exists.rowCount)return false;
    const usage=(await db.query<{n:number;tokens:number}>(`SELECT count(*)::int n,COALESCE(sum(m.reserved_tokens),0)::int tokens
      FROM native_assistant_model_calls m JOIN native_assistant_jobs job ON job.id=m.job_id
      WHERE job.channel_account_id=$1 AND m.quota_day=(now() AT TIME ZONE 'UTC')::date`,[j.channel_account_id])).rows[0];
    const reservation=j.max_input_bytes+j.max_output_tokens;
    if(usage.n>=n.max_daily_calls||usage.tokens+reservation>n.max_daily_reserved_tokens){await markNativeConversationPending(db,j.tenant_id,j.conversation_id,'consumption_limit');return false;}
    const r=await db.query(`INSERT INTO native_assistant_model_calls(job_id,attempt_no,call_index,execution_id,quota_day,reserved_tokens)
      VALUES($1,$2,$3,$4,(now() AT TIME ZONE 'UTC')::date,$5) ON CONFLICT DO NOTHING RETURNING id`,[j.id,j.attempt_no,callIndex,executionId,reservation]);
    if(r.rowCount)await nativeAssistantEvent(db,j,'model_call_reserved');return !!r.rowCount;
  },false);
}
export async function reserveNativeAssistantToolCall(identity:AssistantJobIdentity):Promise<boolean>{
  return withCurrentNativeJob(identity,async(db,j)=>!!(await db.query(`UPDATE native_assistant_jobs SET tool_calls=tool_calls+1 WHERE id=$1 AND state='generating' AND tool_calls<4 RETURNING id`,[j.id])).rowCount,false);
}
export interface NativeAssistantResult {version:1;identity:AssistantJobIdentity;executionId:string;outcome:'reply'|'handoff'|'failed';text?:string;reason?:string;}
export async function acceptNativeAssistantResult(identity:AssistantJobIdentity,result:NativeAssistantResult):Promise<'accepted'|'duplicate'|'refused'>{
  const hash=createHash('sha256').update(JSON.stringify({executionId:result.executionId,outcome:result.outcome,text:result.text??'',reason:result.reason??''})).digest('hex');
  // Exact repeated callbacks are harmless, including after a completed send. Never mutate them.
  const prior=await getNativeAssistantJob(identity.jobId);
  if(prior&&Object.entries(identityForJob(prior)).every(([key,value])=>identity[key as keyof AssistantJobIdentity]===value)&&prior.result_hash===hash)return 'duplicate';
  return withCurrentNativeJob(identity,async(db,j)=>{
    if(j.state!=='generating'||j.execution_id!==result.executionId||j.result_hash)return 'refused' as const;
    if(result.outcome==='reply'&&(!result.text?.trim()||result.text.length>j.max_reply_chars))return 'refused' as const;
    if(result.outcome==='handoff'||result.outcome==='failed'){
      await db.query(`UPDATE native_assistant_jobs SET state=$2,result_hash=$3,failure_code=$4,updated_at=now() WHERE id=$1`,[j.id,result.outcome==='handoff'?'handoff':'failed',hash,result.outcome==='failed'?'engine_failed':'requested_handoff']);
      await markNativeConversationPending(db,j.tenant_id,j.conversation_id,result.outcome==='failed'?'engine_failed':'assistant_handoff');
    }else{
      const calls=await db.query('SELECT 1 FROM native_assistant_model_calls WHERE job_id=$1 AND attempt_no=$2',[j.id,j.attempt_no]);
      if(!calls.rowCount)return 'refused' as const;
      await db.query("UPDATE native_assistant_jobs SET state='result_ready',response_text=$2,result_hash=$3,available_at=now(),updated_at=now() WHERE id=$1",[j.id,result.text!.trim(),hash]);
    }
    await db.query("UPDATE native_assistant_attempts SET state='completed' WHERE job_id=$1 AND attempt_no=$2",[j.id,j.attempt_no]);
    await nativeAssistantEvent(db,j,'result_'+result.outcome);return 'accepted' as const;
  },'refused' as const);
}
/** A bounded transport retry reuses its attempt. It never authorizes another generation. */
export async function claimNativeAssistantDispatch():Promise<NativeAssistantJobRow|null>{
  if(!readNativeAssistantConfiguration())return null;
  return withTransaction(async db=>{
    // Cluster-wide bound, including generations that already outlived the dispatcher HTTP call.
    if(!(await db.query<{locked:boolean}>("SELECT pg_try_advisory_xact_lock(hashtextextended('mai-native-dispatch',0)) locked")).rows[0].locked)return null;
    const running=(await db.query<{n:number}>(`SELECT count(*)::int n FROM native_assistant_jobs WHERE expires_at>now() AND
      (state IN('generating','result_ready') OR state IN('dispatching','sending') AND lease_until>now())`)).rows[0].n;
    if(running>=2)return null;
    const j=(await db.query<NativeAssistantJobRow>(`SELECT j.* FROM native_assistant_jobs j WHERE
      (j.state IN('queued','dispatch_unknown') OR j.state='dispatching' AND j.lease_until<now())
      AND j.available_at<=now() AND j.expires_at>now() AND j.dispatch_attempts<3
      AND NOT EXISTS(SELECT 1 FROM native_assistant_jobs p WHERE p.conversation_id=j.conversation_id AND p.id<>j.id
        AND p.state IN('dispatching','generating','sending') AND (p.created_at,p.id)<(j.created_at,j.id))
      ORDER BY j.created_at,j.id FOR UPDATE OF j SKIP LOCKED LIMIT 1`)).rows[0];
    if(!j)return null;
    const token=randomUUID();
    const saved=(await db.query<NativeAssistantJobRow>(`UPDATE native_assistant_jobs SET state='dispatching',dispatch_attempts=dispatch_attempts+1,
      lease_token=$2,lease_until=now()+interval '30 seconds',updated_at=now() WHERE id=$1 RETURNING *`,[j.id,token])).rows[0];
    await nativeAssistantEvent(db,saved,'dispatch_claimed');return saved;
  });
}
export async function finishNativeAssistantDispatch(job:NativeAssistantJobRow,accepted:boolean):Promise<void>{
  await withTransaction(async db=>{
    // A claim/callback may already have advanced state while the HTTP response was lost.
    const j=(await db.query<NativeAssistantJobRow>('SELECT * FROM native_assistant_jobs WHERE id=$1 FOR UPDATE',[job.id])).rows[0];
    if(!j||j.state!=='dispatching'||j.lease_token!==job.lease_token)return;
    await db.query(`UPDATE native_assistant_jobs SET state='dispatch_unknown',lease_token=NULL,lease_until=NULL,
      failure_code=$2,available_at=now()+make_interval(secs=>$3),updated_at=now() WHERE id=$1`,
      [j.id,accepted?'awaiting_engine_claim':'dispatch_outcome_unknown',Math.min(60,2**j.dispatch_attempts)]);
    await nativeAssistantEvent(db,j,accepted?'dispatch_acknowledged':'dispatch_unknown');
  });
}
/** Recovery never resends an uncertain provider send. New generation requires explicit acknowledgement. */
export async function retryNativeAssistantJob(input:{tenantId:string;clientId:string;jobId:string;actorUserId:string;acknowledgeAdditionalUsage:boolean}):Promise<boolean>{
  const config=readNativeAssistantConfiguration(),snapshot=await getNativeAssistantJob(input.jobId);
  if(!config||!snapshot||snapshot.tenant_id!==input.tenantId||snapshot.client_id!==input.clientId)return false;
  return withTransaction(async db=>{
    const a=(await db.query<{state:string;access_token_encrypted:string|null}>(`SELECT state,access_token_encrypted FROM inbox_channel_accounts WHERE id=$1 AND tenant_id=$2 AND client_id=$3 FOR UPDATE`,[snapshot.channel_account_id,input.tenantId,input.clientId])).rows[0];
    const n=(await db.query<NativeAssistantAccountRow>('SELECT * FROM native_assistant_accounts WHERE channel_account_id=$1 FOR UPDATE',[snapshot.channel_account_id])).rows[0];
    const c=(await db.query<{mode:string;last_user_message_at:Date|null;recipient_address:string;enabled:boolean}>(`SELECT c.mode,c.last_user_message_at,cc.recipient_address,cm.enabled FROM conversations c
      JOIN inbox_channel_conversations cc ON cc.conversation_id=c.id AND cc.tenant_id=c.tenant_id
      JOIN client_modules cm ON cm.client_id=cc.client_id AND cm.tenant_id=cc.tenant_id AND cm.module_key='inbox'
      WHERE c.id=$1 AND cc.account_id=$2 FOR UPDATE OF c`,[snapshot.conversation_id,snapshot.channel_account_id])).rows[0];
    const j=(await db.query<NativeAssistantJobRow>('SELECT * FROM native_assistant_jobs WHERE id=$1 FOR UPDATE',[snapshot.id])).rows[0];
    if(!j||a?.state!=='connected'||!a.access_token_encrypted||!n?.enabled||!n.pilot_approved||n.revision!==j.account_revision||config.engineId!==j.engine_id||
      !c?.enabled||!['bot','pending'].includes(c.mode)||!n.allowed_recipients.includes(c.recipient_address)||!c.last_user_message_at||
      Date.now()-c.last_user_message_at.getTime()>=86_400_000||c.last_user_message_at.getTime()>Date.now()||j.attempt_no>=3||j.outbound_message_id||
      !['failed','attention'].includes(j.state)||!['engine_failed','generation_timeout','dispatch_exhausted'].includes(j.failure_code??'')||
      j.generation_claimed_at&&!input.acknowledgeAdditionalUsage)return false;
    const newer=await db.query(`SELECT 1 FROM handoff_messages m JOIN handoff_messages base ON base.id=$2 WHERE m.conversation_id=$1 AND m.sender='user'
      AND (m.occurred_at,m.created_at,m.id)>(base.occurred_at,base.created_at,base.id) LIMIT 1`,[j.conversation_id,j.inbound_message_id]);if(newer.rowCount)return false;
    if(c.mode==='pending'){
      const last=(await db.query<{source:string;reason_code:string}>(`SELECT source,reason_code FROM conversation_mode_transitions WHERE conversation_id=$1 ORDER BY created_at DESC,id DESC LIMIT 1`,[j.conversation_id])).rows[0];
      if(last?.source!=='platform_rule'||last.reason_code!=='native_assistant')return false;
      await db.query(`UPDATE conversations SET mode='bot',assigned_agent_user_id=NULL,updated_at=now() WHERE id=$1`,[j.conversation_id]);
      await db.query(`INSERT INTO conversation_mode_transitions(tenant_id,conversation_id,from_mode,to_mode,source,reason_code,agent_user_id)
        VALUES($1,$2,'pending','bot','agent','native_assistant_retry',$3)`,[j.tenant_id,j.conversation_id,input.actorUserId]);
    }
    await db.query("UPDATE native_assistant_attempts SET state='abandoned' WHERE job_id=$1 AND attempt_no=$2",[j.id,j.attempt_no]);
    await db.query(`UPDATE native_assistant_jobs SET state='queued',attempt_no=attempt_no+1,dispatch_attempts=0,generation_claimed_at=NULL,execution_id=NULL,
      result_hash=NULL,response_text=NULL,tool_calls=0,lease_token=NULL,lease_until=NULL,expires_at=now()+interval '15 minutes',available_at=now(),failure_code=NULL,updated_at=now() WHERE id=$1`,[j.id]);
    await db.query("INSERT INTO native_assistant_attempts(job_id,attempt_no,expires_at) VALUES($1,$2,now()+interval '15 minutes')",[j.id,j.attempt_no+1]);
    await nativeAssistantEvent(db,{id:j.id,attempt_no:j.attempt_no+1},'operator_retry');return true;
  });
}
export async function listNativeAssistantJobs(tenantId:string,clientId:string,accountId:string){
  return (await query<Pick<NativeAssistantJobRow,'id'|'state'|'failure_code'|'attempt_no'|'created_at'|'updated_at'>>(`SELECT id,state,failure_code,attempt_no,created_at,updated_at FROM native_assistant_jobs WHERE tenant_id=$1 AND client_id=$2 AND channel_account_id=$3 ORDER BY created_at DESC,id DESC LIMIT 30`,[tenantId,clientId,accountId])).rows;
}
