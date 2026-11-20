import {strict as assert} from 'node:assert';
import {randomUUID} from 'node:crypto';
import {after,test} from 'node:test';
import {query} from '../../src/db/client.js';
import {recordNativeAssistantAiUsage,recordNativeAssistantExecutionUsage,recordNativeAssistantDeliveryUsage,listNativeAssistantCostSummary,reconcileNativeAssistantCharge,allocateNativeAssistantSharedCost,registerNativeAssistantMetaTariff} from '../../src/db/repositories/nativeAssistantUsage.js';
import {listAiUsageRows,listAiCoverage} from '../../src/db/repositories/llmUsage.js';
import {deriveLlmUsageForExecutionIds} from '../../src/analytics/deriveLlmUsage.js';
import type {NativeAiUsageReport,NativeUsageIdentity} from '../../src/analytics/nativeAssistantCosts.js';
import {cleanupTenant,closeDb,seedScenario,seedMember,seedWorkflow} from './fixtures.js';

const tenants:string[]=[];
after(async()=>{for(const id of tenants)await cleanupTenant(id);await closeDb();});
const at='2026-11-19T15:00:00.000Z';
async function setup(options:{scenario?:Awaited<ReturnType<typeof seedScenario>>;clientId?:string;connectionId?:string}={}){
  const original=options.scenario??await seedScenario();if(!options.scenario)tenants.push(original.tenantId);
  const s={...original,clientId:options.clientId??original.clientId};const actor=await seedMember(s.tenantId);
  const connectionId=options.connectionId??(await seedWorkflow(s.tenantId,s.clientId,'shared-native-test')).connectionId;
  const account=(await query<{id:string}>(`INSERT INTO inbox_channel_accounts(tenant_id,client_id,kind,label) VALUES($1,$2,'whatsapp','Piloto sintético') RETURNING id`,[s.tenantId,s.clientId])).rows[0].id;
  const conversation=(await query<{id:string}>(`INSERT INTO conversations(tenant_id,n8n_workflow_id,conversation_ref) VALUES($1,'shared-native-test',$2) RETURNING id`,[s.tenantId,randomUUID()])).rows[0].id;
  await query(`INSERT INTO inbox_channel_conversations(tenant_id,client_id,account_id,conversation_id,recipient_address) VALUES($1,$2,$3,$4,'573000000001')`,[s.tenantId,s.clientId,account,conversation]);
  const inbound=(await query<{id:string}>(`INSERT INTO handoff_messages(tenant_id,conversation_id,sender,text,status,occurred_at) VALUES($1,$2,'user','Prueba sintética','received',$3) RETURNING id`,[s.tenantId,conversation,at])).rows[0].id;
  const job=(await query<{id:string}>(`INSERT INTO native_assistant_jobs(tenant_id,client_id,channel_account_id,conversation_id,inbound_message_id,assistant_version,account_revision,engine_id,n8n_connection_id,model,max_output_tokens,max_input_bytes,max_reply_chars,expires_at) VALUES($1,$2,$3,$4,$5,'test-v1',1,'test-engine',$6,'gpt-5.6-terra',400,16384,1500,now()+interval '15 minutes') RETURNING id`,[s.tenantId,s.clientId,account,conversation,inbound,connectionId])).rows[0].id;
  await query(`INSERT INTO native_assistant_attempts(job_id,attempt_no,expires_at) VALUES($1,1,now()+interval '15 minutes'),($1,2,now()+interval '15 minutes')`,[job]);
  for(const [attempt,index] of [[1,1],[1,2],[2,1]])await query(`INSERT INTO native_assistant_model_calls(job_id,attempt_no,call_index,execution_id,claimed_at,quota_day,reserved_tokens) VALUES($1,$2,$3,'parent',$4,'2026-11-19',16784)`,[job,attempt,index,at]);
  const identity:NativeUsageIdentity={tenantId:s.tenantId,clientId:s.clientId,channelAccountId:account,conversationId:conversation,inboundMessageId:inbound,jobId:job,assistantVersion:'test-v1',attempt:1,engineId:'test-engine'};
  const report:NativeAiUsageReport={version:1,identity,executionId:'parent',provider:'openai',providerRequestId:`req_${randomUUID()}`,providerResponseId:`resp_${randomUUID()}`,model:'gpt-5.6-terra',inputTokens:100,outputTokens:20,cacheReadInputTokens:10,reasoningOutputTokens:5,quantitiesSource:'provider',occurredAt:at,callIndex:1,status:'succeeded',serviceTier:'standard'};
  const period={tenantId:s.tenantId,from:new Date('2026-11-01T05:00:00Z'),to:new Date('2026-12-01T05:00:00Z'),timeZone:'America/Bogota'};
  return{s,actor,connectionId,identity,report,period};
}

