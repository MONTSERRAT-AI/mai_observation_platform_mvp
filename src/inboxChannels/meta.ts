import { createHmac } from 'node:crypto';
import type { ChannelAvailability } from './types.js';

/**
 * saas-2.4 (design saas-1 §4.6): ONE Meta app for the whole installation, configured in two parts.
 *  - BASE: app id, app secret, webhook verify token, Graph API version. Enough for the manual
 *    WhatsApp connection (src/connections/whatsapp.ts). Names in META_BASE_VARIABLES.
 *  - EMBEDDED SIGNUP: the base + META_CHANNELS_ENABLED=true + META_SIGNUP_CONFIG_ID + an HTTPS
 *    BETTER_AUTH_URL. Embedded Signup, the native ingress, native sends and coexistence keep reading
 *    THIS one (`readMetaConfiguration` is its old name), so setting only the base changes nothing for
 *    them. Moving ingress and send to the base is piece 2.5.
 */
export interface MetaBaseConfiguration {
  appId: string; appSecret: string; graphVersion: string; webhookVerifyToken: string;
}
export interface MetaConfiguration extends MetaBaseConfiguration {
  configId: string;
}
/** The variable names an operator sets for the base (never their values). */
export const META_BASE_VARIABLES = ['META_APP_ID', 'META_APP_SECRET', 'META_WEBHOOK_VERIFY_TOKEN', 'META_GRAPH_VERSION'] as const;

