import {strict as assert} from 'node:assert';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {nativeAiUsageReportSchema,snapshotNativeAiCost,type NativeAiUsageReport,type NativeAssistantCostSummary} from '../../src/analytics/nativeAssistantCosts.js';
import {buildAiCostDashboard,metricsOf} from '../../src/analytics/aiCostModel.js';
import {renderAiCostCsv,renderAiCostMarkdown} from '../../src/analytics/aiCostReport.js';
import type {AiUsageRow} from '../../src/db/repositories/llmUsage.js';
import {nativeCostRecordSchema} from '../../src/analytics/nativeAssistantCostRecords.js';

const identity={tenantId:randomUUID(),clientId:randomUUID(),channelAccountId:randomUUID(),conversationId:randomUUID(),inboundMessageId:randomUUID(),jobId:randomUUID(),assistantVersion:'test-v1',attempt:1,engineId:'n8n-test'};
const report:NativeAiUsageReport={version:1,identity,provider:'openai',executionId:'parent',providerRequestId:'req_test',providerResponseId:'resp_test',model:'gpt-5.6-terra',inputTokens:1000,outputTokens:100,cacheReadInputTokens:500,reasoningOutputTokens:20,quantitiesSource:'provider',occurredAt:'2026-11-19T12:00:00Z',callIndex:1,status:'succeeded',serviceTier:'standard'};
const summary:NativeAssistantCostSummary={configured:false,trace:[],ai:{reportedCalls:0,callsMissingQuantities:0,reservedCalls:1,unreportedCalls:1,estimatedUsd:null,unpricedCalls:0,reconciledMoney:[]},whatsapp:{messages:0,delivered:0,free:0,billable:0,pricingUnknown:0,unreconciled:0,money:[],estimatedMoney:[]},n8n:{executions:1,subexecutions:0,failed:0,dispatches:0,allocationConfigured:false,money:[]},sharedRules:[],commercialPlan:{status:'not_configured',note:'Plan independiente'}};
const row:AiUsageRow={client_id:identity.clientId,client_name:'Negocio de prueba',chart_color:null,n8n_workflow_id:'native-assistant:engine:client',workflow_name:'Asistente compartido',model:report.model,usage_source:'provider',day:'2026-11-19',executions:1,calls:1,input_tokens:1000,output_tokens:100,cost_snapshot:true,snapshot_cost_usd:0.123,snapshot_partial:false,unknown_token_calls:0};
const dashboard=(usage:AiUsageRow[]=[],nativeAssistant?:NativeAssistantCostSummary)=>buildAiCostDashboard({days:['2026-11-19'],usage,coverage:[],activity:[],meetings:[],nativeAssistant});

