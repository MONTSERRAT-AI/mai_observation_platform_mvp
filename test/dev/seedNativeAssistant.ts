/** Visual-only fixtures. Requires the isolated cluster created by scripts/local-ui.py.
 * No provider request, token authorization, assistant activation or outbound message occurs. */
import {readFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {query,pool} from '../../src/db/client.js';
import {recordNativeAssistantAiUsage,recordNativeAssistantDeliveryUsage,recordNativeAssistantExecutionUsage} from '../../src/db/repositories/nativeAssistantUsage.js';
import type {NativeUsageIdentity} from '../../src/analytics/nativeAssistantCosts.js';
const url=new URL(process.env.DATABASE_URL!);
if(url.hostname!=='127.0.0.1'||!url.pathname.startsWith('/montserrat_ui_'))throw new Error('Disposable local UI database required');
const directory=(await query<{data_directory:string}>('show data_directory')).rows[0].data_directory;
if(!directory.startsWith('/private/tmp/montserrat-local-ui-'))throw new Error('Unexpected cluster');
const entry=JSON.parse(readFileSync(process.argv[2],'utf8')) as {tenantId:string;clientId:string};
const account=(await query<{id:string}>(`SELECT id FROM inbox_channel_accounts WHERE tenant_id=$1 AND client_id=$2 AND external_account_id='local-not-a-meta-phone'`,[entry.tenantId,entry.clientId])).rows[0];
if(!account||!(await query(`SELECT id FROM "user" WHERE email='demo@montserrat.test'`)).rowCount)throw new Error('Local synthetic app must be seeded first');
if((await query('SELECT channel_account_id FROM native_assistant_accounts WHERE channel_account_id=$1',[account.id])).rowCount)throw new Error('Already seeded');
const actor=(await query<{id:string}>(`SELECT id FROM "user" WHERE email='demo@montserrat.test'`)).rows[0].id;
await query(`UPDATE clients SET name='MAI Piloto · Prueba local' WHERE tenant_id=$1 AND id=$2`,[entry.tenantId,entry.clientId]);
await query(`UPDATE sites SET name='MAI Piloto · Sede de prueba' WHERE tenant_id=$1 AND client_id=$2`,[entry.tenantId,entry.clientId]);
await query(`INSERT INTO native_assistant_accounts(channel_account_id,tenant_id,client_id,pilot_approved,enabled,approved_by,approved_at,allowed_recipients)
  VALUES($1,$2,$3,true,false,$4,now(),ARRAY['573009990000'])`,[account.id,entry.tenantId,entry.clientId,actor]);
await query(`INSERT INTO inbox_channel_coexistence(account_id,tenant_id,client_id,contacts_state,history_state,history_progress,issue)
  VALUES($1,$2,$3,'receiving','receiving',40,'Datos sintéticos de revisión visual; sincronización real de Meta pendiente.')`,[account.id,entry.tenantId,entry.clientId]);
for(const [index,state,code] of [[0,'failed','engine_failed'],[1,'send_unknown','send_outcome_unknown'],[2,'sent',null]] as const){
  const recipient=`57300999800${index}`;
  const conversation=(await query<{id:string}>(`INSERT INTO conversations(tenant_id,n8n_workflow_id,conversation_ref,mode,last_user_message_at,last_message_at)
    VALUES($1,$2,$3,'pending',now()-interval '5 minutes',now()) RETURNING id`,[entry.tenantId,`inbox-channel:${account.id}`,recipient])).rows[0].id;
  await query(`INSERT INTO inbox_channel_conversations(tenant_id,client_id,account_id,conversation_id,recipient_address) VALUES($1,$2,$3,$4,$5)`,[entry.tenantId,entry.clientId,account.id,conversation,recipient]);
  const inbound=(await query<{id:string}>(`INSERT INTO handoff_messages(tenant_id,conversation_id,sender,text,status,occurred_at) VALUES($1,$2,'user','Consulta sintética de disponibilidad','received',now()-interval '5 minutes') RETURNING id`,[entry.tenantId,conversation])).rows[0].id;
  const execution=`visual-qa-${index}`;
  const job=(await query<{id:string}>(`INSERT INTO native_assistant_jobs(tenant_id,client_id,channel_account_id,conversation_id,inbound_message_id,assistant_version,account_revision,engine_id,state,failure_code,model,max_output_tokens,max_input_bytes,max_reply_chars,expires_at,execution_id)
    VALUES($1,$2,$3,$4,$5,'visual-qa-v1',1,'visual-qa-engine',$6,$7,'gpt-5.6-terra',400,16384,1500,now()+interval '15 minutes',$8) RETURNING id`,[entry.tenantId,entry.clientId,account.id,conversation,inbound,state,code,execution])).rows[0].id;
  await query(`INSERT INTO native_assistant_attempts(job_id,attempt_no,expires_at,execution_id,state) VALUES($1,1,now()+interval '15 minutes',$2,'completed')`,[job,execution]);
  await query(`INSERT INTO native_assistant_model_calls(job_id,attempt_no,call_index,execution_id,quota_day,reserved_tokens) VALUES($1,1,1,$2,(now() AT TIME ZONE 'UTC')::date,16784)`,[job,execution]);
  const identity:NativeUsageIdentity={tenantId:entry.tenantId,clientId:entry.clientId,channelAccountId:account.id,conversationId:conversation,inboundMessageId:inbound,jobId:job,assistantVersion:'visual-qa-v1',attempt:1,engineId:'visual-qa-engine'};
  await recordNativeAssistantAiUsage(identity,{version:1,identity,executionId:execution,provider:'openai',providerRequestId:`fixture-req-${randomUUID()}`,providerResponseId:`fixture-resp-${randomUUID()}`,model:index===0?'modelo-sin-tarifa-de-prueba':'gpt-5.6-terra',inputTokens:1000,outputTokens:200,cacheReadInputTokens:0,reasoningOutputTokens:0,quantitiesSource:'estimate',occurredAt:new Date().toISOString(),callIndex:1,status:'succeeded',serviceTier:'standard'});
  await recordNativeAssistantExecutionUsage(identity,{executionId:execution,kind:'generation',status:index===0?'failed':'succeeded'});
  if(index>0){
    const message=(await query<{id:string}>(`INSERT INTO handoff_messages(tenant_id,conversation_id,sender,text,status,occurred_at,metadata)
      VALUES($1,$2,'bot','Respuesta sintética para revisión visual; no se envió a ningún proveedor.',$3,now(),$4::jsonb) RETURNING id`,[entry.tenantId,conversation,index===1?'failed':'sent',JSON.stringify({native_assistant_job_id:job,channel_account_id:account.id})])).rows[0].id;
    await query(`UPDATE native_assistant_jobs SET outbound_message_id=$2 WHERE id=$1`,[job,message]);
    await recordNativeAssistantDeliveryUsage(identity,{messageId:message,providerMessageId:null,status:index===1?'unknown':'delivered',category:index===2?'service':null,billable:index===2?false:null,pricingSource:index===2?'policy':'unknown'});
  }
}
console.log('Fixtures sintéticas del piloto preparadas; asistente apagado y proveedores sin configurar.');
await pool.end();
