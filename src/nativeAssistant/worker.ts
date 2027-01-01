import { inactiveCloud } from '../n8n/cloud.js';
import {randomUUID} from 'node:crypto';
import {query,withTransaction} from '../db/client.js';
import {logger} from '../logger.js';
import {decrypt} from '../crypto.js';
import {readMetaBaseConfiguration,readMetaConfiguration} from '../inboxChannels/meta.js';
import {sendOfficialMetaText} from '../inboxChannels/sendText.js';
import {processPendingCoexistenceEvents} from '../inboxChannels/coexistenceIngress.js';
import {claimNativeAssistantDispatch,finishNativeAssistantDispatch,getNativeAssistantAttempt,markNativeConversationPending,nativeAssistantEvent,withCurrentNativeJob} from '../db/repositories/nativeAssistant.js';
import {recordNativeAssistantDeliveryUsage,recordNativeAssistantExecutionUsage} from '../db/repositories/nativeAssistantUsage.js';
import {readNativeAssistantConfiguration} from './config.js';
import {issueNativeAssistantToken} from './security.js';
import {identityForJob,type NativeAssistantJobRow} from './types.js';
import {paceWhatsappSend} from '../connections/sendPace.js';

/** Transport retries reuse the same nonce/attempt. n8n must claim before generation. */
export async function dispatchNativeAssistantOnce(fetcher:typeof fetch=fetch):Promise<boolean>{
  const config=readNativeAssistantConfiguration();if(!config)return false;
  const j=await claimNativeAssistantDispatch();if(!j)return false;
  if (await inactiveCloud(j.tenant_id, config.webhookUrl)) {
    await finishNativeAssistantDispatch(j, false);
    return true;
  }
  const payload=await withCurrentNativeJob(identityForJob(j),async(db,current)=>{
    if(current.state!=='dispatching'||current.lease_token!==j.lease_token)return null;
    const a=await getNativeAssistantAttempt(j.id,j.attempt_no);if(!a)return null;
    const text=(await db.query<{text:string}>('SELECT text FROM handoff_messages WHERE id=$1 AND tenant_id=$2',[j.inbound_message_id,j.tenant_id])).rows[0]?.text;
    if(!text)return null;
    return {version:1,identity:identityForJob(j),text,token:issueNativeAssistantToken(identityForJob(j),a.nonce,a.expires_at,config.jobSecret)};
  },null);
  if(!payload){await finishNativeAssistantDispatch(j,false);return true;}
  const started=Date.now();let accepted=false;
  try{
    const r=await fetcher(config.webhookUrl,{method:'POST',headers:{'Content-Type':'application/json','X-MAI-Engine-Key':config.webhookSecret},
      body:JSON.stringify(payload),redirect:'error',signal:AbortSignal.timeout(10_000)});
    // An HTTP success is not proof that the workflow claimed or completed the job.
    accepted=r.ok;await r.body?.cancel();
  }catch{/* Never log request, tokens, phone numbers or the raw upstream error. */}
  await finishNativeAssistantDispatch(j,accepted);
  await recordNativeAssistantExecutionUsage(identityForJob(j),{executionId:`dispatch:${j.id}:${j.attempt_no}:${j.dispatch_attempts}`,kind:'dispatch',status:accepted?'succeeded':'unknown',durationMs:Date.now()-started});
  return true;
}

/** First commit the outgoing ID + one-shot claim. A crash after this commit can only
 * become unknown, even if the later transaction/HTTP response is lost. */
