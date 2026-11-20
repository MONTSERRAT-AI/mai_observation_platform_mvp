import type {PoolClient} from 'pg';
import {createHash} from 'node:crypto';
import {query,withTransaction} from '../client.js';
import {nativeAiUsageReportSchema,nativeUsageIdentitySchema,snapshotNativeAiCost,type NativeAiUsageReport,type NativeUsageIdentity,type NativeAssistantCostSummary,type NativeAssistantUsageTrace} from '../../analytics/nativeAssistantCosts.js';
import type {AiCostPeriod,AiCoverageRow,AiUsageRow} from './llmUsage.js';

export class NativeUsageConflict extends Error {constructor(){super('native_usage_conflict');}}
type Db=Pick<PoolClient,'query'>;
const transaction=<T>(db:PoolClient|undefined,fn:(db:Db)=>Promise<T>)=>db?fn(db):withTransaction(fn);
async function jobScope(db:Db,identity:NativeUsageIdentity):Promise<{n8n_connection_id:string|null}>{
  const i=nativeUsageIdentitySchema.parse(identity);
  const r=await db.query<{n8n_connection_id:string|null}>(`SELECT n8n_connection_id FROM native_assistant_jobs WHERE id=$1 AND tenant_id=$2 AND client_id=$3
    AND channel_account_id=$4 AND conversation_id=$5 AND inbound_message_id=$6 AND assistant_version=$7 AND engine_id=$8`,
    [i.jobId,i.tenantId,i.clientId,i.channelAccountId,i.conversationId,i.inboundMessageId,i.assistantVersion,i.engineId]);
  if(!r.rows[0])throw new NativeUsageConflict();
  return r.rows[0];
}
function sameIdentity(row:Record<string,unknown>,i:NativeUsageIdentity):boolean{
  return row.tenant_id===i.tenantId&&row.client_id===i.clientId&&row.channel_account_id===i.channelAccountId&&row.job_id===i.jobId&&row.assistant_version===i.assistantVersion&&row.attempt_no===i.attempt&&row.engine_id===i.engineId;
}

/** Every monetary fact is attributed from the authorized job, never the workflow owner.
 * Repeated parent/sub-workflow reports add provenance, not another billable call. */
