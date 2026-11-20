import {z} from 'zod';
import {LLM_PRICES,priceKeyFor} from './llmPricing.js';

const identifier=z.string().min(1).max(240).regex(/^[A-Za-z0-9_.:-]+$/);
const quantity=z.number().int().min(0).max(1_000_000_000).nullable();
export const nativeUsageIdentitySchema=z.object({tenantId:z.uuid(),clientId:z.uuid(),channelAccountId:z.uuid(),conversationId:z.uuid(),inboundMessageId:z.uuid(),jobId:z.uuid(),assistantVersion:z.string().min(1).max(160),attempt:z.number().int().min(1),engineId:z.string().min(1).max(160)}).strict();
export type NativeUsageIdentity=z.infer<typeof nativeUsageIdentitySchema>;
export const nativeAiUsageReportSchema=z.object({
  version:z.literal(1),identity:nativeUsageIdentitySchema,provider:z.literal('openai'),
  executionId:identifier,parentExecutionId:identifier.nullable().optional(),
  providerRequestId:identifier.nullable(),providerResponseId:identifier.nullable(),model:z.string().min(1).max(200).nullable(),
  inputTokens:quantity,outputTokens:quantity,cacheReadInputTokens:quantity,reasoningOutputTokens:quantity,
  cacheWriteInputTokens:quantity.optional(),
  quantitiesSource:z.enum(['provider','estimate','unknown']),occurredAt:z.iso.datetime(),callIndex:z.union([z.literal(1),z.literal(2)]),
  status:z.enum(['succeeded','failed','unknown']),serviceTier:z.enum(['standard','priority','flex','batch','unknown']).default('unknown'),
}).strict().refine(x=>x.cacheReadInputTokens===null||x.inputTokens===null||x.cacheReadInputTokens<=x.inputTokens,'Cached input cannot exceed input tokens')
  .refine(x=>x.reasoningOutputTokens===null||x.outputTokens===null||x.reasoningOutputTokens<=x.outputTokens,'Reasoning is included in output, never added twice');
export type NativeAiUsageReport=z.infer<typeof nativeAiUsageReportSchema>;

/** A price is a dated server-side snapshot, never a monetary amount proposed by n8n.
 * The existing closed price catalog publishes a checked date, not an effective date.
 * Therefore we decline to apply it before that date or outside its documented tier/context. */
export function snapshotNativeAiCost(r:NativeAiUsageReport):{usd:number|null;version:string|null;checkedAt:string|null;snapshot:Record<string,unknown>} {
  const key=priceKeyFor(r.model),price=key?LLM_PRICES[key]:null;
  const reason=!price?'unknown_model':r.quantitiesSource==='unknown'||r.inputTokens===null||r.outputTokens===null?'missing_quantities':r.serviceTier!=='standard'?'unsupported_service_tier':(r.cacheWriteInputTokens??0)>0?'cache_write_rate_unavailable':r.inputTokens>272000?'long_context_not_priced':r.occurredAt.slice(0,10)<price.checkedAt?'before_checked_tariff':r.cacheReadInputTokens!==null&&price.cachedInPerM===null?'cached_rate_unavailable':null;
  const version=price&&key?`llm-list:${key}:${price.checkedAt}`:null;
  const snapshot={currency:'USD',kind:'estimate',source:'https://developers.openai.com/api/docs/pricing',effectiveFrom:null,checkedAt:price?.checkedAt??null,modelKey:key,rates:price?{inputPerMillion:price.inPerM,cachedInputPerMillion:price.cachedInPerM,outputPerMillion:price.outPerM}:null,serviceTier:r.serviceTier,reason,cacheSplitKnown:r.cacheReadInputTokens!==null,cacheWriteInputTokens:r.cacheWriteInputTokens??null,reasoningIncludedInOutput:true};
  if(reason||!price||r.inputTokens===null||r.outputTokens===null)return{usd:null,version,checkedAt:price?.checkedAt??null,snapshot};
  const cached=r.cacheReadInputTokens??0;
  const usd=((r.inputTokens-cached)*price.inPerM+cached*(price.cachedInPerM??price.inPerM)+r.outputTokens*price.outPerM)/1e6;
  return{usd:Number(usd.toFixed(12)),version,checkedAt:price.checkedAt,snapshot};
}

export interface NativeMoneyGroup {currency:string;amount:number;source:'reconciled'|'estimated'|'shared_allocated';count:number}
export interface NativeAssistantUsageTrace {
  id:string;jobId:string;clientId:string;channelAccountId:string;conversationId:string;inboundMessageId:string;assistantVersion:string;attempt:number;
  executionId:string;parentExecutionId:string|null;provider:string;requestId:string|null;responseId:string|null;model:string|null;
  inputTokens:number|null;outputTokens:number|null;quantitiesSource:string;estimatedUsd:number|null;tariffVersion:string|null;occurredAt:string;messageIds:string[];
  cachedInputTokens:number|null;cacheWriteInputTokens:number|null;reasoningOutputTokens:number|null;serviceTier:string;pricingReason:string|null;
}
export interface NativeAssistantCostSummary {
  configured:boolean;
  trace:NativeAssistantUsageTrace[];
  ai:{reportedCalls:number;callsMissingQuantities:number;reservedCalls:number;unreportedCalls:number;estimatedUsd:number|null;unpricedCalls:number;reconciledMoney:NativeMoneyGroup[]};
  whatsapp:{messages:number;delivered:number;free:number;billable:number;pricingUnknown:number;unreconciled:number;money:NativeMoneyGroup[];estimatedMoney:NativeMoneyGroup[]};
  n8n:{executions:number;subexecutions:number;failed:number;dispatches:number;allocationConfigured:boolean;money:NativeMoneyGroup[]};
  sharedRules:Array<{clientId:string;resource:string;ruleVersion:string;description:string;fromDay:string;toDay:string;currency:string;amount:number;fullWindow?:boolean}>;
  commercialPlan:{status:'not_configured';note:string};
}

export function hasNativeAssistantCostData(s:NativeAssistantCostSummary):boolean{
  return s.configured||s.ai.reportedCalls>0||s.ai.reservedCalls>0||s.whatsapp.messages>0||s.n8n.executions>0||s.n8n.subexecutions>0||s.n8n.dispatches>0||s.sharedRules.length>0||s.ai.reconciledMoney.length>0||s.whatsapp.money.length>0||s.whatsapp.estimatedMoney.length>0;
}