export async function sendNativeAssistantReplyOnce(fetcher:typeof fetch=fetch):Promise<boolean>{
  if(!readNativeAssistantConfiguration())return false;
  const candidate=(await query<NativeAssistantJobRow>(`SELECT * FROM native_assistant_jobs WHERE state='result_ready' AND available_at<=now() ORDER BY created_at,id LIMIT 1`)).rows[0];
  if(!candidate)return false;
  const prepared=await withCurrentNativeJob(identityForJob(candidate),async(db,j)=>{
    if(j.state!=='result_ready'||!j.response_text||j.outbound_message_id)return null;
    const id=randomUUID(),lease=randomUUID();
    await db.query(`INSERT INTO handoff_messages(id,tenant_id,conversation_id,sender,text,status,content_type,occurred_at,metadata)
      VALUES($1,$2,$3,'bot',$4,'sending','text',now(),$5::jsonb)`,[id,j.tenant_id,j.conversation_id,j.response_text,JSON.stringify({provider:'meta',channel_account_id:j.channel_account_id,native_assistant_job_id:j.id,native_assistant_attempt:j.attempt_no})]);
    await db.query(`UPDATE native_assistant_jobs SET state='sending',outbound_message_id=$2,lease_token=$3,lease_until=now()+interval '45 seconds',updated_at=now() WHERE id=$1`,[j.id,id,lease]);
    await nativeAssistantEvent(db,j,'send_claimed');return {id,lease};
  },null);
  if(!prepared){
    await query(`UPDATE native_assistant_jobs SET state='cancelled',failure_code='reply_no_longer_current',updated_at=now() WHERE id=$1 AND state='result_ready'`,[candidate.id]);
    return true;
  }
  // Lock account/config/conversation again immediately before the only provider attempt.
  // A human takeover that committed first wins. Once sending has begun, it cannot be recalled.
  const sent=await withCurrentNativeJob(identityForJob(candidate),async(db,j)=>{
    if(j.state!=='sending'||j.lease_token!==prepared.lease||j.outbound_message_id!==prepared.id)return false;
    const a=(await db.query<{external_account_id:string;access_token_encrypted:string;last_verified_at:Date|null;webhook_verified_at:Date|null;recipient_address:string;last_user_message_at:Date|null}>(`SELECT a.external_account_id,a.access_token_encrypted,a.last_verified_at,a.webhook_verified_at,cc.recipient_address,c.last_user_message_at
      FROM inbox_channel_accounts a JOIN inbox_channel_conversations cc ON cc.account_id=a.id JOIN conversations c ON c.id=cc.conversation_id
      WHERE a.id=$1 AND cc.conversation_id=$2`,[j.channel_account_id,j.conversation_id])).rows[0];
    const meta=readMetaConfiguration(),at=a?.last_user_message_at?.getTime();
    if(!meta||!a.last_verified_at||!a.webhook_verified_at||!/^\d+$/.test(a.external_account_id)||! /^[1-9]\d{6,14}$/.test(a.recipient_address)||!at||at>Date.now()||at+86_400_000<=Date.now()){
      await db.query(`UPDATE native_assistant_jobs SET state='failed',failure_code='window_or_channel_unavailable',lease_token=NULL,lease_until=NULL,updated_at=now() WHERE id=$1`,[j.id]);
      await db.query(`UPDATE handoff_messages SET status='failed',failure_code='window_or_channel_unavailable',failure_detail='La cuenta o la ventana de respuesta ya no permiten este envío.' WHERE id=$1`,[prepared.id]);
      await markNativeConversationPending(db,j.tenant_id,j.conversation_id,'window_or_channel_unavailable');return true;
    }
    await paceWhatsappSend(a.external_account_id); // saas-ES 3d: under 20 messages per second per number
    const result=await sendOfficialMetaText({credentials:{phoneNumberId:a.external_account_id,accessToken:decrypt(a.access_token_encrypted),graphVersion:meta.graphVersion},recipient:a.recipient_address,messageId:prepared.id,text:j.response_text!,appSecret:meta.appSecret},fetcher);
    const state=result.kind==='sent'?'sent':result.kind==='unknown'?'send_unknown':'failed';
    await db.query(`UPDATE handoff_messages SET status=$2,external_message_id=$3,failure_code=$4,failure_detail=$5 WHERE id=$1`,[prepared.id,result.kind==='sent'?'sent':'failed',result.kind==='sent'?result.externalId:null,result.kind==='unknown'?'send_outcome_unknown':result.kind==='rejected'?result.code:null,result.kind==='sent'?null:result.error]);
    await db.query(`UPDATE native_assistant_jobs SET state=$2,failure_code=$3,lease_token=NULL,lease_until=NULL,updated_at=now() WHERE id=$1`,[j.id,state,result.kind==='unknown'?'send_outcome_unknown':result.kind==='rejected'?result.code:null]);
    await db.query(`UPDATE conversations SET last_message_at=GREATEST(last_message_at,now()),updated_at=now() WHERE id=$1`,[j.conversation_id]);
    await recordNativeAssistantDeliveryUsage(identityForJob(j),{messageId:prepared.id,providerMessageId:result.kind==='sent'?result.externalId:null,status:result.kind==='sent'?'accepted':result.kind==='unknown'?'unknown':'failed',category:'service',billable:false,pricingSource:'policy'},db);
    if(result.kind==='rejected'&&result.code==='authorization_revoked')await db.query(`UPDATE inbox_channel_accounts SET state='attention',issue='Meta revocó o venció la autorización. Vuelve a conectar la cuenta.',updated_at=now() WHERE id=$1`,[j.channel_account_id]);
    if(result.kind!=='sent')await markNativeConversationPending(db,j.tenant_id,j.conversation_id,result.kind==='unknown'?'send_outcome_unknown':'send_rejected');
    await nativeAssistantEvent(db,j,state);return true;
  },false);
  if(!sent){
    // No provider call occurred: retain the generated text for the operator in the thread.
    await withTransaction(async db=>{
      const changed=await db.query(`UPDATE native_assistant_jobs SET state='cancelled',failure_code='cancelled_before_send',lease_token=NULL,lease_until=NULL,updated_at=now()
        WHERE id=$1 AND state='sending' AND lease_token=$2 RETURNING id`,[candidate.id,prepared.lease]);
      if(changed.rowCount)await db.query(`UPDATE handoff_messages SET status='failed',failure_code='cancelled_before_send',failure_detail='La respuesta se conservó, pero el estado del hilo o del asistente cambió antes del envío.' WHERE id=$1 AND status='sending'`,[prepared.id]);
    });
  }
  return true;
}