export async function recordNativeAssistantAiUsage(identity:NativeUsageIdentity,report:NativeAiUsageReport,db?:PoolClient):Promise<{kind:'recorded'|'duplicate'|'unconfirmed';id:string|null}>{
  const r=nativeAiUsageReportSchema.parse(report);
  if(Object.keys(identity).some(k=>identity[k as keyof NativeUsageIdentity]!==r.identity[k as keyof NativeUsageIdentity]))throw new NativeUsageConflict();
  return transaction(db,async c=>{
    const job=await jobScope(c,identity);
    const reservation=await c.query<{claimed_at:Date}>(`SELECT claimed_at FROM native_assistant_model_calls WHERE job_id=$1 AND attempt_no=$2 AND call_index=$3 AND execution_id=$4`,[identity.jobId,identity.attempt,r.callIndex,r.parentExecutionId??r.executionId]);
    if(!reservation.rowCount)throw new NativeUsageConflict();
    // n8n reports can arrive late or with a skewed clock. The accounting period and
    // tariff are fixed when MAI authorized this request, never by callback input.
    const occurredAt=reservation.rows[0].claimed_at.toISOString();
    if(!r.providerRequestId&&!r.providerResponseId){
      await recordNativeAssistantExecutionUsage(identity,{executionId:r.executionId,parentExecutionId:r.parentExecutionId,kind:'model_call',status:'unknown',callIndex:r.callIndex,occurredAt},c as PoolClient);
      return{kind:'unconfirmed',id:null};
    }
    const price=snapshotNativeAiCost({...r,occurredAt});
    price.snapshot={...price.snapshot,reportedOccurredAt:r.occurredAt,accountingTimestampSource:'mai_model_call_reservation'};
    const inserted=await c.query<{id:string}>(`INSERT INTO native_assistant_ai_usage(tenant_id,client_id,channel_account_id,conversation_id,inbound_message_id,job_id,assistant_version,attempt_no,call_index,engine_id,n8n_connection_id,
      execution_id,parent_execution_id,provider,provider_request_id,provider_response_id,model,occurred_at,quantities_source,input_tokens,output_tokens,cached_input_tokens,reasoning_output_tokens,service_tier,outcome,cost_usd,tariff_version,tariff_checked_at,tariff_snapshot)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29::jsonb) ON CONFLICT DO NOTHING RETURNING id`,
      [identity.tenantId,identity.clientId,identity.channelAccountId,identity.conversationId,identity.inboundMessageId,identity.jobId,identity.assistantVersion,identity.attempt,r.callIndex,identity.engineId,job.n8n_connection_id,
        r.executionId,r.parentExecutionId??null,r.provider,r.providerRequestId,r.providerResponseId,r.model,occurredAt,r.quantitiesSource,r.inputTokens,r.outputTokens,r.cacheReadInputTokens,r.reasoningOutputTokens,r.serviceTier,r.status,price.usd,price.version,price.checkedAt,JSON.stringify(price.snapshot)]);
    let id=inserted.rows[0]?.id;
    if(!id){
      const old=(await c.query<Record<string,unknown>>(`SELECT * FROM native_assistant_ai_usage WHERE provider=$1 AND (provider_request_id=$2 OR provider_response_id=$3) FOR SHARE`,[r.provider,r.providerRequestId,r.providerResponseId])).rows;
      const nullableNumber=(v:unknown)=>v==null?null:Number(v);
      if(old.length!==1||!sameIdentity(old[0],identity)||old[0].model!==r.model||old[0].call_index!==r.callIndex||nullableNumber(old[0].input_tokens)!==r.inputTokens||nullableNumber(old[0].output_tokens)!==r.outputTokens||nullableNumber(old[0].cached_input_tokens)!==r.cacheReadInputTokens||nullableNumber(old[0].reasoning_output_tokens)!==r.reasoningOutputTokens||nullableNumber((old[0].tariff_snapshot as Record<string,unknown>)?.cacheWriteInputTokens)!==(r.cacheWriteInputTokens??null)||old[0].quantities_source!==r.quantitiesSource||old[0].service_tier!==r.serviceTier||old[0].outcome!==r.status)throw new NativeUsageConflict();
      id=String(old[0].id);
    }
    await c.query(`INSERT INTO native_assistant_ai_usage_reports(usage_id,execution_id,parent_execution_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING`,[id,r.executionId,r.parentExecutionId??null]);
    // This exact execution-to-job association is sufficient to suppress a second legacy derivation.
    await recordNativeAssistantExecutionUsage(identity,{executionId:r.executionId,parentExecutionId:r.parentExecutionId,kind:'model_call',status:r.status,callIndex:r.callIndex,occurredAt},c as PoolClient);
    return{kind:inserted.rowCount?'recorded':'duplicate',id};
  });
}

export interface NativeExecutionUsageEvent {executionId:string;parentExecutionId?:string|null;kind:'dispatch'|'generation'|'model_call'|'tool'|'callback';status:'started'|'succeeded'|'failed'|'unknown';callIndex?:number;occurredAt?:string;durationMs?:number|null}
export async function recordNativeAssistantExecutionUsage(identity:NativeUsageIdentity,event:NativeExecutionUsageEvent,db?:PoolClient):Promise<void>{
  if(!/^[A-Za-z0-9_.:-]{1,240}$/.test(event.executionId)||event.durationMs!=null&&(!Number.isSafeInteger(event.durationMs)||event.durationMs<0))throw new NativeUsageConflict();
  await transaction(db,async c=>{
    const job=await jobScope(c,identity);
    await c.query(`INSERT INTO native_assistant_execution_usage(tenant_id,client_id,channel_account_id,job_id,assistant_version,attempt_no,engine_id,n8n_connection_id,execution_id,parent_execution_id,kind,status,call_index,duration_ms,occurred_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,COALESCE($15::timestamptz,now())) ON CONFLICT DO NOTHING`,
      [identity.tenantId,identity.clientId,identity.channelAccountId,identity.jobId,identity.assistantVersion,identity.attempt,identity.engineId,job.n8n_connection_id,event.executionId,event.parentExecutionId??null,event.kind,event.status,event.callIndex??null,event.durationMs??null,event.occurredAt??null]);
  });
}

