import {z} from 'zod';
const amount=z.string().regex(/^\d{1,12}(?:\.\d{1,12})?$/);
const day=z.iso.date();
const currency=z.string().regex(/^[A-Z]{3}$/);
const label=z.string().trim().min(1).max(160);
/** Operator-only evidence; tenant and actor are always supplied by the authenticated server. */
export const nativeCostRecordSchema=z.discriminatedUnion('kind',[
  z.object({kind:z.literal('meta_tariff'),version:label,recipientMarket:z.string().trim().min(1).max(100),category:z.enum(['utility','marketing','authentication']),currency,amount,effectiveFrom:day,effectiveTo:day,sourceRef:z.string().trim().min(1).max(300)}).strict(),
  z.object({kind:z.literal('charge'),clientId:z.uuid(),channelAccountId:z.uuid(),provider:z.enum(['meta','openai']),usageId:z.uuid().optional(),messageId:z.uuid().optional(),providerLineId:z.string().trim().min(1).max(240),sourceRef:z.string().trim().min(1).max(300),currency,amount,occurredAt:z.iso.datetime()}).strict(),
  z.object({kind:z.literal('shared_allocation'),poolKey:label,ruleVersion:label,description:z.string().trim().min(1).max(300),resource:z.enum(['n8n','infrastructure']),fromDay:day,toDay:day,currency,poolAmount:amount,shares:z.array(z.object({clientId:z.uuid(),weight:z.string().regex(/^0?\.\d{1,12}$|^1(?:\.0{1,12})?$/)}).strict()).min(1).max(200)}).strict(),
]).refine(x=>x.kind!=='charge'||(x.provider==='meta'?x.messageId!==undefined&&x.usageId===undefined:x.usageId!==undefined&&x.messageId===undefined),'Use exactly the identifier corresponding to the provider');