test('immutable pilot attribution, actual-request dedup, distinct charged retries and unknown reservations',async()=>{
  const {s,identity:i,report:r,period:p,connectionId}=await setup();
  assert.equal((await recordNativeAssistantAiUsage(i,r)).kind,'recorded');
  assert.equal((await recordNativeAssistantAiUsage(i,{...r,executionId:'child',parentExecutionId:'parent'})).kind,'duplicate','parent/subworkflow repeat only adds evidence');
  await recordNativeAssistantAiUsage(i,{...r,providerRequestId:`req_${randomUUID()}`,providerResponseId:`resp_${randomUUID()}`});
  const next={...i,attempt:2};await recordNativeAssistantAiUsage(next,{...r,identity:next,providerRequestId:`req_${randomUUID()}`,providerResponseId:`resp_${randomUUID()}`});
  const unknown={...r,callIndex:2 as const,providerRequestId:null,providerResponseId:null,inputTokens:null,outputTokens:null,cacheReadInputTokens:null,reasoningOutputTokens:null,quantitiesSource:'unknown' as const,status:'unknown' as const};
  assert.equal((await recordNativeAssistantAiUsage(i,unknown)).kind,'unconfirmed');
  await assert.rejects(recordNativeAssistantAiUsage({...i,clientId:s.otherClientId},{...r,identity:{...i,clientId:s.otherClientId}}),/native_usage_conflict/);
  await assert.rejects(recordNativeAssistantAiUsage(i,{...r,inputTokens:999}),/native_usage_conflict/);
  await assert.rejects(query(`UPDATE native_assistant_ai_usage SET client_id=$1 WHERE job_id=$2`,[s.otherClientId,i.jobId]),/immutable/);
  const execution=(await query<{id:string}>(`INSERT INTO executions(tenant_id,n8n_connection_id,n8n_execution_id,n8n_workflow_id,status,started_at,raw_data) VALUES($1,$2,'parent','shared-native-test','success',$3,$4::jsonb) RETURNING id`,[s.tenantId,connectionId,at,JSON.stringify({resultData:{runData:{M:[{data:{ai_languageModel:[[{json:{usage:{input_tokens:100,output_tokens:20},model:'gpt-5.6-terra'}}]]}}]}}})])).rows[0].id;
  await deriveLlmUsageForExecutionIds({tenantId:s.tenantId,executionIds:[execution]});
  await query(`UPDATE workflows SET client_id=$1 WHERE tenant_id=$2 AND n8n_workflow_id='shared-native-test'`,[s.otherClientId,s.tenantId]);
  const rows=await listAiUsageRows(p);assert.equal(rows.reduce((n,x)=>n+x.calls,0),3,'legacy derivation of same engine execution is suppressed');
  assert.ok(rows.every(x=>x.client_id===s.clientId),'changing workflow owner cannot reattribute historical pilot usage');
  assert.equal((await listAiUsageRows({...p,clientId:s.otherClientId})).length,0);
  const summary=await listNativeAssistantCostSummary(p);assert.equal(summary.ai.reportedCalls,3);assert.equal(summary.ai.reservedCalls,3);assert.equal(summary.ai.unreportedCalls,1);
  assert.equal((await listAiCoverage(p)).reduce((n,x)=>n+x.without_data,0),1);
  const none=await listAiUsageRows({...p,tenantId:randomUUID()});assert.deepEqual(none,[]);
});

