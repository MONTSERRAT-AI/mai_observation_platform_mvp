import type {PoolClient} from 'pg';
import {readNativeAssistantConfiguration} from './config.js';
import {isInboxEnabledForUpdate} from '../db/repositories/clientModules.js';

export class NativeAssistantUnavailableError extends Error {
  constructor(){super('native_assistant_unavailable');this.name='NativeAssistantUnavailableError';}
}

/** Called by transitionMode inside its transaction, BEFORE the conversation lock.
 * Account → Inbox module → assistant configuration → conversation follows ingress ordering.
 * A pre-flight UI read cannot substitute this guard: pause/disconnect may race the click. */
export async function lockNativeAssistantForReturn(db:PoolClient,tenantId:string,clientId:string,conversationId:string):Promise<boolean>{
  if(!readNativeAssistantConfiguration())return false;
  const account=(await db.query<{id:string;state:string;access_token_encrypted:string|null;recipient_address:string}>(`SELECT a.id,a.state,a.access_token_encrypted,cc.recipient_address
    FROM inbox_channel_conversations cc JOIN inbox_channel_accounts a ON a.id=cc.account_id AND a.tenant_id=cc.tenant_id AND a.client_id=cc.client_id
    JOIN conversations c ON c.id=cc.conversation_id AND c.tenant_id=cc.tenant_id
    WHERE cc.tenant_id=$1 AND cc.client_id=$2 AND cc.conversation_id=$3 AND a.kind='whatsapp' AND a.transport='meta'
      AND c.n8n_workflow_id='inbox-channel:'||a.id::text FOR UPDATE OF a`,[tenantId,clientId,conversationId])).rows[0];
  if(!account||account.state!=='connected'||!account.access_token_encrypted)return false;
  if(!await isInboxEnabledForUpdate(db,tenantId,clientId))return false;
  const assistant=(await db.query<{enabled:boolean;pilot_approved:boolean;allowed_recipients:string[]}>(`SELECT enabled,pilot_approved,allowed_recipients FROM native_assistant_accounts
    WHERE tenant_id=$1 AND client_id=$2 AND channel_account_id=$3 FOR UPDATE`,[tenantId,clientId,account.id])).rows[0];
  return !!assistant?.enabled&&assistant.pilot_approved&&assistant.allowed_recipients.includes(account.recipient_address);
}
