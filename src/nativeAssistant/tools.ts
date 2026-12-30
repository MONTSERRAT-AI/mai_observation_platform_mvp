import {query} from '../db/client.js';
import {deletedOnWhatsappSql,latestTextSql} from '../messaging/whatsappUpdateSql.js';
import {listSites,getSiteById} from '../db/repositories/scheduling/sites.js';
import {listBookableServicesForSite} from '../db/repositories/scheduling/services.js';
import {isActiveStaffOfSite} from '../db/repositories/scheduling/staff.js';
import {listExceptions} from '../db/repositories/scheduling/exceptions.js';
import {loadAvailability} from '../db/repositories/scheduling/availabilityData.js';
import {addDays,localMinuteToUtc} from '../scheduling/series.js';
import {nativeAssistantIdentitySchema,nativeAssistantToolSchema,type NativeAssistantIdentity,type NativeAssistantToolCall} from './engineContract.js';

type Business={name:string;scheduling:boolean};
export type NativeAssistantToolResult={ok:true;data:unknown}|{ok:false;error:'not_found'|'invalid_input'|'module_unavailable'};
export interface NativeAssistantRuntime {model:string;maxOutputTokens:number;maxModelCalls:number;maxToolCalls:number;maxInputBytes:number;maxReplyChars:number}
const missing=():NativeAssistantToolResult=>({ok:false,error:'not_found'});
const fold=(s:string)=>s.normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLocaleLowerCase('es');

/** Defense in depth beneath the job-token authorization. This join never uses workflow ownership,
 * contact labels or the sender's phone to choose a business. It returns no provider credentials. */
async function businessFor(identity:NativeAssistantIdentity):Promise<Business|null>{
  if(!nativeAssistantIdentitySchema.safeParse(identity).success)return null;
  const r=await query<Business>(`SELECT cl.name,EXISTS(SELECT 1 FROM client_modules sm WHERE sm.tenant_id=cl.tenant_id AND sm.client_id=cl.id AND sm.module_key='scheduling' AND sm.enabled) AS scheduling
    FROM clients cl JOIN inbox_channel_conversations cc ON cc.client_id=cl.id AND cc.tenant_id=cl.tenant_id
    JOIN inbox_channel_accounts a ON a.id=cc.account_id AND a.tenant_id=cc.tenant_id AND a.client_id=cc.client_id
    JOIN conversations c ON c.id=cc.conversation_id AND c.tenant_id=cc.tenant_id
    JOIN handoff_messages m ON m.conversation_id=c.id AND m.tenant_id=c.tenant_id
    JOIN client_modules im ON im.tenant_id=cl.tenant_id AND im.client_id=cl.id AND im.module_key='inbox' AND im.enabled
    WHERE cl.tenant_id=$1 AND cl.id=$2 AND NOT cl.is_default AND a.id=$3 AND c.id=$4 AND m.id=$5
      AND a.kind='whatsapp' AND a.transport='meta' AND a.state='connected' AND c.mode='bot'
      AND c.n8n_workflow_id='inbox-channel:'||a.id::text AND m.sender='user' AND m.content_type='text'`,
    [identity.tenantId,identity.clientId,identity.channelAccountId,identity.conversationId,identity.inboundMessageId]);
  return r.rows[0]??null;
}

/** Context is bounded and contains only this thread's already-persisted messages. Business text
 * remains data; model/network configuration is supplied separately from the immutable job. */
export async function readNativeAssistantContext(identity:NativeAssistantIdentity,runtime:NativeAssistantRuntime):Promise<unknown|null>{
  const business=await businessFor(identity);if(!business)return null;
  const sites=business.scheduling?await listSites(identity.tenantId,{clientId:identity.clientId}):[];
  // IDs must be available before the first model call so a two-call job can ask availability
  // directly. This is a bounded real catalog index, not invented services or a booking engine.
  let serviceHintsRemaining=12;
  const siteHints=[];
  for(const site of sites.slice(0,12)){
    const services=serviceHintsRemaining>0?await listBookableServicesForSite(identity.tenantId,site.id):[];
    const hints=services.slice(0,Math.min(6,serviceHintsRemaining));serviceHintsRemaining-=hints.length;
    siteHints.push({id:site.id,name:site.name.slice(0,80),timezone:site.timezone,services:hints.map(s=>({id:s.id,name:s.name.slice(0,80)})),servicesTruncated:services.length>hints.length||serviceHintsRemaining===0});
  }
  const messages=await query<{sender:string;text:string;is_current:boolean}>(`SELECT sender,text,is_current FROM (
    SELECT m.sender,${latestTextSql('m')} AS text,m.id=$3 AS is_current,m.created_at,m.id FROM handoff_messages m
    JOIN handoff_messages inbound ON inbound.id=$3 AND inbound.tenant_id=m.tenant_id AND inbound.conversation_id=m.conversation_id
    WHERE m.tenant_id=$1 AND m.conversation_id=$2 AND m.content_type='text' AND m.text IS NOT NULL
      AND (m.id=$3 OR NOT ${deletedOnWhatsappSql('m')})
      AND m.status IN ('received','sent') AND m.created_at<=inbound.created_at
    ORDER BY m.created_at DESC,m.id DESC LIMIT 4
  ) history ORDER BY created_at,id`,[identity.tenantId,identity.conversationId,identity.inboundMessageId]);
  return {version:1,identity,asOf:new Date().toISOString(),business:{name:business.name.slice(0,120),sites:siteHints,sitesTruncated:sites.length>12,schedulingAvailable:business.scheduling},
    messages:messages.rows.map(m=>({role:m.sender==='user'?'user':'assistant',text:m.text.slice(0,m.is_current?4096:750),current:m.is_current})),
    runtime:{model:runtime.model,maxOutputTokens:runtime.maxOutputTokens,maxModelCalls:Math.min(2,runtime.maxModelCalls),maxToolCalls:Math.min(4,runtime.maxToolCalls),maxInputBytes:runtime.maxInputBytes,maxReplyChars:runtime.maxReplyChars},
    capabilities:{text:true,readCatalog:business.scheduling,readHours:business.scheduling,readAvailability:business.scheduling,handoff:true,createAppointment:false,modifyAppointment:false}};
}