export interface NativeDeliveryUsageEvent {messageId:string;providerMessageId:string|null;status:'accepted'|'sent'|'delivered'|'read'|'failed'|'unknown';occurredAt?:string;category?:'service'|'utility'|'marketing'|'authentication'|null;recipientMarket?:string|null;billable?:boolean|null;pricingSource?:'provider'|'policy'|'unknown'}
export async function recordNativeAssistantDeliveryUsage(identity:NativeUsageIdentity,event:NativeDeliveryUsageEvent,db?:PoolClient):Promise<void>{
  await transaction(db,async c=>{
    await jobScope(c,identity);
    const message=await c.query(`SELECT 1 FROM handoff_messages m JOIN inbox_channel_conversations cc ON cc.conversation_id=m.conversation_id AND cc.tenant_id=m.tenant_id
      WHERE m.id=$1 AND m.tenant_id=$2 AND m.conversation_id=$3 AND cc.client_id=$4 AND cc.account_id=$5 AND m.sender='bot'
        AND m.metadata->>'native_assistant_job_id'=$6`,[event.messageId,identity.tenantId,identity.conversationId,identity.clientId,identity.channelAccountId,identity.jobId]);
    if(!message.rowCount)throw new NativeUsageConflict();
    const at=event.occurredAt??new Date().toISOString();
    const tariff=event.billable===true&&event.category&&event.recipientMarket?(await c.query<{version:string;amount:string;currency:string;source_ref:string;effective_from:string;effective_to:string}>(`SELECT version,amount::text,currency,source_ref,to_char(effective_from,'YYYY-MM-DD') effective_from,to_char(effective_to,'YYYY-MM-DD') effective_to FROM native_assistant_meta_tariffs WHERE tenant_id=$1 AND recipient_market=$2 AND category=$3 AND $4::timestamptz::date BETWEEN effective_from AND effective_to`,[identity.tenantId,event.recipientMarket,event.category,at])).rows:[];
    // Missing category, market, effective rate or delivered evidence remains unknown.
    const t=['delivered','read'].includes(event.status)&&tariff.length===1?tariff[0]:null;
    const evidence=createHash('sha256').update(JSON.stringify([event.status,event.providerMessageId,event.category??null,event.recipientMarket??null,event.billable??null,event.pricingSource??'unknown'])).digest('hex');
    await c.query(`INSERT INTO native_assistant_delivery_usage(tenant_id,client_id,channel_account_id,job_id,assistant_version,attempt_no,message_id,provider_message_id,status,category,recipient_market,billable,pricing_source,occurred_at,evidence_key,estimated_amount,currency,tariff_version,tariff_snapshot)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19::jsonb) ON CONFLICT DO NOTHING`,
      [identity.tenantId,identity.clientId,identity.channelAccountId,identity.jobId,identity.assistantVersion,identity.attempt,event.messageId,event.providerMessageId,event.status,event.category??null,event.recipientMarket??null,event.billable??null,event.pricingSource??'unknown',at,evidence,t?.amount??null,t?.currency??null,t?.version??null,JSON.stringify(t?{...t,kind:'estimate',market:event.recipientMarket,category:event.category}:{kind:'unknown',reason:'missing_verified_rate_or_delivered_billable_evidence'})]);
  });
}

/** No inferred owner: exclude only exact tenant/connection/execution evidence already bound to a job. */
export const NATIVE_EXECUTION_ALREADY_ATTRIBUTED=`NOT EXISTS (SELECT 1 FROM native_assistant_execution_usage nx WHERE nx.tenant_id=e.tenant_id
  AND nx.kind<>'dispatch' AND nx.n8n_connection_id=e.n8n_connection_id AND nx.execution_id=e.n8n_execution_id)`;

