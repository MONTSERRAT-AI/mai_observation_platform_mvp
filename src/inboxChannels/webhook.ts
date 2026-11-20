import { createHmac, timingSafeEqual } from 'node:crypto';

export function verifyMetaWebhookSignature(rawBody:string|Uint8Array,header:string|null,appSecret:string):boolean{
  if(!/^sha256=[a-f0-9]{64}$/i.test(header??'')||!appSecret)return false;
  const supplied=Buffer.from(header!.slice(7),'hex');
  const expected=createHmac('sha256',appSecret).update(rawBody).digest();
  return supplied.length===expected.length&&timingSafeEqual(supplied,expected);
}
export interface MetaInboundMessage {
  kind:'message';phoneNumberId:string;wabaId:string;externalId:string;senderAddress:string;senderName:string|null;
  text:string;contentType:string;occurredAt:Date;
}
export interface MetaDeliveryStatus {
  kind:'status';phoneNumberId:string;wabaId:string;externalId:string;status:'sent'|'delivered'|'read'|'failed';occurredAt:Date;
  callbackMessageId:string|null;
  pricing?:{category:'service'|'utility'|'marketing'|'authentication'|null;billable:boolean|null;pricingModel:string|null;recipientMarket:null};
}
const obj=(v:unknown):Record<string,unknown>=>v&&typeof v==='object'&&!Array.isArray(v)?v as Record<string,unknown>:{};
const list=(v:unknown):unknown[]=>Array.isArray(v)?v:[];
/** Live messages only. Echo/history/contact-sync events never advance the service window. */
export function parseMetaWebhookEvents(payload:unknown,now=new Date()):(MetaInboundMessage|MetaDeliveryStatus)[]{
  const root=obj(payload);
  if(root.object!=='whatsapp_business_account')return [];
  const events:(MetaInboundMessage|MetaDeliveryStatus)[]=[];
  for(const e of list(root.entry)){
    const entry=obj(e);
    if(typeof entry.id!=='string'||!/^\d+$/.test(entry.id))continue;
    for(const c of list(entry.changes)){
      const change=obj(c);
      if(change.field!=='messages')continue;
      const value=obj(change.value),metadata=obj(value.metadata);
      if(value.messaging_product!=='whatsapp'||typeof metadata.phone_number_id!=='string'||!/^\d+$/.test(metadata.phone_number_id))continue;
      const base={phoneNumberId:metadata.phone_number_id,wabaId:entry.id};
      for(const item of list(value.messages)){
        const m=obj(item),at=new Date(Number(m.timestamp)*1000);
        // Updates are preserved by the separate non-live receiver. They are not new customer turns.
        if(m.type==='edit'||m.type==='revoke')continue;
        if(typeof m.id!=='string'||m.id.length>240||!m.id||typeof m.from!=='string'||! /^[1-9]\d{6,14}$/.test(m.from)||
          !Number.isFinite(at.getTime())||at.getTime()>now.getTime()+60_000||typeof m.type!=='string'||m.type.length>30)continue;
        const contact=list(value.contacts).map(obj).find(ct=>ct.wa_id===m.from);
        const profile=obj(contact?.profile);
        const body=obj(m[m.type]);
        const text=m.type==='text'&&typeof body.body==='string'?body.body.slice(0,16_000):
          typeof body.caption==='string'?body.caption.slice(0,16_000):`[${({image:'Imagen',audio:'Audio',video:'Video',document:'Documento',sticker:'Sticker',location:'Ubicación',contacts:'Contacto',interactive:'Respuesta interactiva',button:'Respuesta'} as Record<string,string>)[m.type]??'Mensaje no textual'}]`;
        events.push({...base,kind:'message',externalId:m.id,senderAddress:m.from,senderName:typeof profile.name==='string'?profile.name.slice(0,160):null,text,contentType:m.type,occurredAt:at});
      }
      for(const item of list(value.statuses)){
        const s=obj(item),at=new Date(Number(s.timestamp)*1000);
        if(typeof s.id!=='string'||!s.id||s.id.length>240||!['sent','delivered','read','failed'].includes(s.status as string)||!Number.isFinite(at.getTime())||at.getTime()>now.getTime()+60_000)continue;
        const callback=typeof s.biz_opaque_callback_data==='string'&&/^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i.test(s.biz_opaque_callback_data)?s.biz_opaque_callback_data:null;
        const p=obj(s.pricing),category=['service','utility','marketing','authentication'].includes(String(p.category))?p.category as 'service'|'utility'|'marketing'|'authentication':null;
        const pricing=s.pricing?{category,billable:typeof p.billable==='boolean'?p.billable:null,pricingModel:typeof p.pricing_model==='string'?p.pricing_model.slice(0,40):null,recipientMarket:null}:undefined;
        events.push({...base,kind:'status',externalId:s.id,status:s.status as MetaDeliveryStatus['status'],occurredAt:at,callbackMessageId:callback,...(pricing?{pricing}:{})});
      }
    }
  }
  return events;
}