test('two businesses, same recipient and engine: separate accounts, traces and costs',async()=>{
  const a=await setup(),b=await setup({scenario:a.s,clientId:a.s.otherClientId,connectionId:a.connectionId});
  await query(`UPDATE native_assistant_model_calls SET execution_id='parent-b' WHERE job_id=$1`,[b.identity.jobId]);
  await recordNativeAssistantAiUsage(a.identity,a.report);
  await assert.rejects(recordNativeAssistantAiUsage(b.identity,{...b.report,executionId:'parent-b',providerRequestId:a.report.providerRequestId,providerResponseId:a.report.providerResponseId}),/native_usage_conflict/,'a provider request cannot be reassigned to another account');
  await recordNativeAssistantAiUsage(b.identity,{...b.report,executionId:'parent-b'});
  const left=await listNativeAssistantCostSummary({...a.period,clientId:a.s.clientId}),right=await listNativeAssistantCostSummary({...a.period,clientId:a.s.otherClientId});
  assert.equal(left.ai.reportedCalls,1);assert.equal(right.ai.reportedCalls,1);assert.equal(left.trace.length,1);assert.equal(right.trace.length,1);
  assert.equal(left.trace[0].channelAccountId,a.identity.channelAccountId);assert.equal(right.trace[0].channelAccountId,b.identity.channelAccountId);
  assert.notEqual(left.trace[0].conversationId,right.trace[0].conversationId);
  const rows=await listAiUsageRows(a.period);assert.equal(new Set(rows.map(r=>r.n8n_workflow_id)).size,2,'presentation keeps shared engine separate per business');
});

test('known request with missing quantities is null; repeated null report stays idempotent',async()=>{
  const {identity:i,report:r,period:p}=await setup();const missing={...r,inputTokens:null,outputTokens:null,cacheReadInputTokens:null,reasoningOutputTokens:null,quantitiesSource:'unknown' as const};
  assert.equal((await recordNativeAssistantAiUsage(i,missing)).kind,'recorded');assert.equal((await recordNativeAssistantAiUsage(i,missing)).kind,'duplicate');
  const rows=await listAiUsageRows(p);assert.equal(rows[0].snapshot_cost_usd,null);assert.equal(rows[0].unknown_token_calls,1);
  const summary=await listNativeAssistantCostSummary(p);assert.equal(summary.ai.estimatedUsd,null);assert.equal(summary.ai.callsMissingQuantities,1);
});
test('callback clock cannot move immutable accounting period or tariff away from the MAI reservation',async()=>{
  const {identity:i,report:r,period:p}=await setup();const altered=new Date(at);altered.setUTCMonth(altered.getUTCMonth()-3);
  const result=await recordNativeAssistantAiUsage(i,{...r,occurredAt:altered.toISOString()});
  const stored=(await query<{occurred_at:Date;cost_usd:string;tariff_snapshot:{reportedOccurredAt:string;accountingTimestampSource:string}}>(`SELECT occurred_at,cost_usd,tariff_snapshot FROM native_assistant_ai_usage WHERE id=$1`,[result.id])).rows[0];
  assert.equal(stored.occurred_at.toISOString(),at);assert.ok(Number(stored.cost_usd)>0,'the supported reservation date fixes tariff eligibility');
  assert.equal(stored.tariff_snapshot.reportedOccurredAt,altered.toISOString());assert.equal(stored.tariff_snapshot.accountingTimestampSource,'mai_model_call_reservation');
  assert.equal((await listNativeAssistantCostSummary(p)).ai.reportedCalls,1);
  assert.equal((await listNativeAssistantCostSummary({...p,to:new Date(p.from),from:altered})).ai.reportedCalls,0,'caller cannot move it into a previous month');
});
test('transport dispatches are diagnostic; generation, callbacks and model usage share one real execution',async()=>{
  const {identity:i,period:p}=await setup();
  for(let n=1;n<=3;n++)await recordNativeAssistantExecutionUsage(i,{executionId:`dispatch:${i.jobId}:1:${n}`,kind:'dispatch',status:'unknown',occurredAt:at});
  let summary=await listNativeAssistantCostSummary(p);assert.equal(summary.n8n.executions,0);assert.equal(summary.n8n.dispatches,3);assert.equal(summary.n8n.failed,0);
  for(const kind of ['generation','model_call','callback'] as const)await recordNativeAssistantExecutionUsage(i,{executionId:'parent',kind,status:'succeeded',occurredAt:at});
  summary=await listNativeAssistantCostSummary(p);assert.equal(summary.n8n.executions,1);assert.equal(summary.n8n.subexecutions,0);assert.equal(summary.n8n.dispatches,3);
});