export async function listNativeAssistantAiUsageRows(p:AiCostPeriod):Promise<AiUsageRow[]>{
  const r=await query<AiUsageRow>(`SELECT u.client_id,c.name AS client_name,c.chart_color,
    'native-assistant:'||u.engine_id||':'||u.client_id::text AS n8n_workflow_id,'Asistente compartido (piloto)' AS workflow_name,
    u.model,u.quantities_source AS usage_source,
    to_char((u.occurred_at AT TIME ZONE $4)::date,'YYYY-MM-DD') AS day,count(DISTINCT (u.job_id,u.attempt_no,u.execution_id))::int AS executions,
    count(*)::int AS calls,COALESCE(sum(u.input_tokens),0)::float8 AS input_tokens,COALESCE(sum(u.output_tokens),0)::float8 AS output_tokens,
    sum(u.cost_usd)::float8 AS snapshot_cost_usd,true AS cost_snapshot,
    bool_or(u.cost_usd IS NULL) AS snapshot_partial,count(*) FILTER(WHERE u.quantities_source='unknown' OR u.input_tokens IS NULL OR u.output_tokens IS NULL)::int AS unknown_token_calls,
    EXISTS(SELECT 1 FROM native_assistant_model_calls m JOIN native_assistant_jobs j ON j.id=m.job_id
      WHERE j.tenant_id=$1 AND j.client_id=u.client_id AND j.engine_id=u.engine_id AND m.claimed_at>=$2 AND m.claimed_at<$3
        AND NOT EXISTS(SELECT 1 FROM native_assistant_ai_usage known WHERE known.job_id=m.job_id AND known.attempt_no=m.attempt_no AND known.call_index=m.call_index)) AS unconfirmed_calls
    FROM native_assistant_ai_usage u JOIN clients c ON c.id=u.client_id AND c.tenant_id=u.tenant_id
    WHERE u.tenant_id=$1 AND u.occurred_at>=$2 AND u.occurred_at<$3 AND ($5::uuid IS NULL OR u.client_id=$5)
    GROUP BY u.client_id,c.name,c.chart_color,u.engine_id,u.model,7,8`,[p.tenantId,p.from,p.to,p.timeZone,p.clientId??null]);
  return r.rows;
}

export async function listNativeAssistantAiCoverage(p:AiCostPeriod):Promise<AiCoverageRow[]>{
  const r=await query<AiCoverageRow>(`WITH runs AS (
    SELECT j.client_id,j.engine_id,m.job_id,m.attempt_no,m.execution_id,
      bool_or(NOT EXISTS(SELECT 1 FROM native_assistant_ai_usage u WHERE u.job_id=m.job_id AND u.attempt_no=m.attempt_no AND u.call_index=m.call_index AND u.quantities_source<>'unknown' AND u.input_tokens IS NOT NULL AND u.output_tokens IS NOT NULL)) AS missing
    FROM native_assistant_model_calls m JOIN native_assistant_jobs j ON j.id=m.job_id
    WHERE j.tenant_id=$1 AND m.claimed_at>=$2 AND m.claimed_at<$3 AND ($4::uuid IS NULL OR j.client_id=$4)
    GROUP BY j.client_id,j.engine_id,m.job_id,m.attempt_no,m.execution_id)
    SELECT 'native-assistant:'||engine_id||':'||client_id::text AS n8n_workflow_id,count(*)::int AS total,count(*)::int AS scanned,count(*) FILTER(WHERE missing)::int AS without_data FROM runs GROUP BY client_id,engine_id`,[p.tenantId,p.from,p.to,p.clientId??null]);
  return r.rows;
}

