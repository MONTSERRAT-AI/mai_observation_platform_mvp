import { createHash } from 'node:crypto';
export const metaObject=(v:unknown):Record<string,unknown>=>v&&typeof v==='object'&&!Array.isArray(v)?v as Record<string,unknown>:{};
export const metaList=(v:unknown):unknown[]=>Array.isArray(v)?v:[];
export interface MetaCoexistenceEvent {
  field:'history'|'smb_app_state_sync'|'smb_message_echoes'|'account_update'|'message_update'|'unsupported_message';
  wabaId:string; phoneNumberId:string|null; value:Record<string,unknown>; occurredAt:Date; key:string;
}
/** These changes deliberately have a separate contract from live customer messages. */
export function parseMetaCoexistenceEvents(payload:unknown,now=new Date()):MetaCoexistenceEvent[]{
  const root=metaObject(payload),events:MetaCoexistenceEvent[]=[];
  if(root.object!=='whatsapp_business_account')return events;
  for(const rawEntry of metaList(root.entry)){
    const entry=metaObject(rawEntry);
    for(const rawChange of metaList(entry.changes)){
      const change=metaObject(rawChange),value=metaObject(change.value),metadata=metaObject(value.metadata);
      // saas-2.5: live `messages` — including edits, deletions and senders without a phone (BSUID) —
      // belong to the single native entry (src/inboxChannels/ingress.ts, design §2). This receiver no
      // longer turns them into `message_update` / `unsupported_message` sync rows; rows already queued
      // under those fields are still applied by coexistenceIngress.applySync.
      if(change.field==='messages')continue;
      if(!['history','smb_app_state_sync','smb_message_echoes','account_update'].includes(String(change.field)))continue;
      // PARTNER_REMOVED's entry id is the partner business, NOT the removed WhatsApp account.
      const waba=change.field==='account_update'?metaObject(value.waba_info).waba_id??entry.id:entry.id;
      if(typeof waba!=='string'||!/^\d{1,80}$/.test(waba))continue;
      const phone=typeof metadata.phone_number_id==='string'&&/^\d{1,80}$/.test(metadata.phone_number_id)?metadata.phone_number_id:null;
      if(change.field!=='account_update'&&(!phone||value.messaging_product!=='whatsapp'))continue;
      const timestamp=typeof entry.time==='number'?new Date(entry.time*1000):now;
      const occurredAt=Number.isFinite(timestamp.getTime())&&timestamp.getTime()<=now.getTime()+60_000?timestamp:now;
      const field=change.field as MetaCoexistenceEvent['field'];
      if(field==='smb_message_echoes'){
        for(const rawMessage of metaList(value.message_echoes)){
          const message=metaObject(rawMessage);
          if(typeof message.id!=='string'||!message.id||message.id.length>240)continue;
          events.push({field,wabaId:waba,phoneNumberId:phone,value:{...value,message_echoes:[message]},occurredAt,key:`${field}:${message.id}`});
        }
        continue;
      }
      events.push({field,wabaId:waba,phoneNumberId:phone,value,occurredAt,key:`${field}:${createHash('sha256').update(JSON.stringify({waba,phone,value})).digest('hex')}`});
    }
  }
  return events;
}