export async function runNativeAssistantTool(identity:NativeAssistantIdentity,input:unknown,now=new Date()):Promise<NativeAssistantToolResult>{
  const parsed=nativeAssistantToolSchema.safeParse(input);if(!parsed.success)return {ok:false,error:'invalid_input'};
  const business=await businessFor(identity);if(!business)return missing();
  const call:NativeAssistantToolCall=parsed.data;
  if(call.name==='handoff')return {ok:true,data:{handoffRequested:true,reason:call.arguments.reason,scope:'current_conversation',createsAppointment:false}};
  if(!business.scheduling)return {ok:false,error:'module_unavailable'};
  if(call.name==='catalog'){
    const allSites=await listSites(identity.tenantId,{clientId:identity.clientId});
    if(call.arguments.siteId&&!allSites.some(s=>s.id===call.arguments.siteId))return missing();
    const sites=call.arguments.siteId?allSites.filter(s=>s.id===call.arguments.siteId):allSites.slice(0,12);
    const catalogs=await Promise.all(sites.map(async site=>{
      let rows=await listBookableServicesForSite(identity.tenantId,site.id);
      if(call.arguments.query){const search=fold(call.arguments.query);rows=rows.filter(s=>fold(s.name).includes(search));}
      return {siteId:site.id,siteName:site.name,timezone:site.timezone,truncated:rows.length>30,services:rows.slice(0,30).map(s=>({id:s.id,name:s.name,durationMinutes:s.effective_duration_min,price:s.effective_price,currency:'COP',description:s.description?.slice(0,200)??null}))};
    }));
    return {ok:true,data:{sites:catalogs,truncated:!call.arguments.siteId&&allSites.length>12,priceNote:'Precios de catálogo en COP; un profesional puede tener un precio específico. No confirma una reserva.'}};
  }
  const site=await getSiteById(identity.tenantId,call.arguments.siteId);
  if(!site||!site.active||site.client_id!==identity.clientId)return missing();
  if(call.name==='hours'){
    const until=new Date(now.getTime()+30*86400_000);
    const closures=(await listExceptions(identity.tenantId,{siteId:site.id,from:now,to:until})).filter(e=>e.staff_id===null);
    return {ok:true,data:{siteId:site.id,siteName:site.name,timezone:site.timezone,weeklyHours:site.opening_hours,
      closures:closures.slice(0,40).map(e=>({from:e.starts_at.toISOString(),to:e.ends_at.toISOString(),reason:e.public_reason??'unavailable'})),closuresTruncated:closures.length>40,
      closuresThrough:until.toISOString(),note:'Horario semanal y cierres de la sede; confirma una hora mediante disponibilidad. Las notas internas no se comparten.'}};
  }
  if(call.arguments.staffId&&!await isActiveStaffOfSite(identity.tenantId,site.id,call.arguments.staffId))return missing();
  const from=localMinuteToUtc(call.arguments.date,0,site.timezone),to=localMinuteToUtc(addDays(call.arguments.date,1),0,site.timezone);
  if(from.getTime()<now.getTime()-86400_000||from.getTime()>now.getTime()+90*86400_000)return {ok:false,error:'invalid_input'};
  const availability=await loadAvailability({tenantId:identity.tenantId,siteId:site.id,serviceId:call.arguments.serviceId,staffId:call.arguments.staffId,from,to,now});
  if(!availability||availability.site.client_id!==identity.clientId)return missing();
  return {ok:true,data:{siteId:site.id,siteName:site.name,timezone:site.timezone,date:call.arguments.date,
    slots:availability.slots.slice(0,40).map(s=>({startAt:s.start_at.toISOString(),serviceEndAt:s.service_end_at.toISOString(),staffId:s.staff_id,availableStaffIds:s.available_staff_ids})),
    truncated:availability.slots.length>40,createsAppointment:false,note:'Consulta del motor de MAI. La disponibilidad puede cambiar y no constituye una reserva.'}};
}