/** Direct currencies and shared allocations remain separate. No inferred tariff or plan price. */
export async function listNativeAssistantCostSummary(p:AiCostPeriod):Promise<NativeAssistantCostSummary>{
  const args=[p.tenantId,p.from,p.to,p.clientId??null];
  const [ai,reserved,wa,exec,money,rules,estimated,trace,configuration]=await Promise.all([
    query<{reported:number;missing:number;usd:number|null;unpriced:number}>(`SELECT count(*)::int reported,count(*) FILTER(WHERE quantities_source='unknown' OR input_tokens IS NULL OR output_tokens IS NULL)::int missing,sum(cost_usd)::float8 usd,count(*) FILTER(WHERE cost_usd IS NULL)::int unpriced FROM native_assistant_ai_usage WHERE tenant_id=$1 AND occurred_at>=$2 AND occurred_at<$3 AND ($4::uuid IS NULL OR client_id=$4)`,args),
    query<{total:number;missing:number}>(`SELECT count(*)::int total,count(*) FILTER(WHERE NOT EXISTS(SELECT 1 FROM native_assistant_ai_usage u WHERE u.job_id=m.job_id AND u.attempt_no=m.attempt_no AND u.call_index=m.call_index))::int missing FROM native_assistant_model_calls m JOIN native_assistant_jobs j ON j.id=m.job_id WHERE j.tenant_id=$1 AND m.claimed_at>=$2 AND m.claimed_at<$3 AND ($4::uuid IS NULL OR j.client_id=$4)`,args),
    query<{messages:number;delivered:number;free:number;billable:number;unknown:number;unreconciled:number}>(`WITH scoped AS(SELECT * FROM native_assistant_delivery_usage WHERE tenant_id=$1 AND occurred_at>=$2 AND occurred_at<$3 AND ($4::uuid IS NULL OR client_id=$4)),latest AS(
      SELECT tenant_id,client_id,channel_account_id,message_id,bool_or(status IN('delivered','read')) delivered,
        CASE WHEN bool_or(billable=true) AND bool_or(billable=false) THEN NULL ELSE bool_or(billable) END billable,
        bool_or(category='service' AND pricing_source IN('provider','policy')) AND NOT COALESCE(bool_or(billable=true),false) service FROM scoped GROUP BY tenant_id,client_id,channel_account_id,message_id)
      SELECT count(*)::int messages,count(*) FILTER(WHERE delivered)::int delivered,count(*) FILTER(WHERE delivered AND (billable=false OR billable IS NULL AND service))::int free,count(*) FILTER(WHERE delivered AND billable=true)::int billable,count(*) FILTER(WHERE billable IS NULL AND NOT COALESCE(service,false))::int unknown,
      count(*) FILTER(WHERE NOT COALESCE(billable=false OR billable IS NULL AND service,false) AND NOT EXISTS(SELECT 1 FROM native_assistant_charge_reconciliations r WHERE r.tenant_id=latest.tenant_id AND r.client_id=latest.client_id AND r.channel_account_id=latest.channel_account_id AND r.message_id=latest.message_id))::int unreconciled FROM latest`,args),
    query<{executions:number;subexecutions:number;failed:number;dispatches:number}>(`SELECT count(DISTINCT(engine_id,execution_id)) FILTER(WHERE kind<>'dispatch' AND parent_execution_id IS NULL)::int executions,count(DISTINCT(engine_id,execution_id)) FILTER(WHERE kind<>'dispatch' AND parent_execution_id IS NOT NULL)::int subexecutions,count(DISTINCT(engine_id,execution_id)) FILTER(WHERE kind<>'dispatch' AND status='failed')::int failed,count(DISTINCT(engine_id,execution_id)) FILTER(WHERE kind='dispatch')::int dispatches FROM native_assistant_execution_usage WHERE tenant_id=$1 AND occurred_at>=$2 AND occurred_at<$3 AND ($4::uuid IS NULL OR client_id=$4)`,args),
    query<{provider:string;currency:string;amount:number;count:number}>(`SELECT provider,currency,sum(amount)::float8 amount,count(*)::int count FROM native_assistant_charge_reconciliations WHERE tenant_id=$1 AND occurred_at>=$2 AND occurred_at<$3 AND ($4::uuid IS NULL OR client_id=$4) GROUP BY provider,currency`,args),
    query<{clientId:string;resource:string;ruleVersion:string;description:string;fromDay:string;toDay:string;currency:string;amount:number;fullWindow:boolean}>(`SELECT client_id AS "clientId",resource,rule_version AS "ruleVersion",rule_description AS description,to_char(from_day,'YYYY-MM-DD') AS "fromDay",to_char(to_day,'YYYY-MM-DD') AS "toDay",currency,allocated_amount::float8 amount,
      from_day>=($2::timestamptz AT TIME ZONE 'America/Bogota')::date AND to_day<($3::timestamptz AT TIME ZONE 'America/Bogota')::date AS "fullWindow"
      FROM native_assistant_shared_allocations WHERE tenant_id=$1 AND to_day>=($2::timestamptz AT TIME ZONE 'America/Bogota')::date AND from_day<($3::timestamptz AT TIME ZONE 'America/Bogota')::date AND ($4::uuid IS NULL OR client_id=$4) ORDER BY resource,rule_version`,args),
    query<{currency:string;amount:number;count:number}>(`WITH priced AS(SELECT DISTINCT ON(channel_account_id,message_id) * FROM native_assistant_delivery_usage u WHERE tenant_id=$1 AND occurred_at>=$2 AND occurred_at<$3 AND ($4::uuid IS NULL OR client_id=$4) AND estimated_amount IS NOT NULL AND NOT EXISTS(SELECT 1 FROM native_assistant_charge_reconciliations r WHERE r.tenant_id=u.tenant_id AND r.channel_account_id=u.channel_account_id AND r.message_id=u.message_id) ORDER BY channel_account_id,message_id,occurred_at DESC) SELECT currency,sum(estimated_amount)::float8 amount,count(*)::int count FROM priced GROUP BY currency`,args),
    readUsageTrace(p),
    query<{configured:boolean}>(`SELECT EXISTS(SELECT 1 FROM native_assistant_accounts WHERE tenant_id=$1 AND ($2::uuid IS NULL OR client_id=$2)) configured`,[p.tenantId,p.clientId??null]),
  ]);
  const a=ai.rows[0],r=reserved.rows[0],w=wa.rows[0],e=exec.rows[0];
  const shared=new Map<string,{currency:string;amount:number;count:number;source:'shared_allocated'}>();
  for(const rule of rules.rows){if(!rule.fullWindow)continue;const group=shared.get(rule.currency)??{currency:rule.currency,amount:0,count:0,source:'shared_allocated'};group.amount+=rule.amount;group.count++;shared.set(rule.currency,group);}
  const reconciled=(provider:string)=>money.rows.filter(x=>x.provider===provider).map(({provider:_provider,...x})=>({...x,source:'reconciled' as const}));
  return{configured:configuration.rows[0].configured,trace,ai:{reportedCalls:a.reported,callsMissingQuantities:a.missing,reservedCalls:r.total,unreportedCalls:r.missing,estimatedUsd:a.usd,unpricedCalls:a.unpriced,reconciledMoney:reconciled('openai')},whatsapp:{messages:w.messages,delivered:w.delivered,free:w.free,billable:w.billable,pricingUnknown:w.unknown,unreconciled:w.unreconciled,money:reconciled('meta'),estimatedMoney:estimated.rows.map(x=>({...x,source:'estimated' as const}))},n8n:{executions:e.executions,subexecutions:e.subexecutions,failed:e.failed,dispatches:e.dispatches,allocationConfigured:rules.rows.length>0,money:[...shared.values()]},sharedRules:rules.rows,commercialPlan:{status:'not_configured',note:'El precio del plan MAI es independiente del consumo y no está configurado por este piloto.'}};
}

