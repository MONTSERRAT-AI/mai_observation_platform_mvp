import { metaGraphRequest, MetaConnectionError, type MetaConfiguration } from './meta.js';
import type { EmbeddedSignupVersion } from './signup.js';

export const COEXISTENCE_FIELDS=['messages','account_update','history','smb_app_state_sync','smb_message_echoes'] as const;
const obj=(v:unknown):Record<string,unknown>=>v&&typeof v==='object'&&!Array.isArray(v)?v as Record<string,unknown>:{};
export function configuredSignupVersion(env:NodeJS.ProcessEnv=process.env):EmbeddedSignupVersion{
  return env.META_SIGNUP_VERSION==='v5'?'v5':'v4';
}
/** Explicit operator switch plus a read-back of the actual app callback and subscribed fields.
 * Never edits global app subscriptions (which may also serve other businesses). */
export async function verifyCoexistenceReadiness(config:MetaConfiguration,fetcher:typeof fetch=fetch,env:NodeJS.ProcessEnv=process.env):Promise<void>{
  if(env.META_COEXISTENCE_ENABLED!=='true')throw new MetaConnectionError('connection_review','La agencia aún debe habilitar y verificar la coexistencia de WhatsApp Business. Tu preparación está guardada y la cuenta del celular se conserva.');
  const result=await metaGraphRequest(config,`${config.appId}/subscriptions`,`${config.appId}|${config.appSecret}`,undefined,fetcher);
  const expected=new URL('/api/inbox-channels/meta',env.BETTER_AUTH_URL).href;
  const ready=Array.isArray(result.data)&&result.data.map(obj).some(s=>{
    const fields=Array.isArray(s.fields)?s.fields.map(f=>typeof f==='string'?f:obj(f).name):[];
    return s.object==='whatsapp_business_account'&&s.active===true&&s.callback_url===expected&&COEXISTENCE_FIELDS.every(f=>fields.includes(f));
  });
  if(!ready)throw new MetaConnectionError('connection_review','Falta comprobar el receptor oficial de historial, contactos, mensajes del celular y cambios de cuenta en Meta. La agencia debe revisar la configuración antes de conectar el celular.');
}
/** Meta permits each sync request once within 24 hours of signup. Unknown outcomes are NEVER retried. */
export async function requestCoexistenceSync(input:{tenantId:string;clientId:string;accountId:string;phoneNumberId:string;token:string;config:MetaConfiguration},fetcher:typeof fetch=fetch):Promise<void>{
  const {query}=await import('../db/client.js');
  await query(`INSERT INTO inbox_channel_coexistence(account_id,tenant_id,client_id) VALUES($1,$2,$3) ON CONFLICT(account_id) DO NOTHING`,[input.accountId,input.tenantId,input.clientId]);
  await query(`UPDATE inbox_channel_coexistence SET
    contacts_state=CASE WHEN contacts_state='not_requested' THEN 'error' ELSE contacts_state END,
    history_state=CASE WHEN history_state='not_requested' THEN 'error' ELSE history_state END,
    issue='La ventana de 24 horas para solicitar la sincronización terminó. La agencia debe revisar el alta con Meta; no desconectamos ni repetimos solicitudes automáticamente.',updated_at=now()
    WHERE account_id=$1 AND tenant_id=$2 AND client_id=$3 AND authorized_at<=now()-interval '24 hours'
      AND (contacts_state='not_requested' OR history_state='not_requested')`,[input.accountId,input.tenantId,input.clientId]);
  for(const [type,column] of [['smb_app_state_sync','contacts'],['history','history']] as const){
    const claimed=await query(`UPDATE inbox_channel_coexistence SET ${column}_state='requesting',updated_at=now()
      WHERE account_id=$1 AND tenant_id=$2 AND client_id=$3 AND ${column}_state='not_requested'
        ${column==='history'?"AND contacts_state IN ('requested','receiving')":''}
        AND authorized_at>now()-interval '24 hours' RETURNING account_id`,[input.accountId,input.tenantId,input.clientId]);
    if(!claimed.rowCount)continue;
    try{
      const result=await metaGraphRequest(input.config,`${input.phoneNumberId}/smb_app_data`,input.token,{method:'POST',body:{messaging_product:'whatsapp',sync_type:type}},fetcher);
      if(typeof result.request_id!=='string'||!result.request_id)throw new Error('Unconfirmed sync acceptance');
      await query(`UPDATE inbox_channel_coexistence SET ${column}_state=CASE WHEN ${column}_state='requesting' THEN 'requested' ELSE ${column}_state END,
        ${column}_request_id=$2,updated_at=now() WHERE account_id=$1`,[input.accountId,result.request_id.slice(0,240)]);
    }catch{
      await query(`UPDATE inbox_channel_coexistence SET ${column}_state=CASE WHEN ${column}_state='requesting' THEN 'unknown' ELSE ${column}_state END,
        issue='No pudimos confirmar la solicitud de sincronización. No se repitió: Meta puede haberla aceptado. La agencia debe revisar el estado.',updated_at=now() WHERE account_id=$1`,[input.accountId]);
      // Contacts precede history; continue only after confirmed acceptance, to avoid an invalid sequence.
      break;
    }
  }
}
