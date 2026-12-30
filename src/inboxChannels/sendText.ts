import { createHmac } from 'node:crypto';
import {noteCoexistenceSendFailure} from '../connections/coexistenceHealth.js';
import { query } from '../db/client.js';
import { getConversationChannel,getConversationRecipient } from '../db/repositories/inboxChannels.js';
import { getChannelCredentials } from './credentials.js';
import { readMetaConfiguration } from './meta.js';
import { channelSendPolicy } from './policy.js';
import { STAGING_BLOCKED_CODE, STAGING_BLOCKED_MESSAGE, checkEgress, engineRecipientAllowed, fetchForWhatsappConnection, isEgressBlockedError } from '../egress.js';
import { paceWhatsappSend } from '../connections/sendPace.js';
import { META_BSUID_UNSUPPORTED, metaRecipient, recipientFields } from './recipient.js';

export type ChannelTextResult=
  |{kind:'sent';externalId:string}
  |{kind:'rejected';code:string;error:string;metaCode?:number|null}
  |{kind:'unknown';error:string};
/** ONE official send attempt. The caller claims/persists the message before calling.
 * Meta has no general idempotent POST guarantee: opaque callback data is correlation only. */
/** `fetcher` is a test seam; leave it out in production so the connection door uses the unguarded fetch
 * (the staging guard wraps globalThis.fetch and would refuse graph.facebook.com). */
export async function sendChannelText(input:{tenantId:string;clientId:string;conversationId:string;channelAccountId:string;messageId:string;text:string},fetcher?:typeof fetch):Promise<ChannelTextResult>{
  const reject=(code:string,error:string):ChannelTextResult=>({kind:'rejected',code,error});
  if(!input.text.trim()||input.text.length>4096)return reject('invalid_text','El mensaje debe tener entre 1 y 4096 caracteres.');
  const [channel,recipient,credentials]=await Promise.all([
    getConversationChannel(input.tenantId,input.clientId,input.conversationId),
    getConversationRecipient(input.tenantId,input.clientId,input.conversationId,input.channelAccountId),
    getChannelCredentials(input.tenantId,input.clientId,input.channelAccountId),
  ]);
  if(!channel||channel.accountId!==input.channelAccountId||channel.transport!=='meta'||channel.kind!=='whatsapp'||!credentials||!recipient||!metaRecipient(recipient)){
    return reject('channel_unavailable','La cuenta o el destinatario no están verificados para este hilo. Tu borrador se conserva.');
  }
  const message=await query<{last_user_message_at:Date|null}>(`SELECT c.last_user_message_at
    FROM handoff_messages m JOIN conversations c ON c.id=m.conversation_id AND c.tenant_id=m.tenant_id
    JOIN inbox_channel_conversations cc ON cc.conversation_id=c.id AND cc.tenant_id=c.tenant_id
    JOIN inbox_channel_accounts a ON a.id=cc.account_id AND a.tenant_id=cc.tenant_id AND a.client_id=cc.client_id
    JOIN client_modules cm ON cm.tenant_id=cc.tenant_id AND cm.client_id=cc.client_id AND cm.module_key='inbox' AND cm.enabled
    WHERE m.tenant_id=$1 AND cc.client_id=$2 AND c.id=$3 AND cc.account_id=$4 AND m.id=$5
      AND m.status='sending' AND m.sender='human_agent' AND m.text=$6 AND c.mode='human' AND a.state='connected'`,
    [input.tenantId,input.clientId,input.conversationId,input.channelAccountId,input.messageId,input.text]);
  if(!message.rows[0])return reject('message_unavailable','El mensaje ya no está preparado para este hilo o la cuenta cambió. Actualiza antes de intentar enviarlo.');
  const policy=channelSendPolicy({channel,lastCustomerMessageAt:message.rows[0].last_user_message_at});
  if(!policy.allowed)return reject(policy.code,policy.reason!);
  const config=readMetaConfiguration();
  if(!config)return reject('channel_unavailable','La conexión oficial con Meta no está habilitada.');
  // saas-4A: the person's reply leaves through the WhatsApp connection's own door, like the engine's reply.
  // In staging that means only STAGING_META_PHONE_ALLOW connections and STAGING_ENGINE_RECIPIENT_ALLOW
  // test phones; outside staging it is the same Graph call as before.
  await paceWhatsappSend(credentials.phoneNumberId); // saas-ES 3d: under 20 messages per second per number
  const result=await sendOfficialMetaText({credentials,recipient,messageId:input.messageId,text:input.text,appSecret:config.appSecret,via:'whatsapp_connection'},fetcher);
  // saas-ES 3b: a coexistence number whose send failed because it is disconnected counts at once.
  if(result.kind==='rejected')await noteCoexistenceSendFailure({tenantId:input.tenantId,clientId:input.clientId,accountId:input.channelAccountId,metaCode:result.metaCode??null});
  if(result.kind==='rejected'&&result.code==='authorization_revoked'){
    await query(`UPDATE inbox_channel_accounts SET state='attention',issue='Meta revocó o venció la autorización. Vuelve a conectar la cuenta.',updated_at=now()
      WHERE tenant_id=$1 AND client_id=$2 AND id=$3 AND state='connected'`,[input.tenantId,input.clientId,input.channelAccountId]);
  }
  return result;
}
/** saas-3.4c: the Graph «send text» body, shared by the Inbox send and the engine's reply.
 * saas-B: a phone goes in `to`, a BSUID in `recipient` (src/inboxChannels/recipient.ts). An address
 * that is neither is a programming error — every caller checked it with metaRecipient first. */