async function readUsageTrace(p:Pick<AiCostPeriod,'tenantId'|'clientId'> & Partial<Pick<AiCostPeriod,'from'|'to'>>,jobId?:string):Promise<NativeAssistantUsageTrace[]>{
  const r=await query<NativeAssistantUsageTrace>(`SELECT u.id,u.job_id AS "jobId",u.client_id AS "clientId",u.channel_account_id AS "channelAccountId",u.conversation_id AS "conversationId",u.inbound_message_id AS "inboundMessageId",u.assistant_version AS "assistantVersion",u.attempt_no AS attempt,
    u.execution_id AS "executionId",u.parent_execution_id AS "parentExecutionId",u.provider,u.provider_request_id AS "requestId",u.provider_response_id AS "responseId",u.model,u.input_tokens::float8 AS "inputTokens",u.output_tokens::float8 AS "outputTokens",u.quantities_source AS "quantitiesSource",u.cost_usd::float8 AS "estimatedUsd",u.tariff_version AS "tariffVersion",to_char(u.occurred_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "occurredAt",
    u.cached_input_tokens::float8 AS "cachedInputTokens",(u.tariff_snapshot->>'cacheWriteInputTokens')::float8 AS "cacheWriteInputTokens",u.reasoning_output_tokens::float8 AS "reasoningOutputTokens",u.service_tier AS "serviceTier",u.tariff_snapshot->>'reason' AS "pricingReason",
    ARRAY(SELECT DISTINCT d.message_id::text FROM native_assistant_delivery_usage d WHERE d.tenant_id=u.tenant_id AND d.client_id=u.client_id AND d.job_id=u.job_id AND d.attempt_no=u.attempt_no) AS "messageIds"
    FROM native_assistant_ai_usage u WHERE u.tenant_id=$1 AND ($2::uuid IS NULL OR u.client_id=$2) AND ($3::timestamptz IS NULL OR u.occurred_at>=$3) AND ($4::timestamptz IS NULL OR u.occurred_at<$4) AND ($5::uuid IS NULL OR u.job_id=$5)
    ORDER BY u.occurred_at DESC,u.id LIMIT 50`,[p.tenantId,p.clientId??null,p.from??null,p.to??null,jobId??null]);return r.rows;
}
/** Caller applies the same analytics.view/tenant scope as Costos. No prompts, keys or bodies. */
export async function listNativeAssistantJobUsage(tenantId:string,clientId:string,jobId:string):Promise<NativeAssistantUsageTrace[]>{return readUsageTrace({tenantId,clientId},jobId);}

