'use server';

import { randomInt } from 'node:crypto';
import { hasFullAccess } from './access';
import { normalizePhone } from './phone';
import { isUuid } from './clientModuleValidation';
import { readChannelSettings, resolveChannelAccess } from './channelAccess';
import { confirmLegacyWhatsAppLine, withdrawLegacyWhatsAppLine } from '@worker/db/repositories/legacyWhatsAppLines.js';
import {
  startChannelOnboarding as startOnboarding,saveChannelOnboarding as saveOnboarding,
  prepareChannelAuthorization,claimChannelAuthorization,recordChannelOnboardingError,persistVerifiedMetaAuthorization,
  disconnectChannelAccount,getChannelAccount,getChannelOnboarding,
  cancelChannelAuthorization as cancelAuthorization,
  reservePendingMetaIdentity,
} from '@worker/db/repositories/inboxChannels.js';
import { channelAvailability,readMetaConfiguration,exchangeMetaCode,verifyMetaPhone,verifyMetaToken,metaGraphRequest,MetaConnectionError } from '@worker/inboxChannels/meta.js';
import { isChannelKind,isOnboardingSituation,type ChannelKind,type OnboardingSituation } from '@worker/inboxChannels/types.js';
import { configuredSignupVersion,verifyCoexistenceReadiness,requestCoexistenceSync } from '@worker/inboxChannels/coexistence.js';
import { embeddedSignupExtras } from '@worker/inboxChannels/signup.js';
import { getChannelCatalogCredentials } from '@worker/inboxChannels/credentials.js';
import { replaceOfficialCatalog,recordOfficialCatalogError } from '@worker/db/repositories/inboxTemplates.js';
import { fetchTemplateCatalog } from '@worker/inboxTemplates/meta.js';

export async function loadChannelSettings(clientId:string){
  const access=await resolveChannelAccess(clientId);
  if(!access.ok)return access;
  return {ok:true as const,...await readChannelSettings(access.context.scope,clientId)};
}

async function agencyDeclarationAccess(clientId: string) {
  const access = await resolveChannelAccess(clientId, true);
  if (access.ok && !hasFullAccess(access.context.scope)) {
    return { ok: false as const, error: 'La agencia debe confirmar el número receptor de este negocio.' };
  }
  return access;
}

function receiverNumberOf(value: unknown) {
  if (typeof value !== 'string' || !/^\+[1-9][\d ()-]{5,38}$/.test(value.trim())) return null;
  const parsed = normalizePhone({ national: value, country: null });
  return parsed.ok ? parsed.phone?.e164 ?? null : null;
}

// The existing row's key stays usable even if a country's numbering plan changes.
function isSavedReceiver(value: unknown): value is string {
  return typeof value === 'string' && /^\+[1-9][0-9]{6,14}$/.test(value);
}

export async function saveLegacyWhatsAppLine(clientId: string, receiverNumber: string, previousReceiverNumber?: string) {
  const access = await agencyDeclarationAccess(clientId);
  if (!access.ok) return access;
  const number = receiverNumberOf(receiverNumber);
  if (!number) return { ok: false as const, error: 'Escribe el número receptor con + y el indicativo del país.' };
  if (previousReceiverNumber !== undefined && !isSavedReceiver(previousReceiverNumber)) {
    return { ok: false as const, error: 'Actualiza Canales para revisar la línea anterior.' };
  }
  const saved = await confirmLegacyWhatsAppLine(access.context, number, previousReceiverNumber);
  return saved ? { ok: true as const } : {
    ok: false as const, error: 'No se pudo confirmar esta línea. Actualiza Canales y revisa a qué negocio y conexión pertenece el número.',
  };
}