export function metaTextBody(recipient:string,text:string,messageId:string):string{
  const r=metaRecipient(recipient);
  if(!r)throw new Error('metaTextBody: the recipient is neither a phone nor a BSUID');
  return JSON.stringify({messaging_product:'whatsapp',recipient_type:'individual',...recipientFields(r),type:'text',text:{body:text},biz_opaque_callback_data:messageId});
}
/** saas-3.4c: what one Graph «send text» answer proves (shared by both senders). */
export async function readMetaTextResponse(response:Response):Promise<ChannelTextResult>{
  const reject=(code:string,error:string):ChannelTextResult=>({kind:'rejected',code,error});
  let body:Record<string,unknown>={};
  try{body=await response.json() as Record<string,unknown>;}catch{/* A malformed success has unknown outcome. */}
  const list=Array.isArray(body?.messages)?body.messages:[];
  const id=list[0]&&typeof list[0]==='object'?(list[0] as Record<string,unknown>).id:null;
  if(response.ok&&typeof id==='string'&&id.length>0&&id.length<=240)return {kind:'sent',externalId:id};
  const providerError=body?.error&&typeof body.error==='object'?body.error as Record<string,unknown>:null;
  // Only an explicit Graph client rejection proves this attempt was not accepted.
  if(response.status>=400&&response.status<500&&response.status!==408&&providerError){
    const code=typeof providerError.code==='number'?providerError.code:null;
    // saas-B: Meta refuses this message type for a customer known only by a BSUID.
    if(code===META_BSUID_UNSUPPORTED)return reject('recipient_unsupported','Meta no admite este tipo de mensaje para un cliente sin número (BSUID).');
    return {kind:'rejected',code:code===190?'authorization_revoked':code===131047?'window_closed':'meta_rejected',error:code===131047?'Meta indica que la ventana está cerrada. Usa una plantilla aprobada.':'Meta rechazó el mensaje. Tu texto se conserva; revisa la conexión antes de volver a enviarlo.',metaCode:code};
  }
  return {kind:'unknown',error:'No pudimos confirmar si Meta recibió el mensaje. Revisa el hilo antes de enviarlo otra vez para evitar duplicados.'};
}
/** Transport only. Callers must persist their one-shot send claim and enforce their own actor policy.
 * No retry: an interrupted HTTP call may already have been accepted by Meta. */
/** `via`: absent = the general staging kill switch (blocked in staging; the native assistant's send).
 * 'whatsapp_connection' = the connection's door (src/egress.ts fetchForWhatsappConnection) plus the
 * test-recipient list, the same rule as the engine's reply (saas-4A, the Inbox's human reply). */
export async function sendOfficialMetaText(input:{credentials:{graphVersion:string;phoneNumberId:string;accessToken:string};recipient:string;messageId:string;text:string;appSecret:string;via?:'whatsapp_connection'},fetcher?:typeof fetch,env:NodeJS.ProcessEnv=process.env):Promise<ChannelTextResult>{
  const {credentials,recipient}=input;
  const reject=(code:string,error:string):ChannelTextResult=>({kind:'rejected',code,error});
  const door=input.via==='whatsapp_connection';
  try{
    const url=new URL(`https://graph.facebook.com/${credentials.graphVersion}/${credentials.phoneNumberId}/messages`);
    // Staging: a definite "not sent" before any call — never reaches a real customer.
    if(door?!engineRecipientAllowed(recipient,env):!checkEgress(url,'meta_send_text',{method:'POST'}))return reject(STAGING_BLOCKED_CODE,STAGING_BLOCKED_MESSAGE);
    url.searchParams.set('appsecret_proof',createHmac('sha256',input.appSecret).update(credentials.accessToken).digest('hex'));
    const init:RequestInit={method:'POST',headers:{Authorization:`Bearer ${credentials.accessToken}`,'Content-Type':'application/json'},
      body:metaTextBody(recipient,input.text,input.messageId),redirect:'error',signal:AbortSignal.timeout(15_000)};
    let response:Response;
    try{
      response=door?await fetchForWhatsappConnection(url,init,credentials.phoneNumberId,fetcher,env):await (fetcher??fetch)(url,init);
    }catch(err){
      // The door refused before any request (a connection not allowed in staging): definitely not sent.
      if(isEgressBlockedError(err))return reject(STAGING_BLOCKED_CODE,STAGING_BLOCKED_MESSAGE);
      throw err;
    }
    return await readMetaTextResponse(response);
  }catch{
    return {kind:'unknown',error:'Se perdió la conexión al enviar. El resultado es desconocido; revisa el hilo antes de enviar otra vez para evitar duplicados.'};
  }
}