test('Meta usage is not a charge: verified dated rate, invoice reconciliation and explicit versioned shared cost',async()=>{
  const {s,actor,identity:i,period:p}=await setup();
  const message=async()=> (await query<{id:string}>(`INSERT INTO handoff_messages(tenant_id,conversation_id,sender,text,status,occurred_at,metadata) VALUES($1,$2,'bot','Respuesta de prueba sin enviar','sent',$3,$4::jsonb) RETURNING id`,[i.tenantId,i.conversationId,at,JSON.stringify({native_assistant_job_id:i.jobId})])).rows[0].id;
  const free=await message(),unknown=await message(),paid=await message();
  await recordNativeAssistantDeliveryUsage(i,{messageId:free,providerMessageId:null,status:'delivered',category:'service',pricingSource:'policy',billable:false,occurredAt:at});
  await recordNativeAssistantDeliveryUsage(i,{messageId:unknown,providerMessageId:null,status:'delivered',occurredAt:at});
  const tariff={tenantId:s.tenantId,actorUserId:actor,version:'fixture-only-not-a-real-rate',recipientMarket:'TEST_MARKET',category:'utility' as const,currency:'USD',amount:'0.123',effectiveFrom:'2026-11-01',effectiveTo:'2026-11-30',sourceRef:'https://example.invalid/test-rate-not-provider-pricing'};
  await registerNativeAssistantMetaTariff(tariff);await assert.rejects(registerNativeAssistantMetaTariff({...tariff,version:'overlap'}),/native_usage_conflict/);
  const event={messageId:paid,providerMessageId:'wamid.test',status:'delivered' as const,category:'utility' as const,pricingSource:'provider' as const,billable:true,recipientMarket:'TEST_MARKET',occurredAt:at};
  await recordNativeAssistantDeliveryUsage(i,event);await recordNativeAssistantDeliveryUsage(i,event);
  let summary=await listNativeAssistantCostSummary(p);assert.equal(summary.whatsapp.messages,3);assert.equal(summary.whatsapp.free,1);assert.equal(summary.whatsapp.pricingUnknown,1);assert.equal(summary.whatsapp.unreconciled,2);assert.equal(summary.whatsapp.money.length,0);assert.equal(summary.whatsapp.estimatedMoney[0].amount,0.123);
  const invoice={tenantId:s.tenantId,clientId:s.clientId,channelAccountId:i.channelAccountId,provider:'meta' as const,messageId:paid,providerLineId:'fixture-invoice-line',sourceRef:'fixture-invoice',currency:'COP',amount:'456.7',occurredAt:at,actorUserId:actor};
  assert.equal(await reconcileNativeAssistantCharge(invoice),'recorded');assert.equal(await reconcileNativeAssistantCharge(invoice),'duplicate');
  await assert.rejects(reconcileNativeAssistantCharge({...invoice,usageId:randomUUID()}),/native_usage_conflict/,'Meta never accepts an AI usage link even when its message is valid');
  await assert.rejects(reconcileNativeAssistantCharge({...invoice,provider:'openai'}),/native_usage_conflict/,'OpenAI never accepts the Meta identifier');
  await assert.rejects(reconcileNativeAssistantCharge({...invoice,clientId:s.otherClientId}),/native_usage_conflict/);
  const allocation={tenantId:s.tenantId,poolKey:'fixture-pool',ruleVersion:'weights-v1',description:'Pesos aprobados de prueba',resource:'n8n' as const,fromDay:'2026-11-01',toDay:'2026-11-30',currency:'USD',poolAmount:'10',actorUserId:actor,shares:[{clientId:s.clientId,weight:'0.25'},{clientId:s.otherClientId,weight:'0.5'}]};
  await assert.rejects(allocateNativeAssistantSharedCost({...allocation,shares:[{clientId:s.clientId,weight:'1'},{clientId:s.otherClientId,weight:'0.1'}]}),/native_usage_conflict/);
  await allocateNativeAssistantSharedCost(allocation);await assert.rejects(allocateNativeAssistantSharedCost({...allocation,ruleVersion:'weights-v2'}),/native_usage_conflict/,'another rule version cannot double-charge the same pool');
  summary=await listNativeAssistantCostSummary({...p,clientId:s.clientId});assert.equal(summary.whatsapp.money[0].currency,'COP');assert.equal(summary.whatsapp.money[0].amount,456.7);assert.equal(summary.whatsapp.estimatedMoney.length,0,'reconciled charge replaces estimate in pending section, never summed twice');assert.equal(summary.n8n.money[0].amount,2.5);assert.equal(summary.n8n.money[0].currency,'USD');assert.equal(summary.sharedRules.length,1);
});

