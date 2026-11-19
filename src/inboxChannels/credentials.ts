import { getChannelAccount } from '../db/repositories/inboxChannels.js';
import { readMetaConfiguration } from './meta.js';

/** Server/worker only. Never import this module into a Client Component or public DTO module. */
export async function getChannelCredentials(tenantId:string,clientId:string,accountId:string):Promise<{
  accountId:string;kind:'whatsapp';state:'connected';providerReady:true;wabaId:string;phoneNumberId:string;accessToken:string;graphVersion:string;
}|null>{
  const config=readMetaConfiguration();
  if(!config)return null;
  const account=await getChannelAccount(tenantId,clientId,accountId);
  if(!account||account.kind!=='whatsapp'||account.transport!=='meta'||account.state!=='connected'||!account.last_verified_at||
    !account.webhook_verified_at||!account.waba_id||!account.external_account_id||!account.access_token_encrypted)return null;
  const {decrypt}=await import('../crypto.js');
  return {accountId:account.id,kind:'whatsapp',state:'connected',providerReady:true,wabaId:account.waba_id,phoneNumberId:account.external_account_id,
    accessToken:decrypt(account.access_token_encrypted),graphVersion:config.graphVersion};
}