export async function removeLegacyWhatsAppLine(clientId: string, receiverNumber: string) {
  const access = await agencyDeclarationAccess(clientId);
  if (!access.ok) return access;
  const removed = isSavedReceiver(receiverNumber) && await withdrawLegacyWhatsAppLine(access.context.tenantId, clientId, receiverNumber);
  return removed ? { ok: true as const } : { ok: false as const, error: 'Actualiza Canales para revisar la línea que quieres retirar.' };
}
export async function startChannelOnboarding(clientId:string,input:{kind:ChannelKind;situation?:OnboardingSituation;accountId?:string}){
  const access=await resolveChannelAccess(clientId,true);
  if(!access.ok)return access;
  if(!input||!isChannelKind(input.kind)||(input.situation!==undefined&&!isOnboardingSituation(input.situation))||
    (input.accountId!==undefined&&!isUuid(input.accountId)))return {ok:false as const,error:'Elige un canal y una situación válidos.'};
  if(input.kind!=='whatsapp')return {ok:false as const,code:'not_enabled',error:channelAvailability().find(a=>a.kind===input.kind)!.reason!};
  const account=await startOnboarding({...access.context,...input});
  return account?{ok:true as const,account}:{ok:false as const,error:'No se encontró la cuenta en este negocio.'};
}
export async function saveChannelOnboarding(clientId:string,onboardingId:string,input:{step:number;situation?:OnboardingSituation;readinessConfirmed?:boolean}){
  const access=await resolveChannelAccess(clientId,true);
  if(!access.ok)return access;
  if(!isUuid(onboardingId)||!input||typeof input.step!=='number'||
    (input.situation!==undefined&&!isOnboardingSituation(input.situation))||
    (input.readinessConfirmed!==undefined&&typeof input.readinessConfirmed!=='boolean'))return {ok:false as const,error:'No pudimos guardar este paso. Revisa los datos.'};
  return saveOnboarding({...access.context,onboardingId,...input});
}
export async function beginMetaAuthorization(clientId:string,onboardingId:string){
  const access=await resolveChannelAccess(clientId,true);
  if(!access.ok)return access;
  if(!isUuid(onboardingId))return {ok:false as const,error:'No se encontró esta configuración.'};
  const session=await getChannelOnboarding(access.context.tenantId,clientId,onboardingId);
  if(!session)return {ok:false as const,error:'No se encontró esta configuración.'};
  if(session.situation==='other_platform'){
    const code='connection_review';
    const error='Tu preparación está guardada. La agencia debe revisar la conexión anterior y acordar una transferencia segura antes de autorizar. No movemos el número ni cambiamos tu plataforma actual.';
    await recordChannelOnboardingError(access.context.tenantId,clientId,onboardingId,error);
    return {ok:false as const,code,error};
  }
  const config=readMetaConfiguration();
  if(!config){
    const error=channelAvailability()[0].reason!;
    await recordChannelOnboardingError(access.context.tenantId,clientId,onboardingId,error);
    return {ok:false as const,code:'meta_not_configured',error};
  }
  if(session.situation==='business_app'){
    try{await verifyCoexistenceReadiness(config);}catch(err){
      const error=err instanceof MetaConnectionError?err.message:'No pudimos comprobar la preparación de coexistencia en Meta. La cuenta del celular se conserva; la agencia debe revisar el receptor.';
      await recordChannelOnboardingError(access.context.tenantId,clientId,onboardingId,error);
      return {ok:false as const,code:'coexistence_setup_required',error};
    }
  }
  const prepared=await prepareChannelAuthorization({...access.context,onboardingId});
  if(!prepared)return {ok:false as const,error:'Completa la preparación antes de autorizar en Meta.'};
  const version=configuredSignupVersion();
  return {ok:true as const,onboarding:prepared.onboarding,authorization:{appId:config.appId,configId:config.configId,graphVersion:config.graphVersion,version,state:prepared.state,extras:embeddedSignupExtras(version,session.situation==='business_app')}};
}
export async function completeMetaAuthorization(clientId:string,onboardingId:string,input:{code:string;wabaId:string;phoneNumberId:string;state:string}){
  const access=await resolveChannelAccess(clientId,true);
  if(!access.ok)return access;
  if(!isUuid(onboardingId)||!input||typeof input.code!=='string'||input.code.length<1||input.code.length>4096||
    typeof input.state!=='string'||!/^[A-Za-z0-9_-]{43}$/.test(input.state)||!/^\d{1,80}$/.test(input.wabaId)||!/^\d{1,80}$/.test(input.phoneNumberId))return {ok:false as const,error:'No recibimos una autorización válida de Meta. Vuelve a abrir la ventana oficial.'};
  const config=readMetaConfiguration();
  if(!config)return {ok:false as const,code:'meta_not_configured',error:channelAvailability()[0].reason!};
  const session=await claimChannelAuthorization({...access.context,onboardingId,state:input.state});
  if(!session)return {ok:false as const,error:'La autorización venció o ya se procesó. Vuelve a abrir la ventana oficial; tu preparación sigue guardada.'};
  try{
    // Never transfer a number away from a previous provider as a side effect of this flow.
    if(session.situation!=='new_number'&&session.situation!=='business_app')throw new MetaConnectionError('connection_review','Esta forma de conexión necesita revisión de la agencia antes de autorizar. La preparación sigue guardada; no se cambió tu cuenta actual.');
    if(session.situation==='business_app')await verifyCoexistenceReadiness(config);
    const account=await getChannelAccount(access.context.tenantId,clientId,session.account_id);
    if(!account||account.external_account_id&&account.external_account_id!==input.phoneNumberId||account.waba_id&&account.waba_id!==input.wabaId)throw new MetaConnectionError('account_mismatch','Esta configuración corresponde a otra cuenta o número. No reemplazamos su historial; la agencia debe revisar la cuenta elegida.');
    const token=await exchangeMetaCode(config,input.code);
    const permissions=await verifyMetaToken(config,token,fetch,input.wabaId,true);
    let phone=await verifyMetaPhone(config,{token,wabaId:input.wabaId,phoneNumberId:input.phoneNumberId,businessApp:session.situation==='business_app'});
    const {encrypt,decrypt}=await import('@worker/crypto.js');
    let pinEncrypted:string|undefined=account.registration_pin_encrypted??undefined;
    let pin:string|undefined;
    if(!phone.registered&&permissions.canSendMessages){
      if(session.situation!=='new_number')throw new MetaConnectionError('connection_review','Meta no confirmó que este número esté preparado para coexistencia. Revisa su compatibilidad; no se migró ni se eliminó la cuenta del celular.');
      pin=pinEncrypted?decrypt(pinEncrypted):String(randomInt(0,1_000_000)).padStart(6,'0');
      pinEncrypted=pinEncrypted??encrypt(pin);
    }
    const reserved=await reservePendingMetaIdentity({...access.context,onboardingId,phoneNumberId:input.phoneNumberId,wabaId:input.wabaId,tokenEncrypted:encrypt(token),pinEncrypted});
    if(!reserved)throw new MetaConnectionError('connection_review','No pudimos reservar esta cuenta para el negocio. No cambiamos su registro ni su conexión anterior.');
    if(pin){
      await metaGraphRequest(config,`${input.phoneNumberId}/register`,token,{method:'POST',body:{messaging_product:'whatsapp',pin}});
      phone=await verifyMetaPhone(config,{token,wabaId:input.wabaId,phoneNumberId:input.phoneNumberId});
      if(!phone.registered)throw new MetaConnectionError('number_unverified','El registro del número sigue pendiente en Meta. Vuelve a comprobarlo antes de enviar.');
    }
    if(permissions.canSendMessages)await metaGraphRequest(config,`${input.wabaId}/subscribed_apps`,token,{method:'POST'});
    const accountDTO=await persistVerifiedMetaAuthorization({...access.context,onboardingId,phoneNumberId:input.phoneNumberId,wabaId:input.wabaId,
      label:phone.label,address:phone.address,tokenEncrypted:encrypt(token),pinEncrypted,messagingAuthorized:permissions.canSendMessages});
    if(!accountDTO)throw new MetaConnectionError('connection_review','No pudimos guardar la cuenta en este negocio. Su conexión anterior y su historial siguen conservados.');
    // Reading templates requires the authorization just verified, not a fabricated incoming message.
    const key={tenantId:access.context.tenantId,clientId,accountId:accountDTO.id};
    try{
      const credentials=await getChannelCatalogCredentials(key.tenantId,clientId,accountDTO.id);
      if(credentials){const startedAt=new Date().toISOString();await replaceOfficialCatalog(key,await fetchTemplateCatalog({...credentials,appSecret:config.appSecret}),startedAt);}
    }catch{await recordOfficialCatalogError(key,'No pudimos descargar las plantillas desde Meta. La autorización se guardó; puedes actualizar el catálogo manualmente.');}
    if(session.situation==='business_app'&&permissions.canSendMessages)await requestCoexistenceSync({...key,phoneNumberId:input.phoneNumberId,token,config});
    return {ok:true as const,account:accountDTO};
  }catch(err){
    const error=err instanceof MetaConnectionError?err.message:'No pudimos confirmar la conexión con Meta. El resultado de la autorización puede estar pendiente; tu preparación sigue guardada. Revisa la cuenta antes de volver a autorizar.';
    await recordChannelOnboardingError(access.context.tenantId,clientId,onboardingId,error);
    return {ok:false as const,code:err instanceof MetaConnectionError?err.code:'verification_failed',error};
  }
}
export async function cancelMetaAuthorization(clientId:string,onboardingId:string){
  const access=await resolveChannelAccess(clientId,true);
  if(!access.ok)return access;
  if(!isUuid(onboardingId))return {ok:false as const,error:'No se encontró esta configuración.'};
  const error='No se completó la autorización de Meta. Lo que ya hiciste sigue guardado; puedes volver a abrir la ventana oficial.';
  await cancelAuthorization(access.context.tenantId,clientId,onboardingId,error);
  return {ok:true as const};
}
export async function disconnectChannel(clientId:string,accountId:string){
  const access=await resolveChannelAccess(clientId,true);
  if(!access.ok)return access;
  if(!isUuid(accountId))return {ok:false as const,error:'No se encontró esta cuenta.'};
  const account=await getChannelAccount(access.context.tenantId,clientId,accountId);
  if(!account)return {ok:false as const,error:'No se encontró esta cuenta.'};
  // Only the new Meta connector is managed here; existing automation routes are untouched.
  if(account.transport!=='meta')return {ok:false as const,error:'Esta cuenta se administra en su integración actual. No cambiamos conexiones anteriores.'};
  return await disconnectChannelAccount(access.context.tenantId,clientId,accountId)?{ok:true as const}:{ok:false as const,error:'No se encontró esta cuenta.'};
}