test('deleting the recording user preserves tariff, invoice and allocation; manual actor/amount updates stay immutable',async()=>{
  const {s,actor,identity:i}=await setup(),replacement=await seedMember(s.tenantId);
  const messageId=(await query<{id:string}>(`INSERT INTO handoff_messages(tenant_id,conversation_id,sender,text,status,occurred_at,metadata) VALUES($1,$2,'bot','Prueba de retención sin enviar','sent',$3,$4::jsonb) RETURNING id`,[i.tenantId,i.conversationId,at,JSON.stringify({native_assistant_job_id:i.jobId})])).rows[0].id;
  await recordNativeAssistantDeliveryUsage(i,{messageId,providerMessageId:null,status:'delivered',occurredAt:at});
  const day=at.slice(0,10);
  await registerNativeAssistantMetaTariff({tenantId:s.tenantId,actorUserId:actor,version:'actor-retention-test',recipientMarket:'TEST_MARKET',category:'utility',currency:'COP',amount:'123',effectiveFrom:day,effectiveTo:day,sourceRef:'test-only-not-a-provider-tariff'});
  await reconcileNativeAssistantCharge({tenantId:s.tenantId,clientId:s.clientId,channelAccountId:i.channelAccountId,provider:'meta',messageId,providerLineId:'actor-retention-invoice-line',sourceRef:'test-invoice',currency:'COP',amount:'456',occurredAt:at,actorUserId:actor});
  await allocateNativeAssistantSharedCost({tenantId:s.tenantId,poolKey:'actor-retention-pool',ruleVersion:'v1',description:'Fondo sintético para verificar retención',resource:'n8n',fromDay:day,toDay:day,currency:'COP',poolAmount:'789',actorUserId:actor,shares:[{clientId:s.clientId,weight:'1'}]});
  const tables=['native_assistant_meta_tariffs','native_assistant_charge_reconciliations','native_assistant_shared_allocations'] as const;
  const before=new Map<string,Record<string,unknown>>();
  for(const table of tables){
    const row=(await query<{data:Record<string,unknown>}>(`SELECT to_jsonb(t) data FROM ${table} t WHERE tenant_id=$1`,[s.tenantId])).rows[0].data;
    assert.equal(row.recorded_by,actor);before.set(table,row);
    await assert.rejects(query(`UPDATE ${table} SET recorded_by=NULL WHERE tenant_id=$1`,[s.tenantId]),/immutable/,'direct actor unlink is never an allowed accounting update');
    await assert.rejects(query(`UPDATE ${table} SET recorded_by=$2 WHERE tenant_id=$1`,[s.tenantId,replacement]),/immutable/,'a known valid actor cannot replace the original actor');
  }
  await query(`DELETE FROM "user" WHERE id=$1`,[actor]);
  assert.equal((await query(`SELECT id FROM "user" WHERE id=$1`,[actor])).rowCount,0);
  for(const table of tables){
    const row=(await query<{data:Record<string,unknown>}>(`SELECT to_jsonb(t) data FROM ${table} t WHERE tenant_id=$1`,[s.tenantId])).rows[0].data;
    assert.deepEqual(row,{...before.get(table),recorded_by:null},'only the deleted actor reference changes; scope, source, date and amounts survive');
    const amountColumn=table==='native_assistant_shared_allocations'?'allocated_amount':'amount';
    await assert.rejects(query(`UPDATE ${table} SET ${amountColumn}=${amountColumn}+1 WHERE tenant_id=$1`,[s.tenantId]),/immutable/);
    await assert.rejects(query(`UPDATE ${table} SET recorded_by=$2 WHERE tenant_id=$1`,[s.tenantId,replacement]),/immutable/,'an orphaned actor cannot be reassigned manually');
    await assert.rejects(query(`UPDATE ${table} SET recorded_by=NULL WHERE tenant_id=$1`,[s.tenantId]),/immutable/,'even a direct no-op stays forbidden');
  }
});