/** No implicit version or activation: every base variable must be present and well formed. */
export function readMetaBaseConfiguration(env: NodeJS.ProcessEnv = process.env): MetaBaseConfiguration | null {
  if (!/^\d{1,32}$/.test(env.META_APP_ID ?? '') || !env.META_APP_SECRET || !/^v\d+\.\d+$/.test(env.META_GRAPH_VERSION ?? '') ||
    !env.META_WEBHOOK_VERIFY_TOKEN || !/^[0-9a-f]{64}$/i.test(env.ENCRYPTION_KEY ?? '')) return null;
  return {appId:env.META_APP_ID!,appSecret:env.META_APP_SECRET,graphVersion:env.META_GRAPH_VERSION!,webhookVerifyToken:env.META_WEBHOOK_VERIFY_TOKEN};
}
/** Embedded Signup (and, until 2.5, ingress/send). Enabling it is an operator-reviewed decision. */
export function readMetaSignupConfiguration(env: NodeJS.ProcessEnv = process.env): MetaConfiguration | null {
  const base = readMetaBaseConfiguration(env);
  if (!base || env.META_CHANNELS_ENABLED !== 'true' || !/^\d+$/.test(env.META_SIGNUP_CONFIG_ID ?? '')) return null;
  try {
    if (new URL(env.BETTER_AUTH_URL ?? '').protocol !== 'https:') return null;
  } catch { return null; }
  return {...base,configId:env.META_SIGNUP_CONFIG_ID!};
}
/** The pre-2.4 name: same rules as before (base + signup). Kept so no existing caller changes. */
export function readMetaConfiguration(env: NodeJS.ProcessEnv = process.env): MetaConfiguration | null {
  return readMetaSignupConfiguration(env);
}
/** HMAC-SHA256 of the access token keyed with the app secret (Graph API "Securing requests"). */
export function appSecretProof(appSecret: string, accessToken: string): string {
  return createHmac('sha256', appSecret).update(accessToken).digest('hex');
}
export function channelAvailability(env: NodeJS.ProcessEnv = process.env): ChannelAvailability[] {
  return [
    {kind:'whatsapp',enabled:!!readMetaConfiguration(env),reason:readMetaConfiguration(env)?null:'La autorización oficial de Meta aún no está habilitada en esta instalación. Puedes guardar la preparación; la agencia debe completar la configuración técnica.'},
    {kind:'instagram',enabled:false,reason:'Los mensajes directos de Instagram aún no están habilitados en la versión real.'},
    {kind:'messenger',enabled:false,reason:'Los mensajes directos de Messenger aún no están habilitados en la versión real.'},
  ];
}
export class MetaConnectionError extends Error {
  constructor(public readonly code:'authorization_failed'|'permission_denied'|'number_unverified'|'account_mismatch'|'connection_review',message:string){super(message);}
}
const object=(v:unknown):Record<string,unknown>=>v&&typeof v==='object'&&!Array.isArray(v)?v as Record<string,unknown>:{};
/** Tokens stay in request headers; responses/errors are never logged or returned raw. */
export async function metaGraphRequest(config:MetaConfiguration,path:string,token:string,init?:{method?:'GET'|'POST';body?:Record<string,unknown>;fields?:string},fetcher:typeof fetch=fetch):Promise<Record<string,unknown>>{
  if(!/^[\dA-Za-z_/-]+$/.test(path))throw new Error('Invalid Graph path');
  const url=new URL(`https://graph.facebook.com/${config.graphVersion}/${path}`);
  url.searchParams.set('appsecret_proof',appSecretProof(config.appSecret,token));
  if(init?.fields){
    if(!/^[a-z_,]+$/.test(init.fields))throw new Error('Invalid Graph fields');
    url.searchParams.set('fields',init.fields);
  }
  const r=await fetcher(url,{method:init?.method??'GET',headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json'},
    body:init?.body?JSON.stringify(init.body):undefined,signal:AbortSignal.timeout(15_000)});
  const result=object(await r.json());
  if(!r.ok||result.error){
    const e=object(result.error);
    if(e.code===10||e.code===200||e.code===190)throw new MetaConnectionError('permission_denied','Meta no confirmó los permisos de la cuenta. Vuelve a autorizar con una persona que administre el negocio.');
    throw new MetaConnectionError('authorization_failed','No pudimos comprobar la cuenta con Meta. La preparación sigue guardada; vuelve a intentar la autorización.');
  }
  return result;
}
/** Exchanges an ephemeral Embedded Signup v4 code; cannot accept a browser-supplied token. */
export async function exchangeMetaCode(config:MetaConfiguration,code:string,fetcher:typeof fetch=fetch):Promise<string>{
  const r=await fetcher(`https://graph.facebook.com/${config.graphVersion}/oauth/access_token`,{
    method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},
    body:new URLSearchParams({client_id:config.appId,client_secret:config.appSecret,code}),signal:AbortSignal.timeout(15_000),
  });
  const body=object(await r.json());
  if(!r.ok||typeof body.access_token!=='string'||!body.access_token)throw new MetaConnectionError('authorization_failed','La autorización de Meta expiró o no pudo confirmarse. Vuelve a abrir la ventana oficial.');
  return body.access_token;
}
export async function verifyMetaPhone(config:MetaConfiguration,input:{token:string;wabaId:string;phoneNumberId:string;businessApp?:boolean},fetcher:typeof fetch=fetch):Promise<{label:string;address:string;registered:boolean}>{
  const phone=await metaGraphRequest(config,input.phoneNumberId,input.token,{fields:`id,display_phone_number,verified_name,code_verification_status,platform_type${input.businessApp?',is_on_biz_app':''}`},fetcher);
  // Number must be attached to the selected Messaging account, not merely readable with the token.
  const numbers=await metaGraphRequest(config,`${input.wabaId}/phone_numbers`,input.token,undefined,fetcher);
  if(phone.id!==input.phoneNumberId||!Array.isArray(numbers.data)||!numbers.data.some(v=>object(v).id===input.phoneNumberId)){
    throw new MetaConnectionError('account_mismatch','Meta no confirmó que este número pertenezca a la cuenta autorizada. Revisa qué cuenta elegiste.');
  }
  if(phone.code_verification_status!=='VERIFIED')throw new MetaConnectionError('number_unverified','La verificación del número sigue pendiente en Meta. Completa ese paso allí y vuelve a intentarlo.');
  if(input.businessApp&&(phone.is_on_biz_app!==true||phone.platform_type!=='CLOUD_API'))throw new MetaConnectionError('connection_review','Meta no confirmó coexistencia con WhatsApp Business del celular. No registramos, eliminamos ni movemos ese número. Revisa su elegibilidad en Meta.');
  const display=typeof phone.display_phone_number==='string'?phone.display_phone_number.trim():'';
  const digits=display.replace(/[^\d]/g,'');
  if(!/^[1-9]\d{6,14}$/.test(digits))throw new MetaConnectionError('number_unverified','Meta todavía no devolvió un número válido para esta cuenta.');
  return {label:typeof phone.verified_name==='string'?phone.verified_name.slice(0,160):'WhatsApp del negocio',address:`+${digits}`,registered:phone.platform_type==='CLOUD_API'};
}
export async function verifyMetaToken(config:MetaConfiguration,token:string,fetcher:typeof fetch=fetch,selectedWabaId?:string,allowCatalogOnly=false):Promise<{canReadCatalog:true;canSendMessages:boolean}>{
  const url=new URL(`https://graph.facebook.com/${config.graphVersion}/debug_token`);
  url.searchParams.set('input_token',token);
  const r=await fetcher(url,{headers:{Authorization:`Bearer ${config.appId}|${config.appSecret}`},signal:AbortSignal.timeout(15_000)});
  const d=object(object(await r.json()).data),scopes=Array.isArray(d.scopes)?d.scopes:[];
  const now=Math.floor(Date.now()/1000);
  if(!r.ok||d.is_valid!==true||d.app_id!==config.appId||!scopes.includes('whatsapp_business_management')||!allowCatalogOnly&&!scopes.includes('whatsapp_business_messaging')||
    (typeof d.expires_at==='number'&&d.expires_at!==0&&d.expires_at<=now)||
    (typeof d.data_access_expires_at==='number'&&d.data_access_expires_at!==0&&d.data_access_expires_at<=now)){
    throw new MetaConnectionError('permission_denied','Meta no confirmó permisos vigentes de mensajería y administración para esta aplicación. Vuelve a autorizar la cuenta.');
  }
  // A browser-selected account is not proof that the person granted this application that asset.
  // Older app-wide tokens remain valid for existing server callers; signup requires granular proof.
  if(selectedWabaId){
    const granular=Array.isArray(d.granular_scopes)?d.granular_scopes.map(object):[];
    for(const scope of ['whatsapp_business_management',...(scopes.includes('whatsapp_business_messaging')?['whatsapp_business_messaging']:[])]){
      if(!granular.some(g=>g.scope===scope&&Array.isArray(g.target_ids)&&g.target_ids.includes(selectedWabaId))){
        throw new MetaConnectionError('account_mismatch','La autorización no incluye esta cuenta de WhatsApp. Vuelve a Meta y elige la cuenta del negocio que estás conectando.');
      }
    }
  }
  return {canReadCatalog:true,canSendMessages:scopes.includes('whatsapp_business_messaging')};
}