test('native price separates cached input; reasoning is already included in output',()=>{
  const p=snapshotNativeAiCost(report);
  assert.equal(p.usd,(500*2+500*0.2+100*12)/1e6);
  assert.equal(p.snapshot.currency,'USD');assert.match(p.version!,/2026-11-04/);
  assert.deepEqual(snapshotNativeAiCost({...report,reasoningOutputTokens:0}),p,'reasoning subset is not added twice');
});
test('native missing quantities, unknown model, unsupported tier/date/context are unknown, never free',()=>{
  for(const patch of [{inputTokens:null},{outputTokens:null},{model:'invented-model'},{serviceTier:'priority' as const},{occurredAt:'2026-10-01T00:00:00Z'},{inputTokens:300000},{quantitiesSource:'unknown' as const}])assert.equal(snapshotNativeAiCost({...report,...patch}).usd,null);
  assert.equal(snapshotNativeAiCost({...report,inputTokens:0,outputTokens:0,cacheReadInputTokens:0}).usd,0,'a provider-reported real zero stays zero');
});
test('usage rejects money injection, invalid counts and partial forged identity',()=>{
  assert.equal(nativeAiUsageReportSchema.safeParse({...report,usd:2}).success,false);
  assert.equal(nativeAiUsageReportSchema.safeParse({...report,cacheReadInputTokens:1001}).success,false);
  assert.equal(nativeAiUsageReportSchema.safeParse({...report,reasoningOutputTokens:101}).success,false);
  assert.equal(nativeAiUsageReportSchema.safeParse({...report,inputTokens:-1}).success,false);
  assert.equal(nativeAiUsageReportSchema.safeParse({...report,identity:{jobId:identity.jobId}}).success,false);
});
test('charge contract accepts exactly its provider identifier, never two or the other provider field',()=>{
  const charge={kind:'charge',clientId:identity.clientId,channelAccountId:identity.channelAccountId,provider:'meta',messageId:randomUUID(),providerLineId:'test-line',sourceRef:'test-invoice',currency:'COP',amount:'1',occurredAt:report.occurredAt};
  assert.equal(nativeCostRecordSchema.safeParse(charge).success,true);
  assert.equal(nativeCostRecordSchema.safeParse({...charge,usageId:randomUUID()}).success,false);
  assert.equal(nativeCostRecordSchema.safeParse({...charge,provider:'openai'}).success,false);
  const {messageId:_,...openai}=charge;
  assert.equal(nativeCostRecordSchema.safeParse({...openai,provider:'openai',usageId:randomUUID()}).success,true);
  assert.equal(nativeCostRecordSchema.safeParse({...openai,provider:'meta',usageId:randomUUID()}).success,false);
});
test('native dashboard uses stored price, not current catalog; leaves legacy invoice split alone',()=>{
  const d=dashboard([row]);
  assert.equal(d.totals.cost.usd,0.123);assert.equal(d.daily[0].usd,0.123);
  assert.deepEqual(d.daily[0].tokensByClient,{},'no silent allocation of shared-engine organization invoice');
  const legacy=dashboard([{...row,cost_snapshot:false}]);assert.equal(legacy.daily[0].tokensByClient[identity.clientId],1100);
});
test('reserved without provider confirmation is unknown consumption and unavailable comparison',()=>{
  const d=dashboard([],summary);assert.equal(d.state,'unpriced');
  assert.equal(d.totals.calls,0,'reservations do not become fake real calls');
  assert.equal(metricsOf(d).calls,null);assert.equal(metricsOf(d).costUsd,null);
});
test('empty native summary without a configured pilot leaves the legacy dashboard exactly unchanged',()=>{
  const empty={...summary,ai:{...summary.ai,reservedCalls:0,unreportedCalls:0},n8n:{...summary.n8n,executions:0}};
  assert.deepEqual(dashboard([],empty),dashboard());
  assert.equal(dashboard([],{...empty,configured:true}).nativeAssistant?.configured,true,'a prepared pilot can manage its evidence before first usage');
});
test('unconfirmed calls keep client/workflow totals partial, even when known requests have prices',async()=>{
  const d=dashboard([{...row,unconfirmed_calls:true}],summary);
  assert.equal(d.byClient[0].cost.partial,true);assert.equal(d.byWorkflow[0].cost.partial,true);
  assert.equal(d.byClient[0].hasUnconfirmedCalls,true);assert.equal(d.byClient[0].perConversationUsd,null);
  assert.equal(metricsOf(dashboard([{...row,unconfirmed_calls:true}])).calls,null,'repository evidence alone keeps metrics unknown if parallel summary reads differ');
  const {compareAiCosts}=await import('../../src/analytics/aiCostModel.js');
  const period={key:'custom' as const,fromDay:row.day,toDay:row.day,days:1,startUtc:report.occurredAt,endUtc:report.occurredAt};
  const r={current:d,previous:dashboard(),comparison:compareAiCosts(d,dashboard()),period,baseline:period,tz:'America/Bogota',generatedAt:report.occurredAt,usdCop:null};
  const json=JSON.parse(renderAiCostMarkdown(r).split('```json\n')[1].split('\n```')[0]);
  assert.equal(json.por_negocio[0].llamadas,null);assert.equal(json.por_negocio[0].llamadas_con_id,1);
  assert.equal(json.por_workflow[0].llamadas,null);assert.equal(json.por_dia[0].calls,null);
});
test('unknown native token count suppresses averages and survives exports without false zero',async()=>{
  const d=dashboard([{...row,input_tokens:0,output_tokens:0,snapshot_cost_usd:null,snapshot_partial:true,unknown_token_calls:1}]);
  assert.equal(d.totals.unknownTokenCalls,1);assert.equal(d.state,'unpriced');assert.equal(metricsOf(d).inputPerCall,null);
  const {compareAiCosts}=await import('../../src/analytics/aiCostModel.js');
  const period={key:'custom' as const,fromDay:'2026-11-19',toDay:'2026-11-19',days:1,startUtc:'2026-11-19T05:00:00.000Z',endUtc:'2026-11-20T05:00:00.000Z'};
  const r={current:d,previous:dashboard(),comparison:compareAiCosts(d,dashboard()),period,baseline:{...period,key:'custom' as const},tz:'America/Bogota',generatedAt:report.occurredAt,usdCop:null};
  assert.match(renderAiCostCsv(r),/,1,1,,,,'?si/);
  assert.match(renderAiCostMarkdown(r),/sumas parciales de tokens conocidos/);
});
