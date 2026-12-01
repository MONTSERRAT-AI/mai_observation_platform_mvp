import type { PoolClient } from 'pg';
import { query, withTransaction } from '../db/client.js';
import { encrypt, decrypt } from '../crypto.js';
import { associateChannelConversation, type ChannelAccountRow } from '../db/repositories/inboxChannels.js';
import { resolveContactByIdentity } from '../db/repositories/contactIdentities.js';
import { stampConversationOwner } from '../conversations/owner.js';
import { isInboxEnabledForUpdate } from '../db/repositories/clientModules.js';
import { isBsuid } from '../scheduling/phone.js';
import { metaObject as obj, metaList as list, type MetaCoexistenceEvent } from './coexistenceWebhook.js';
import {takeCoexistenceBatch} from './coexistenceBatch.js';

const identity=(v:unknown):string|null=>typeof v==='string'&&(/^\+?[1-9]\d{6,14}$/.test(v)||isBsuid(v))?v.replace(/^\+/,''):null;
const eventDate=(v:unknown,fallback:Date):Date=>{
  const d=new Date(Number(v)*1000);
  return Number.isFinite(d.getTime())&&d.getTime()<=Date.now()+60_000?d:fallback;
};
const recipient=(m:Record<string,unknown>)=>identity(m.to)??identity(m.to_user_id);
async function conversation(db:PoolClient,account:ChannelAccountRow,address:string,human:boolean,name?:string):Promise<string>{
  const contact=await resolveContactByIdentity({tenantId:account.tenant_id,clientId:account.client_id,channel:'whatsapp',channelUserId:address,
    phone:/^\d+$/.test(address)?`+${address}`:null,name},db);
  const c=(await db.query<{id:string;mode:string;client_id:string|null}>(`INSERT INTO conversations(tenant_id,n8n_workflow_id,conversation_ref,mode,contact_id)
    VALUES($1,$2,$3,$4,$5) ON CONFLICT(tenant_id,n8n_workflow_id,conversation_ref)
    DO UPDATE SET contact_id=COALESCE(conversations.contact_id,EXCLUDED.contact_id) RETURNING id,mode,client_id`,
    [account.tenant_id,`inbox-channel:${account.id}`,address,human?'human':'pending',contact.contact.id])).rows[0];
  if(!await associateChannelConversation(db,{tenantId:account.tenant_id,clientId:account.client_id,accountId:account.id,conversationId:c.id,recipientAddress:address}))throw new Error('Sync scope mismatch');
  // saas-2.2: the creator stamps the owner columns once the native link exists (fail-safe, SAVEPOINT).
  if(c.client_id===null)await stampConversationOwner(account.tenant_id,c.id,db);
  if(human&&c.mode!=='human'){
    await db.query(`UPDATE conversations SET mode='human',assigned_agent_user_id=NULL,updated_at=now() WHERE tenant_id=$1 AND id=$2`,[account.tenant_id,c.id]);
    await db.query(`INSERT INTO conversation_mode_transitions(tenant_id,conversation_id,from_mode,to_mode,source,reason_code,detail)
      VALUES($1,$2,$3,'human','platform_rule','whatsapp_app_echo','La atención continuó desde WhatsApp Business del celular.')`,[account.tenant_id,c.id,c.mode]);
  }
  return c.id;
}
async function pauseForManual(db:PoolClient,account:ChannelAccountRow,address:string){
  const id=await conversation(db,account,address,false);
  const c=(await db.query<{mode:string}>(`SELECT mode FROM conversations WHERE tenant_id=$1 AND id=$2 FOR UPDATE`,[account.tenant_id,id])).rows[0];
  if(c.mode==='bot'){
    await db.query(`UPDATE conversations SET mode='pending',assigned_agent_user_id=NULL,updated_at=now() WHERE tenant_id=$1 AND id=$2`,[account.tenant_id,id]);
    await db.query(`INSERT INTO conversation_mode_transitions(tenant_id,conversation_id,from_mode,to_mode,source,reason_code,detail)
      VALUES($1,$2,'bot','pending','platform_rule','meta_manual_review','La identidad o una actualización del mensaje necesita revisión manual.')`,[account.tenant_id,id]);
  }
}
/** Authenticated receiver only. Durable encrypted capture precedes ACK; lifecycle and human takeover
 * are immediate so a delayed import cannot leave an automated send authorized. */
