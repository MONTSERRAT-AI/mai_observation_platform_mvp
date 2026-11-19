import { withTransaction } from '../db/client.js';
import { isInboxEnabledForUpdate } from '../db/repositories/clientModules.js';
import { associateChannelConversation,type ChannelAccountRow } from '../db/repositories/inboxChannels.js';
import { resolveContactByIdentity } from '../db/repositories/contactIdentities.js';
import type { MetaDeliveryStatus,MetaInboundMessage } from './webhook.js';

/** A replay either commits the entire first event or sees its idempotency row and does nothing.
 * Identity comes exclusively from signed metadata + official receiving-account verification. */
export async function ingestMetaEvent(event:MetaInboundMessage|MetaDeliveryStatus):Promise<'processed'|'duplicate'|'ignored'>{
  return withTransaction(async(db)=>{
    const account=(await db.query<ChannelAccountRow>(`SELECT * FROM inbox_channel_accounts WHERE kind='whatsapp' AND transport='meta'
      AND external_account_id=$1 AND waba_id=$2 AND state IN ('connected','verification_pending')
      AND access_token_encrypted IS NOT NULL AND last_verified_at IS NOT NULL FOR UPDATE`,[event.phoneNumberId,event.wabaId])).rows[0];
    if(!account)return 'ignored';
    if(!await isInboxEnabledForUpdate(db,account.tenant_id,account.client_id))return 'ignored';
    const key=event.kind==='message'?`message:${event.externalId}`:`status:${event.externalId}:${event.status}`;
    const claim=await db.query<{id:string}>(`INSERT INTO inbox_channel_events(tenant_id,client_id,account_id,provider_event_id,kind,occurred_at)
      VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT (account_id,provider_event_id) DO NOTHING RETURNING id`,
      [account.tenant_id,account.client_id,account.id,key,event.kind,event.occurredAt]);
    if(!claim.rows[0])return 'duplicate';
    if(event.kind==='message'){
      const identity=await resolveContactByIdentity({tenantId:account.tenant_id,clientId:account.client_id,channel:'whatsapp',channelUserId:event.senderAddress,
        phone:`+${event.senderAddress}`,name:event.senderName},db);
      const conversation=(await db.query<{id:string}>(`INSERT INTO conversations(tenant_id,n8n_workflow_id,conversation_ref,mode)
        VALUES($1,$2,$3,'pending') ON CONFLICT(tenant_id,n8n_workflow_id,conversation_ref) DO UPDATE SET conversation_ref=EXCLUDED.conversation_ref RETURNING id`,
        [account.tenant_id,`inbox-channel:${account.id}`,event.senderAddress])).rows[0];
      const associated=await associateChannelConversation(db,{tenantId:account.tenant_id,clientId:account.client_id,accountId:account.id,conversationId:conversation.id,recipientAddress:event.senderAddress});
      if(!associated)throw new Error('Channel conversation association refused');
      await db.query(`UPDATE conversations SET contact_id=$3 WHERE tenant_id=$1 AND id=$2 AND contact_id IS NULL`,[account.tenant_id,conversation.id,identity.contact.id]);
      const inserted=await db.query(`INSERT INTO handoff_messages(tenant_id,conversation_id,sender,text,content_type,external_message_id,status,occurred_at,metadata)
        VALUES($1,$2,'user',$3,$4,$5,'received',$6,$7::jsonb)
        ON CONFLICT (conversation_id,external_message_id) WHERE external_message_id IS NOT NULL DO NOTHING RETURNING id`,
        [account.tenant_id,conversation.id,event.text,event.contentType,event.externalId,event.occurredAt,JSON.stringify({provider:'meta',channel_account_id:account.id,sender_name:event.senderName})]);
      if(inserted.rowCount){
        await db.query(`UPDATE conversations SET last_message_at=GREATEST(last_message_at,$3),
          last_user_message_at=CASE WHEN $3::timestamptz>=date_trunc('second',$4::timestamptz) THEN GREATEST(last_user_message_at,$3) ELSE last_user_message_at END,updated_at=now()
          WHERE tenant_id=$1 AND id=$2`,[account.tenant_id,conversation.id,event.occurredAt,account.last_verified_at]);
        await db.query(`UPDATE contacts SET message_count=message_count+1,last_contact_at=GREATEST(last_contact_at,$4),updated_at=now()
          WHERE tenant_id=$1 AND client_id=$2 AND id=$3`,[account.tenant_id,account.client_id,identity.contact.id,event.occurredAt]);
      }
      // Token/account validation plus an authentic live receiver event prove both directions of setup.
      if(account.state==='verification_pending'&&event.occurredAt.getTime()>=Math.floor(account.last_verified_at!.getTime()/1000)*1000){
        await db.query(`UPDATE inbox_channel_accounts SET state='connected',connected_at=COALESCE(connected_at,now()),disconnected_at=NULL,webhook_verified_at=now(),issue=NULL,updated_at=now() WHERE id=$1`,[account.id]);
        await db.query(`UPDATE inbox_channel_onboarding SET status='completed',step=5,error=NULL,updated_at=now() WHERE account_id=$1 AND status='verification_pending'`,[account.id]);
      }
    }else{
      // A delivery receipt never creates an inbound event or changes last_user_message_at.
      await db.query(`UPDATE handoff_messages m SET
        status=CASE WHEN $5='failed' THEN 'failed' ELSE 'sent' END,
        external_message_id=COALESCE(m.external_message_id,$4),
        failure_code=CASE WHEN $5='failed' THEN 'meta_delivery_failed' ELSE NULL END,
        failure_detail=CASE WHEN $5='failed' THEN 'Meta informó que este mensaje no se entregó.' ELSE NULL END,
        metadata=COALESCE(m.metadata,'{}'::jsonb)||jsonb_build_object('meta_delivery_status',$5::text,'meta_delivery_at',$6::text)
        FROM inbox_channel_conversations cc WHERE m.conversation_id=cc.conversation_id AND cc.account_id=$1 AND cc.tenant_id=$2 AND cc.client_id=$3
          AND m.tenant_id=$2 AND (m.external_message_id=$4 OR m.id=$7::uuid AND m.external_message_id IS NULL) AND m.sender='human_agent'
          AND (m.metadata->>'meta_delivery_at' IS NULL OR m.metadata->>'meta_delivery_at'<=$6::text)
          AND NOT ($5 IN ('sent','failed') AND COALESCE(m.metadata->>'meta_delivery_status','') IN ('read','delivered'))
          AND NOT ($5='delivered' AND COALESCE(m.metadata->>'meta_delivery_status','')='read')`,
        [account.id,account.tenant_id,account.client_id,event.externalId,event.status,event.occurredAt.toISOString(),event.callbackMessageId]);
    }
    await db.query('UPDATE inbox_channel_events SET processed_at=now() WHERE id=$1',[claim.rows[0].id]);
    return 'processed';
  });
}
