import { getChannelAccount } from '../db/repositories/inboxChannels.js';
import { readMetaConfiguration } from './meta.js';

type GraphConfigReader=()=>{graphVersion:string}|null;

/** Management permission can read the catalog before the first customer message proves reception.
 * This capability NEVER authorizes sending or changes the account's live-reception evidence. */
export async function getChannelCatalogCredentials(tenantId:string,clientId:string,accountId:string){
  const config=readMetaConfiguration();
  if(!config)return null;
  const account=await getChannelAccount(tenantId,clientId,accountId);
  if(!account||account.kind!=='whatsapp'||account.transport!=='meta'||!['verification_pending','connected','attention'].includes(account.state)||
    // Before this capability marker existed, last_verified_at was recorded only after BOTH official
    // management/messaging token checks. Preserve that established read capability without a backfill.
    !(account.catalog_authorized_at??account.last_verified_at)||!account.waba_id||!account.external_account_id||!account.access_token_encrypted)return null;
  const {decrypt}=await import('../crypto.js');
  return {accountId:account.id,kind:'whatsapp' as const,wabaId:account.waba_id,phoneNumberId:account.external_account_id,
    accessToken:decrypt(account.access_token_encrypted),graphVersion:config.graphVersion};
}

/** Server/worker only. Never import this module into a Client Component or public DTO module.
 * `readConfig`: which Meta configuration this caller needs. The Inbox keeps the signup one (unchanged);
 * the Worker's direct reminders pass the base one, like the engine (src/engineMain.ts). */
export async function getChannelCredentials(tenantId:string,clientId:string,accountId:string,readConfig:GraphConfigReader=readMetaConfiguration):Promise<{
  accountId:string;kind:'whatsapp';state:'connected';providerReady:true;wabaId:string;phoneNumberId:string;accessToken:string;graphVersion:string;
}|null>{
  const config=readConfig();
  if(!config)return null;
  const account=await getChannelAccount(tenantId,clientId,accountId);
  if(!account||account.kind!=='whatsapp'||account.transport!=='meta'||account.state!=='connected'||!account.last_verified_at||
    !account.webhook_verified_at||!account.waba_id||!account.external_account_id||!account.access_token_encrypted)return null;
  const {decrypt}=await import('../crypto.js');
  return {accountId:account.id,kind:'whatsapp',state:'connected',providerReady:true,wabaId:account.waba_id,phoneNumberId:account.external_account_id,
    accessToken:decrypt(account.access_token_encrypted),graphVersion:config.graphVersion};
}