export async function ingestMetaCoexistenceEvent(event:MetaCoexistenceEvent):Promise<'processed'|'duplicate'|'ignored'>{
  return withTransaction(async db=>{
    const accounts=(await db.query<ChannelAccountRow>(`SELECT * FROM inbox_channel_accounts WHERE kind='whatsapp' AND transport='meta'
      AND waba_id=$1 AND ($2::text IS NULL OR external_account_id=$2) AND last_verified_at IS NOT NULL
      AND state IN ('connected','verification_pending','attention') FOR UPDATE`,[event.wabaId,event.phoneNumberId])).rows;
    if(!accounts.length)return 'ignored';
    let inserted=false;
    for(const account of accounts){
      if(!await isInboxEnabledForUpdate(db,account.tenant_id,account.client_id))continue;
      if(event.field==='account_update'&&typeof event.value.phone_number==='string'){
        const phone=event.value.phone_number.replace(/[+\s()-]/g,'');
        if(!/^[1-9]\d{6,14}$/.test(phone)||phone!==account.address?.replace(/^\+/,''))continue;
      }
      // Sync data is accepted only for a verified coexistence authorization, never arbitrary accounts.
      if(['history','smb_app_state_sync','smb_message_echoes'].includes(event.field)&&!(await db.query('SELECT account_id FROM inbox_channel_coexistence WHERE account_id=$1',[account.id])).rowCount)continue;
      const claim=await db.query(`INSERT INTO inbox_channel_sync_events(account_id,tenant_id,client_id,event_key,field,payload_encrypted,occurred_at)
        VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(account_id,event_key) DO NOTHING RETURNING id`,
        [account.id,account.tenant_id,account.client_id,event.key,event.field,encrypt(JSON.stringify({version:1,payload:event.value,processed:0})),event.occurredAt]);
      if(!claim.rowCount)continue;
      inserted=true;
      if(event.field==='account_update'){
        const name=String(event.value.event??'');
        const current=event.occurredAt.getTime()>=Math.floor(account.last_verified_at!.getTime()/1000)*1000;
        if(current&&['PARTNER_REMOVED','ACCOUNT_OFFBOARDED','ACCOUNT_DELETED','ACCOUNT_DISABLED'].includes(name)){
          await db.query(`UPDATE inbox_channel_accounts SET state='disconnected',disconnected_at=now(),access_token_encrypted=NULL,
            registration_pin_encrypted=NULL,catalog_authorized_at=NULL,issue='Meta informó que la autorización de esta cuenta se retiró. El historial se conserva; vuelve a autorizar para enviar.',updated_at=now() WHERE id=$1`,[account.id]);
        }else if(current&&(['ACCOUNT_VIOLATION','ACCOUNT_RESTRICTION','ACCOUNT_RESTRICTED'].includes(name)||name==='DISABLED_UPDATE'&&['DISABLE','SCHEDULE_FOR_DISABLE'].includes(String(obj(event.value.ban_info).waba_ban_state)))){
          await db.query(`UPDATE inbox_channel_accounts SET state='attention',issue='Meta informó un cambio que requiere revisar la cuenta. El envío queda pausado hasta comprobar sus permisos y estado.',updated_at=now() WHERE id=$1`,[account.id]);
        }
        await db.query(`UPDATE inbox_channel_sync_events SET state='done',payload_encrypted=NULL,processed_at=now() WHERE id=$1`,[claim.rows[0].id]);
      }
      if(event.field==='smb_message_echoes'){
        for(const raw of list(event.value.message_echoes)){
          const address=recipient(obj(raw));
          if(address)await conversation(db,account,address,true);
        }
      }
      if(event.field==='unsupported_message'||event.field==='message_update'){
        for(const raw of list(event.value.messages)){
          const message=obj(raw),address=identity(message.from)??identity(message.from_user_id);
          if(address)await pauseForManual(db,account,address);
        }
        if(event.field==='unsupported_message')await db.query(`UPDATE inbox_channel_accounts SET issue='Se recibió un mensaje cuya identidad no permite responder con este piloto de texto. Revisa la conversación manualmente desde WhatsApp Business; no se activó el asistente.',updated_at=now() WHERE id=$1`,[account.id]);
      }
    }
    return inserted?'processed':'duplicate';
  });
}
async function importMessage(db:PoolClient,account:ChannelAccountRow,message:Record<string,unknown>,address:string,fallback:Date,source:'history'|'app_echo'|'unsupported_message',name?:string){
  if(typeof message.id!=='string'||!message.id||message.id.length>240)return;
  const outgoing=source==='app_echo'||recipient(message)===address||identity(message.from)===account.address?.replace(/^\+/, '');
  const c=await conversation(db,account,address,source==='app_echo',name),type=typeof message.type==='string'?message.type.slice(0,30):'unsupported';
  const body=obj(message[type]);
  const text=type==='text'&&typeof body.body==='string'?body.body.slice(0,16_000):typeof body.caption==='string'?body.caption.slice(0,16_000):'[Mensaje no textual importado de WhatsApp Business]';
  const at=eventDate(message.timestamp,fallback);
  await db.query(`INSERT INTO handoff_messages(tenant_id,conversation_id,sender,text,content_type,external_message_id,status,occurred_at,metadata)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb) ON CONFLICT(conversation_id,external_message_id) WHERE external_message_id IS NOT NULL DO NOTHING`,
    [account.tenant_id,c,outgoing?'human_agent':'user',text,type,message.id,outgoing?'sent':'received',at,
      JSON.stringify({provider:'meta',channel_account_id:account.id,source,imported:true,history_status:obj(message.history_context).status??null,identity_supported:/^\d+$/.test(address)})]);
  // Deliberately no last_user_message_at, webhook_verified_at, bot jobs or contact message counters.
  await db.query(`UPDATE conversations SET last_message_at=GREATEST(last_message_at,$3),updated_at=now() WHERE tenant_id=$1 AND id=$2`,[account.tenant_id,c,at]);
}
interface SyncRow {id:string;account_id:string;tenant_id:string;client_id:string;field:MetaCoexistenceEvent['field'];payload_encrypted:string;occurred_at:Date;attempts:number}
async function applySync(db:PoolClient,row:SyncRow,value:Record<string,unknown>,hasRemaining=false){
  const account=(await db.query<ChannelAccountRow>(`SELECT * FROM inbox_channel_accounts WHERE id=$1 AND tenant_id=$2 AND client_id=$3 FOR UPDATE`,[row.account_id,row.tenant_id,row.client_id])).rows[0];
  if(!account)return;
  let unsupported=0;
  if(row.field==='smb_app_state_sync'){
    for(const raw of list(value.state_sync)){
      const item=obj(raw),contact=obj(item.contact),address=identity(contact.phone_number)??identity(contact.user_id);
      if(item.type!=='contact'||!address||!['add','remove'].includes(String(item.action))){unsupported++;continue;}
      const at=eventDate(obj(item.metadata).timestamp,row.occurred_at);
      const accepted=await db.query(`INSERT INTO inbox_channel_app_contacts(account_id,tenant_id,client_id,identity,active,occurred_at)
        VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(account_id,identity) DO UPDATE SET active=EXCLUDED.active,occurred_at=EXCLUDED.occurred_at
        WHERE inbox_channel_app_contacts.occurred_at<=EXCLUDED.occurred_at RETURNING identity`,[account.id,account.tenant_id,account.client_id,address,item.action==='add',at]);
      if(item.action==='add'&&accepted.rowCount)await resolveContactByIdentity({tenantId:account.tenant_id,clientId:account.client_id,channel:'whatsapp',channelUserId:address,
        phone:/^\d+$/.test(address)?`+${address}`:null,name:typeof contact.full_name==='string'?contact.full_name.slice(0,160):typeof contact.first_name==='string'?contact.first_name.slice(0,160):null},db);
    }
    // Meta does not publish a contacts completion marker. A received chunk is not universal completion.
    await db.query(`UPDATE inbox_channel_coexistence SET contacts_state='receiving',updated_at=now() WHERE account_id=$1`,[account.id]);
  }else if(row.field==='history'){
    const state=(await db.query<{history_state:string}>(`SELECT history_state FROM inbox_channel_coexistence WHERE account_id=$1`,[account.id])).rows[0];
    if(state?.history_state==='not_authorized')return;
    let progress=0,denied=false;
    const globalDenied=list(value.errors).some(e=>obj(e).code===2593109);
    for(const raw of list(value.history)){
      const chunk=obj(raw),metadata=obj(chunk.metadata);
      const chunkDenied=list(chunk.errors).some(e=>obj(e).code===2593109);
      if(chunkDenied||globalDenied){denied=true;continue;}
      if(typeof metadata.progress==='number'&&Number.isInteger(metadata.progress))progress=Math.max(progress,Math.min(100,Math.max(0,metadata.progress)));
      for(const rawThread of list(chunk.threads)){
        const thread=obj(rawThread),context=obj(thread.context),address=identity(context.wa_id)??identity(thread.id)??identity(context.user_id);
        if(!address){unsupported+=list(thread.messages).length||1;continue;}
        for(const rawMessage of list(thread.messages))await importMessage(db,account,obj(rawMessage),address,row.occurred_at,'history');
      }
    }
    // Supplementary media asset callbacks are retained as diagnostics; no media fetching or synthetic AI question.
    unsupported+=list(value.messages).length;
    if(list(value.errors).some(e=>obj(e).code===2593109))denied=true;
    await db.query(`UPDATE inbox_channel_coexistence SET history_progress=GREATEST(history_progress,$2),
      history_state=CASE WHEN $3 THEN 'not_authorized' WHEN history_state='not_authorized' THEN history_state
        WHEN GREATEST(history_progress,$2)=100 AND NOT $5 AND NOT EXISTS(SELECT 1 FROM inbox_channel_sync_events pending
          WHERE pending.account_id=$1 AND pending.field='history' AND pending.id<>$4 AND pending.state<>'done') THEN 'complete' ELSE 'receiving' END,
      issue=CASE WHEN $3 THEN 'No se autorizó compartir el historial desde WhatsApp Business. Los mensajes nuevos siguen separados del historial importado.' ELSE issue END,updated_at=now() WHERE account_id=$1`,[account.id,progress,denied,row.id,hasRemaining]);
  }else if(row.field==='smb_message_echoes'){
    for(const raw of list(value.message_echoes)){
      const message=obj(raw),address=recipient(message);
      if(!address){unsupported++;continue;}
      await importMessage(db,account,message,address,row.occurred_at,'app_echo');
    }
  }else if(row.field==='unsupported_message'){
    for(const raw of list(value.messages)){
      const message=obj(raw),address=identity(message.from)??identity(message.from_user_id);
      if(!address){unsupported++;continue;}
      await importMessage(db,account,message,address,row.occurred_at,'unsupported_message');
    }
  }else if(row.field==='message_update'){
    for(const raw of list(value.messages)){
      const message=obj(raw),address=identity(message.from)??identity(message.from_user_id),update=obj(message[String(message.type)]);
      if(!address||typeof update.original_message_id!=='string'||!update.original_message_id||update.original_message_id.length>240){unsupported++;continue;}
      const c=await conversation(db,account,address,false),revoke=message.type==='revoke',replacement=obj(update.message),body=obj(replacement[String(replacement.type)]);
      const text=revoke?'[Mensaje eliminado en WhatsApp]':typeof body.body==='string'?body.body.slice(0,16_000):typeof body.caption==='string'?body.caption.slice(0,16_000):'[Mensaje editado en WhatsApp]';
      // A placeholder also handles an update delivered before its original message. No stale body is restored.
      await db.query(`INSERT INTO handoff_messages(tenant_id,conversation_id,sender,text,content_type,external_message_id,status,occurred_at,metadata)
        VALUES($1,$2,'user',$3,$4,$5,'received',$6,$7::jsonb)
        ON CONFLICT(conversation_id,external_message_id) WHERE external_message_id IS NOT NULL DO UPDATE
          SET text=EXCLUDED.text,content_type=EXCLUDED.content_type,metadata=COALESCE(handoff_messages.metadata,'{}'::jsonb)||EXCLUDED.metadata
          WHERE COALESCE(handoff_messages.metadata->>'meta_update_at','')<=$8 AND
            (COALESCE(handoff_messages.metadata->>'meta_revoked','false')<>'true' OR $9)`,
        [account.tenant_id,c,text,revoke?'revoked':typeof replacement.type==='string'?replacement.type.slice(0,30):'unsupported',update.original_message_id,row.occurred_at,
          JSON.stringify({provider:'meta',channel_account_id:account.id,source:'message_update',imported:true,meta_update_at:row.occurred_at.toISOString(),meta_revoked:revoke}),row.occurred_at.toISOString(),revoke]);
      await db.query(`INSERT INTO handoff_messages(tenant_id,conversation_id,sender,text,content_type,external_message_id,status,occurred_at,metadata)
        VALUES($1,$2,'user',$3,$4,$5,'received',$6,$7::jsonb) ON CONFLICT(conversation_id,external_message_id) WHERE external_message_id IS NOT NULL DO NOTHING`,
        [account.tenant_id,c,revoke?'[El cliente eliminó un mensaje en WhatsApp]':'[El cliente editó un mensaje en WhatsApp]',String(message.type),message.id,row.occurred_at,
          JSON.stringify({provider:'meta',channel_account_id:account.id,source:'message_update',original_message_id:update.original_message_id,imported:true})]);
      await db.query(`UPDATE conversations SET last_message_at=GREATEST(last_message_at,$3),updated_at=now() WHERE tenant_id=$1 AND id=$2`,[account.tenant_id,c,row.occurred_at]);
    }
  }
  if(unsupported){
    await db.query(`UPDATE inbox_channel_coexistence SET issue='Meta compartió elementos o identidades que este piloto de texto no puede importar por completo. La agencia puede revisar la cobertura; no se creó una respuesta automática.',updated_at=now() WHERE account_id=$1`,[account.id]);
    await db.query(`UPDATE inbox_channel_accounts SET issue='Se recibieron elementos o identidades que requieren revisión manual. El piloto de texto no generó una respuesta automática.',updated_at=now() WHERE id=$1`,[account.id]);
  }
}
/** Bounded worker, recoverable leases, transactional imports, account isolation and finite retries. */
export async function processPendingCoexistenceEvents(limit=20):Promise<number>{
  let processed=0;
  for(let n=0;n<Math.min(100,Math.max(0,limit));n++){
    const row=await withTransaction(async db=>(await db.query<SyncRow>(`UPDATE inbox_channel_sync_events SET state='processing',attempts=attempts+1,lease_until=now()+interval '2 minutes'
      WHERE id=(SELECT id FROM inbox_channel_sync_events WHERE (state='pending' AND available_at<=now() OR state='processing' AND lease_until<now()) AND attempts<5
        ORDER BY available_at,created_at FOR UPDATE SKIP LOCKED LIMIT 1) RETURNING *`)).rows[0]);
    if(!row)break;
    try{
      await withTransaction(async db=>{
        // Claim transaction is over. Import ordering matches live ingress: account before queue row.
        await db.query(`SELECT id FROM inbox_channel_accounts WHERE id=$1 AND tenant_id=$2 AND client_id=$3 FOR UPDATE`,[row.account_id,row.tenant_id,row.client_id]);
        const locked=(await db.query<SyncRow>(`SELECT * FROM inbox_channel_sync_events WHERE id=$1 AND state='processing' AND attempts=$2 FOR UPDATE`,[row.id,row.attempts])).rows[0];
        if(!locked)return;
        const stored=obj(JSON.parse(decrypt(locked.payload_encrypted))),value=stored.version===1?obj(stored.payload):stored;
        const batch=takeCoexistenceBatch(locked.field,value);
        await applySync(db,locked,batch.batch,!!batch.remaining);
        if(batch.remaining)await db.query(`UPDATE inbox_channel_sync_events SET state='pending',attempts=0,payload_encrypted=$2,available_at=now(),lease_until=NULL,issue=NULL WHERE id=$1`,
          [row.id,encrypt(JSON.stringify({version:1,payload:batch.remaining,processed:(typeof stored.processed==='number'?stored.processed:0)+batch.count}))]);
        else await db.query(`UPDATE inbox_channel_sync_events SET state='done',payload_encrypted=NULL,processed_at=now(),lease_until=NULL,issue=NULL WHERE id=$1`,[row.id]);
      });
      processed++;
    }catch{
      await query(`UPDATE inbox_channel_sync_events SET state=CASE WHEN attempts>=5 THEN 'error' ELSE 'pending' END,
        available_at=now()+make_interval(secs=>LEAST(3600,30*power(2,attempts)::int)),lease_until=NULL,
        issue='No se pudo procesar este bloque de sincronización. Se conservó cifrado para revisión.' WHERE id=$1 AND attempts=$2`,[row.id,row.attempts]);
      if(row.attempts>=5){
        await query(`UPDATE inbox_channel_coexistence SET
          history_state=CASE WHEN $2='history' THEN 'error' ELSE history_state END,
          contacts_state=CASE WHEN $2='smb_app_state_sync' THEN 'error' ELSE contacts_state END,
          issue='Un bloque compartido por Meta no se pudo importar después de varios intentos. La agencia debe revisar la cobertura.',updated_at=now() WHERE account_id=$1`,[row.account_id,row.field]);
        await query(`UPDATE inbox_channel_accounts SET issue='No se pudo completar una importación de Meta. El historial previo se conserva; la agencia debe revisar la cobertura.',updated_at=now() WHERE id=$1`,[row.account_id]);
      }
    }
  }
  // A crash during the final lease must be visible instead of staying "processing" forever.
  await query(`UPDATE inbox_channel_sync_events SET state='error',lease_until=NULL,issue='Se agotaron los intentos de importación; la agencia debe revisar este bloque.' WHERE state='processing' AND lease_until<now() AND attempts>=5`);
  await query(`UPDATE inbox_channel_coexistence SET
    contacts_state=CASE WHEN contacts_state='requesting' THEN 'unknown' ELSE contacts_state END,
    history_state=CASE WHEN history_state='requesting' THEN 'unknown' ELSE history_state END,
    issue='No se confirmó el resultado de una solicitud de sincronización interrumpida. La agencia debe conciliar con Meta; no se repitió.',updated_at=now()
    WHERE updated_at<now()-interval '2 minutes' AND (contacts_state='requesting' OR history_state='requesting')`);
  // Failed private payloads have a bounded retention; event hashes and diagnostics remain for dedup.
  await query(`UPDATE inbox_channel_sync_events SET payload_encrypted=NULL WHERE state='error' AND created_at<now()-interval '30 days' AND payload_encrypted IS NOT NULL`);
  return processed;
}