/** Durable recovery is deliberately conservative: no automatic regeneration or re-send. */
export async function recoverNativeAssistantJobs():Promise<number>{
  const rows=(await query<NativeAssistantJobRow>(`SELECT * FROM native_assistant_jobs WHERE
    (state='sending' AND lease_until<now()) OR
    (state IN('queued','dispatching','dispatch_unknown','generating','result_ready') AND expires_at<=now()) OR
    (state='dispatch_unknown' AND dispatch_attempts>=3 AND available_at<=now()) ORDER BY created_at LIMIT 20`)).rows;
  let recovered=0;
  for(const snapshot of rows)await withTransaction(async db=>{
    // Same ordering as ingress/takeover, without requiring an enabled/connected account.
    await db.query('SELECT id FROM inbox_channel_accounts WHERE id=$1 FOR UPDATE',[snapshot.channel_account_id]);
    await db.query('SELECT channel_account_id FROM native_assistant_accounts WHERE channel_account_id=$1 FOR UPDATE',[snapshot.channel_account_id]);
    await db.query('SELECT id FROM conversations WHERE id=$1 FOR UPDATE',[snapshot.conversation_id]);
    const j=(await db.query<NativeAssistantJobRow>('SELECT * FROM native_assistant_jobs WHERE id=$1 FOR UPDATE',[snapshot.id])).rows[0];
    if(!j)return;
    const sending=j.state==='sending'&&j.lease_until&&j.lease_until.getTime()<Date.now();
    const due=['queued','dispatching','dispatch_unknown','generating','result_ready'].includes(j.state)&&j.expires_at.getTime()<=Date.now();
    const exhausted=j.state==='dispatch_unknown'&&j.dispatch_attempts>=3&&j.available_at.getTime()<=Date.now();
    if(!sending&&!due&&!exhausted)return;
    const code=sending?'send_outcome_unknown':j.generation_claimed_at?'generation_timeout':'dispatch_exhausted';
    await db.query(`UPDATE native_assistant_jobs SET state=$2,failure_code=$3,lease_token=NULL,lease_until=NULL,updated_at=now() WHERE id=$1`,[j.id,sending?'send_unknown':'attention',code]);
    if(sending&&j.outbound_message_id){
      await db.query(`UPDATE handoff_messages SET status='failed',failure_code='send_outcome_unknown',failure_detail='El proceso se interrumpió. No se puede confirmar el envío; revisa el hilo para evitar duplicados.' WHERE id=$1 AND status='sending'`,[j.outbound_message_id]);
      await recordNativeAssistantDeliveryUsage(identityForJob(j),{messageId:j.outbound_message_id,providerMessageId:null,status:'unknown'},db);
    }
    const newer=await db.query(`SELECT 1 FROM native_assistant_jobs WHERE conversation_id=$1 AND (created_at,id)>($2,$3) LIMIT 1`,[j.conversation_id,j.created_at,j.id]);
    if(!newer.rowCount)await markNativeConversationPending(db,j.tenant_id,j.conversation_id,code);
    await nativeAssistantEvent(db,j,code);recovered++;
  });
  return recovered;
}
let timer:NodeJS.Timeout|null=null,cycle:Promise<void>|null=null;
export async function runNativeAssistantOnce(fetcher:typeof fetch=fetch):Promise<void>{
  // saas-ES: coexistence events (history, contacts, echoes) need only the base Meta variables — the
  // Worker never runs Embedded Signup, so it must not wait for the signup switch (META_CHANNELS_ENABLED).
  if(readMetaBaseConfiguration())await processPendingCoexistenceEvents(20);
  // Recovery continues while paused, so previously claimed sends cannot stay "sending" forever.
  await recoverNativeAssistantJobs();
  if(!readNativeAssistantConfiguration())return;
  await Promise.all([dispatchNativeAssistantOnce(fetcher),dispatchNativeAssistantOnce(fetcher)]);
  await Promise.all([sendNativeAssistantReplyOnce(fetcher),sendNativeAssistantReplyOnce(fetcher)]);
}
export function startNativeAssistant():void{
  if(timer)return;
  const tick=()=>{if(cycle)return;cycle=runNativeAssistantOnce().catch(()=>logger.error({code:'native_assistant_cycle_failed'},'native assistant cycle failed')).finally(()=>{cycle=null;});};
  timer=setInterval(tick,5000);timer.unref();tick();
}
export async function stopNativeAssistant():Promise<void>{if(timer)clearInterval(timer);timer=null;await cycle;}
