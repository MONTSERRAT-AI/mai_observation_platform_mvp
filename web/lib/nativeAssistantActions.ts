'use server';
import {can,hasFullAccess} from './access';
import {isUuid} from './clientModuleValidation';
import {resolveChannelAccess} from './channelAccess';
import {getChannelAccount} from '@worker/db/repositories/inboxChannels.js';
import {configureNativeAssistantAccount,getNativeAssistantAccount,listNativeAssistantJobs,getNativeAssistantJob,retryNativeAssistantJob} from '@worker/db/repositories/nativeAssistant.js';
import {readNativeAssistantConfiguration} from '@worker/nativeAssistant/config.js';

/** Only the safe account settings and job diagnostics cross the browser boundary. */
export async function loadNativeAssistantAccount(clientId:string,accountId:string){
  const access=await resolveChannelAccess(clientId);
  if(!access.ok)return access;
  if(!isUuid(accountId))return {ok:false as const,error:'No se encontró esta cuenta.'};
  const {tenantId,scope}=access.context;
  const account=await getChannelAccount(tenantId,clientId,accountId);
  if(!account||account.kind!=='whatsapp'||account.transport!=='meta')return {ok:false as const,error:'No se encontró esta cuenta oficial de WhatsApp.'};
  const [settings,jobs]=await Promise.all([getNativeAssistantAccount(tenantId,clientId,accountId),listNativeAssistantJobs(tenantId,clientId,accountId)]);
  return {ok:true as const,canManage:can(scope,'inbox.channels.manage',clientId),canApprove:hasFullAccess(scope),
    installationReady:!!readNativeAssistantConfiguration(),accountConnected:account.state==='connected',
    settings:{enabled:settings?.enabled??false,pilotApproved:settings?.pilot_approved??false,label:settings?.label??'Asistente de atención',
      allowedRecipients:(settings?.allowed_recipients??[]).map(n=>`+${n}`),maxDailyJobs:settings?.max_daily_jobs??20,
      maxDailyCalls:settings?.max_daily_calls??40,maxDailyReservedTokens:settings?.max_daily_reserved_tokens??100000,
      approvedAt:settings?.approved_at?.toISOString()??null},
    jobs:jobs.map(j=>({id:j.id,state:j.state,failureCode:j.failure_code,attemptNo:j.attempt_no,createdAt:j.created_at.toISOString(),updatedAt:j.updated_at.toISOString()}))};
}
export async function configureNativeAssistantAction(clientId:string,accountId:string,input:{enabled:boolean;approvePilot?:boolean;acknowledgeControlledRecipients?:boolean;allowedRecipients?:string[];maxDailyJobs?:number;label?:string}){
  const access=await resolveChannelAccess(clientId,true);
  if(!access.ok)return access;
  if(!isUuid(accountId)||!input||typeof input.enabled!=='boolean')return {ok:false as const,error:'Revisa la configuración del asistente.'};
  const agency=hasFullAccess(access.context.scope);
  const changesApproval=input.approvePilot!==undefined||input.allowedRecipients!==undefined||input.maxDailyJobs!==undefined||input.label!==undefined;
  if(changesApproval&&!agency)return {ok:false as const,error:'La aprobación y los destinatarios de prueba los configura la agencia. Puedes pausar o activar un piloto ya aprobado.'};
  if(input.approvePilot!==undefined&&typeof input.approvePilot!=='boolean'||input.acknowledgeControlledRecipients!==undefined&&typeof input.acknowledgeControlledRecipients!=='boolean')return {ok:false as const,error:'Revisa la aprobación del piloto.'};
  if(input.approvePilot===true&&(input.acknowledgeControlledRecipients!==true||input.enabled))return {ok:false as const,error:'Confirma que el piloto y sus destinatarios están controlados. La aprobación se guarda con el asistente apagado; después podrás activarlo.'};
  const recipients=input.allowedRecipients;
  if(recipients!==undefined&&(!Array.isArray(recipients)||recipients.length<1||recipients.length>5||recipients.some(n=>typeof n!=='string'||!/^\+[1-9]\d{6,14}$/.test(n))||new Set(recipients).size!==recipients.length))return {ok:false as const,error:'Escribe de 1 a 5 números de prueba distintos con + y código de país, sin espacios. Por ejemplo: +573001234567.'};
  if(input.maxDailyJobs!==undefined&&(!Number.isInteger(input.maxDailyJobs)||input.maxDailyJobs<1||input.maxDailyJobs>200))return {ok:false as const,error:'El límite debe ser un número entero entre 1 y 200 conversaciones iniciadas al día.'};
  if(input.label!==undefined&&(typeof input.label!=='string'||!input.label.trim()||input.label.length>120))return {ok:false as const,error:'Escribe un nombre para el asistente de hasta 120 caracteres.'};
  const prior=await getNativeAssistantAccount(access.context.tenantId,clientId,accountId);
  if(!agency&&!prior?.pilot_approved)return {ok:false as const,error:'La agencia debe aprobar primero esta cuenta piloto y sus destinatarios.'};
  if(input.approvePilot===true&&!recipients?.length)return {ok:false as const,error:'La aprobación requiere al menos un destinatario de prueba expresamente identificado.'};
  const saved=await configureNativeAssistantAccount({...access.context,accountId,enabled:input.enabled,
    ...(agency?{approvePilot:input.approvePilot,allowedRecipients:recipients,maxDailyJobs:input.maxDailyJobs,label:input.label?.trim()}: {})});
  if(!saved)return {ok:false as const,error:'No se pudo activar esta configuración. Revisa que la cuenta esté conectada, el piloto aprobado y el motor preparado. El asistente sigue en su último estado guardado.'};
  return loadNativeAssistantAccount(clientId,accountId);
}
export async function recoverNativeAssistantJobAction(clientId:string,accountId:string,jobId:string,input:{acknowledgeAdditionalUsage:boolean}){
  const access=await resolveChannelAccess(clientId,true);
  if(!access.ok)return access;
  if(!isUuid(accountId)||!isUuid(jobId)||!input||input.acknowledgeAdditionalUsage!==true)return {ok:false as const,error:'Confirma que volver a generar puede producir llamadas y consumo adicionales.'};
  const job=await getNativeAssistantJob(jobId);
  if(!job||job.tenant_id!==access.context.tenantId||job.client_id!==clientId||job.channel_account_id!==accountId)return {ok:false as const,error:'No se encontró un trabajo recuperable en esta cuenta.'};
  const accepted=await retryNativeAssistantJob({tenantId:access.context.tenantId,clientId,jobId,actorUserId:access.context.actorUserId,acknowledgeAdditionalUsage:true});
  if(!accepted)return {ok:false as const,error:'Este trabajo ya no se puede volver a generar. Revisa la atención humana, la conexión y la ventana de respuesta; no se repitió ningún envío.'};
  return loadNativeAssistantAccount(clientId,accountId);
}