/** Verified rate-card ingestion, not a live guess. No overlapping tariff windows. */
export async function registerNativeAssistantMetaTariff(input:{tenantId:string;version:string;recipientMarket:string;category:'utility'|'marketing'|'authentication';currency:string;amount:string;effectiveFrom:string;effectiveTo:string;sourceRef:string;actorUserId:string}):Promise<void>{
  if(!/^[A-Z]{3}$/.test(input.currency)||!/^\d{1,12}(?:\.\d{1,12})?$/.test(input.amount)||!input.version||input.version.length>160||!input.recipientMarket||input.recipientMarket.length>100||!/^\d{4}-\d{2}-\d{2}$/.test(input.effectiveFrom)||!/^\d{4}-\d{2}-\d{2}$/.test(input.effectiveTo)||input.effectiveTo<input.effectiveFrom||!input.sourceRef.trim()||input.sourceRef.length>300)throw new NativeUsageConflict();
  await withTransaction(async c=>{
    await c.query(`SELECT pg_advisory_xact_lock(hashtextextended($1,0))`,[`${input.tenantId}:meta:${input.recipientMarket}:${input.category}`]);
    const exists=await c.query(`SELECT 1 FROM native_assistant_meta_tariffs WHERE tenant_id=$1 AND recipient_market=$2 AND category=$3 AND effective_from<=$5::date AND effective_to>=$4::date`,[input.tenantId,input.recipientMarket,input.category,input.effectiveFrom,input.effectiveTo]);if(exists.rowCount)throw new NativeUsageConflict();
    await c.query(`INSERT INTO native_assistant_meta_tariffs(tenant_id,version,recipient_market,category,currency,amount,effective_from,effective_to,source_ref,recorded_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,[input.tenantId,input.version,input.recipientMarket,input.category,input.currency,input.amount,input.effectiveFrom,input.effectiveTo,input.sourceRef.trim(),input.actorUserId]);
  });
}

/** Operator invoice ingestion primitive. Its web action separately requires agency full access. */
export async function reconcileNativeAssistantCharge(input:{tenantId:string;clientId:string;channelAccountId:string;provider:'meta'|'openai';usageId?:string;messageId?:string;providerLineId:string;sourceRef:string;currency:string;amount:string;occurredAt:string;actorUserId:string}):Promise<'recorded'|'duplicate'>{
  if(input.provider!=='meta'&&input.provider!=='openai'||(input.provider==='meta'?!input.messageId||input.usageId!==undefined:!input.usageId||input.messageId!==undefined))throw new NativeUsageConflict();
  if(!/^[A-Z]{3}$/.test(input.currency)||!/^\d{1,12}(?:\.\d{1,12})?$/.test(input.amount)||!input.sourceRef.trim()||input.sourceRef.length>300||!input.providerLineId.trim()||input.providerLineId.length>240)throw new NativeUsageConflict();
  return withTransaction(async c=>{
    const target=input.provider==='meta'?await c.query(`SELECT 1 FROM native_assistant_delivery_usage WHERE tenant_id=$1 AND client_id=$2 AND channel_account_id=$3 AND message_id=$4`,[input.tenantId,input.clientId,input.channelAccountId,input.messageId]):await c.query(`SELECT 1 FROM native_assistant_ai_usage WHERE tenant_id=$1 AND client_id=$2 AND channel_account_id=$3 AND id=$4`,[input.tenantId,input.clientId,input.channelAccountId,input.usageId]);
    if(!target.rowCount)throw new NativeUsageConflict();
    const inserted=await c.query(`INSERT INTO native_assistant_charge_reconciliations(tenant_id,client_id,channel_account_id,provider,usage_id,message_id,provider_line_id,source_ref,currency,amount,occurred_at,recorded_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT DO NOTHING RETURNING id`,[input.tenantId,input.clientId,input.channelAccountId,input.provider,input.usageId??null,input.messageId??null,input.providerLineId,input.sourceRef.trim(),input.currency,input.amount,input.occurredAt,input.actorUserId]);
    if(inserted.rowCount)return'recorded';
    const old=await c.query(`SELECT 1 FROM native_assistant_charge_reconciliations WHERE tenant_id=$1 AND provider=$2 AND provider_line_id=$3 AND client_id=$4 AND channel_account_id=$5 AND usage_id IS NOT DISTINCT FROM $6::uuid AND message_id IS NOT DISTINCT FROM $7::uuid AND currency=$8 AND amount=$9::numeric`,[input.tenantId,input.provider,input.providerLineId,input.clientId,input.channelAccountId,input.usageId??null,input.messageId??null,input.currency,input.amount]);
    if(!old.rowCount)throw new NativeUsageConflict();return'duplicate';
  });
}

/** Explicit fixed weights only; serializes a pool/rule to prevent concurrent over-allocation. */
export async function allocateNativeAssistantSharedCost(input:{tenantId:string;poolKey:string;ruleVersion:string;description:string;resource:'n8n'|'infrastructure';fromDay:string;toDay:string;currency:string;poolAmount:string;actorUserId:string;shares:Array<{clientId:string;weight:string}>}):Promise<void>{
  if(!/^[A-Z]{3}$/.test(input.currency)||!/^\d{1,12}(?:\.\d{1,12})?$/.test(input.poolAmount)||!input.shares.length||new Set(input.shares.map(s=>s.clientId)).size!==input.shares.length||!input.description.trim()||input.description.length>300||!input.poolKey||input.poolKey.length>160||!input.ruleVersion||input.ruleVersion.length>160||!/^\d{4}-\d{2}-\d{2}$/.test(input.fromDay)||!/^\d{4}-\d{2}-\d{2}$/.test(input.toDay)||input.toDay<input.fromDay||input.shares.some(s=>!/^0?\.\d{1,12}$|^1(?:\.0{1,12})?$/.test(s.weight)))throw new NativeUsageConflict();
  await withTransaction(async c=>{
    await c.query(`SELECT pg_advisory_xact_lock(hashtextextended($1,0))`,[`${input.tenantId}:${input.poolKey}`]);
    const sum=await c.query<{total:string}>(`SELECT sum(x::numeric)::text total FROM unnest($1::text[]) x`,[input.shares.map(s=>s.weight)]);
    if(Number(sum.rows[0].total)>1||Number(sum.rows[0].total)<=0)throw new NativeUsageConflict();
    const clients=await c.query(`SELECT id FROM clients WHERE tenant_id=$1 AND id=ANY($2::uuid[]) AND is_default=false`,[input.tenantId,input.shares.map(s=>s.clientId)]);if(clients.rowCount!==input.shares.length)throw new NativeUsageConflict();
    const existing=await c.query(`SELECT 1 FROM native_assistant_shared_allocations WHERE tenant_id=$1 AND pool_key=$2 AND from_day<=$4::date AND to_day>=$3::date`,[input.tenantId,input.poolKey,input.fromDay,input.toDay]);
    if(existing.rowCount)throw new NativeUsageConflict();
    for(const share of input.shares)await c.query(`INSERT INTO native_assistant_shared_allocations(tenant_id,client_id,pool_key,rule_version,rule_description,resource,from_day,to_day,currency,pool_amount,weight,allocated_amount,recorded_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$10::numeric*$11::numeric,$12)`,[input.tenantId,share.clientId,input.poolKey,input.ruleVersion,input.description.trim(),input.resource,input.fromDay,input.toDay,input.currency,input.poolAmount,share.weight,input.actorUserId]);
  });
}
