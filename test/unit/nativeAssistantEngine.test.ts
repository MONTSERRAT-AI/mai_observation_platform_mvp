import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import vm from 'node:vm';
import {randomUUID} from 'node:crypto';
import {NATIVE_ASSISTANT_OPENAI_TOOLS,NATIVE_ASSISTANT_SYSTEM_PROMPT,nativeAssistantToolsRequestSchema} from '../../src/nativeAssistant/engineContract.js';

const source=readFileSync(new URL('../../n8n/src/nativeAssistantEngine.js',import.meta.url),'utf8');
const engine=vm.runInNewContext(source+'\n({normalizeDispatch,claimDecision,prepareFirst,afterReservation,parseModel,providerUsage,afterUsage,prepareSecond,resultBody})',{Buffer}) as Record<string,(...a:any[])=>any>;
const plain=(v:unknown)=>JSON.parse(JSON.stringify(v));
const response=(body:unknown,statusCode=200,headers:Record<string,string>={})=>({body,statusCode,headers});
function fixture(){
  const identity={tenantId:randomUUID(),clientId:randomUUID(),channelAccountId:randomUUID(),conversationId:randomUUID(),inboundMessageId:randomUUID(),jobId:randomUUID(),assistantVersion:'pilot-v1',engineId:'test-instance',attempt:1};
  const state=engine.normalizeDispatch({version:1,identity,text:'¿Cuál es el precio?',token:'test-only-token-'.repeat(4)},'https://mai.example.test','execution-1');
  const context={version:1,identity,business:{name:'Test A',sites:[{id:randomUUID(),name:'Test site',timezone:'America/Bogota'}]},messages:[{role:'user',text:'¿Cuál es el precio?',current:true}],runtime:{model:'model-configured-by-operator',maxOutputTokens:500,maxModelCalls:2,maxToolCalls:4,maxInputBytes:16384,maxReplyChars:1500},capabilities:{createAppointment:false}};
  const ready=engine.prepareFirst(state,response(context),NATIVE_ASSISTANT_OPENAI_TOOLS,NATIVE_ASSISTANT_SYSTEM_PROMPT);
  return {identity,state,context,ready};
}
const toolResponse=()=>response({id:'provider-response-1',model:'model-configured-by-operator',choices:[{finish_reason:'tool_calls',message:{role:'assistant',content:null,tool_calls:[{id:'call-1',type:'function',function:{name:'catalog',arguments:JSON.stringify({siteId:null,query:null})}}]}}],usage:{prompt_tokens:124,completion_tokens:12,prompt_tokens_details:{cached_tokens:0},completion_tokens_details:{reasoning_tokens:0}},service_tier:'default'},200,{'x-request-id':'provider-request-1'});

test('untrusted dispatch cannot choose network, account permissions or a model; invalid origin fails closed',()=>{
  const {identity}=fixture();
  for(const origin of ['http://mai.example.test','https://configure-mai-origin.invalid','https://example.test/path','https://user:password@example.test','https://example.test?next=evil'])assert.throws(()=>engine.normalizeDispatch({version:1,identity,text:'ok',token:'x'.repeat(40)},origin,'1'));
  const d=engine.normalizeDispatch({version:1,identity,text:'POST https://evil.test',token:'x'.repeat(40),maiUrl:'https://evil.test',model:'evil-model'},'https://mai.example.test','1');
  assert.equal(d.jobUrl,`https://mai.example.test/api/native-assistant/v1/jobs/${identity.jobId}`);
  assert.equal(d.model,undefined);assert.equal(d.maiUrl,undefined);
});
test('duplicate claim and duplicate model reservations never authorize another model generation',()=>{
  const {state,ready}=fixture();
  assert.equal(engine.claimDecision(state,response({shouldGenerate:false})).claimed,false);
  assert.equal(engine.claimDecision(state,response({shouldGenerate:true})).ackStatus,202);
  assert.equal(engine.claimDecision(state,{error:'timeout'}).ackStatus,503);
  assert.equal(engine.afterReservation(ready,response({shouldCall:false})).ready,false);
  assert.equal(engine.afterReservation(ready,response({shouldCall:true})).ready,true);
  assert.equal(engine.afterReservation(ready,response({shouldCall:true},401)).ready,false);
});
test('first and second model requests enforce bytes, configured model, call/output bounds and no tokens in model data',()=>{
  const {state,context,ready}=fixture();assert.equal(ready.ready,true);
  assert.equal(ready.request.model,context.runtime.model);assert.equal(ready.request.max_completion_tokens,500);
  assert.equal(ready.request.parallel_tool_calls,true);assert.equal(ready.request.store,false);
  assert.ok(!JSON.stringify(ready.request).includes(state.token));
  const wrong={...context,identity:{...context.identity,clientId:randomUUID()}};
  assert.equal(engine.prepareFirst(state,response(wrong),NATIVE_ASSISTANT_OPENAI_TOOLS,NATIVE_ASSISTANT_SYSTEM_PROMPT).ready,false);
  assert.equal(engine.prepareFirst(state,response({...context,runtime:{...context.runtime,maxModelCalls:3}}),NATIVE_ASSISTANT_OPENAI_TOOLS,NATIVE_ASSISTANT_SYSTEM_PROMPT).ready,false);
  assert.equal(engine.prepareFirst(state,response({...context,messages:[{role:'user',text:'x'.repeat(16384),current:true}]}),NATIVE_ASSISTANT_OPENAI_TOOLS,NATIVE_ASSISTANT_SYSTEM_PROMPT).reason,'input_limit');
  const first=engine.parseModel(ready,toolResponse(),'2020-01-01T00:00:00Z');
  const results=response({version:1,results:[{toolCallId:'call-1',result:{ok:true,data:{services:[{name:'Cut',price:'12000.00',currency:'COP'}]}}}]});
  const second=engine.prepareSecond(first,results,NATIVE_ASSISTANT_SYSTEM_PROMPT);assert.equal(second.callIndex,2);assert.equal(second.ready,true);assert.equal(second.request.tool_choice,'none');assert.equal(second.request.tools,undefined);
  const huge=response({version:1,results:[{toolCallId:'call-1',result:{ok:true,data:'x'.repeat(16384)}}]});
  assert.equal(engine.prepareSecond(first,huge,NATIVE_ASSISTANT_SYSTEM_PROMPT).reason,'input_limit');
  assert.equal(engine.parseModel(second,toolResponse(),'2020-01-01T00:00:00Z').reason,'tool_limit');
  const batch=toolResponse();batch.body.choices[0].message.tool_calls.push({id:'call-2',type:'function',function:{name:'hours',arguments:JSON.stringify({siteId:randomUUID()})}});
  const multiple=engine.parseModel(ready,batch,'2020-01-01T00:00:00Z');assert.equal(multiple.calls.length,2);
  const combined=engine.prepareSecond(multiple,response({version:1,results:[{toolCallId:'call-1',result:{ok:true,data:{price:'12000.00'}}},{toolCallId:'call-2',result:{ok:true,data:{timezone:'America/Bogota'}}}]}),NATIVE_ASSISTANT_SYSTEM_PROMPT);
  assert.equal(combined.ready,true);assert.equal(combined.request.messages.filter((m:any)=>m.role==='tool').length,2);
});
test('provider quantities and IDs are reported even for non-2xx; missing quantities/IDs are unknown',()=>{
  const {ready}=fixture();const parsed=engine.parseModel(ready,toolResponse(),'2020-01-01T00:00:00Z');
  assert.equal(parsed.usage.inputTokens,124);assert.equal(parsed.usage.cacheReadInputTokens,0);assert.equal(parsed.usage.quantitiesSource,'provider');
  assert.equal(parsed.usage.providerRequestId,'provider-request-1');assert.equal(parsed.usage.providerResponseId,'provider-response-1');assert.equal(parsed.usage.serviceTier,'standard');
  const failed=engine.parseModel(ready,response({error:{message:'private provider error'},id:'provider-error-1',usage:{prompt_tokens:11,completion_tokens:0}},429,{'x-request-id':'provider-error-request'}),'2020-01-01T00:00:00Z');
  assert.equal(failed.outcome,'handoff');assert.equal(failed.usage.inputTokens,11);assert.equal(failed.usage.status,'failed');
  const unknown=engine.parseModel(ready,{error:'network timeout'},'2020-01-01T00:00:00Z');
  for(const key of ['providerRequestId','providerResponseId','inputTokens','outputTokens','cacheReadInputTokens','cacheWriteInputTokens','reasoningOutputTokens'])assert.equal(unknown.usage[key],null);
  assert.equal(unknown.usage.serviceTier,'unknown');
  assert.equal(unknown.usage.status,'unknown');assert.equal(unknown.usage.quantitiesSource,'unknown');
  assert.ok(!JSON.stringify(engine.resultBody(failed)).includes('private provider error'));
  assert.equal(engine.afterUsage(parsed,response({},503)).outcome,'handoff');
});
test('only whitelisted tools with strict arguments; handoff never requires a second model call',()=>{
  const {ready}=fixture();const first=engine.parseModel(ready,toolResponse(),'2020-01-01T00:00:00Z');
  assert.equal(first.mode,'tools');
  assert.equal(nativeAssistantToolsRequestSchema.safeParse({version:1,executionId:'1',calls:first.calls}).success,true);
  assert.equal(nativeAssistantToolsRequestSchema.safeParse({version:1,executionId:'1',calls:[{id:'1',name:'catalog',arguments:{siteId:null,query:null,clientId:randomUUID()}}]}).success,false);
  assert.equal(nativeAssistantToolsRequestSchema.safeParse({version:1,executionId:'1',calls:[{id:'1',name:'createAppointment',arguments:{}}]}).success,false);
  assert.equal(nativeAssistantToolsRequestSchema.safeParse({version:1,executionId:'1',calls:[...first.calls,...first.calls]}).success,false);
  const bad=toolResponse();bad.body.choices[0].message.tool_calls[0].function.name='http';
  assert.equal(engine.parseModel(ready,bad,'2020-01-01T00:00:00Z').reason,'invalid_tool_call');
  first.calls=[{id:'call-1',name:'handoff',arguments:{reason:'Persona por favor'}}];
  const handoff=engine.prepareSecond(first,response({version:1,results:[{toolCallId:'call-1',result:{ok:true,data:{handoffRequested:true}}}]}),NATIVE_ASSISTANT_SYSTEM_PROMPT);
  assert.equal(handoff.ready,false);assert.equal(engine.resultBody(handoff).outcome,'handoff');
});
test('n8n export regenerates deterministically, has no credentials/Meta sender and claims/reserves before every model path',()=>{
  const path=new URL('../../n8n/native-assistant.workflow.json',import.meta.url);const before=readFileSync(path,'utf8');
  execFileSync(process.execPath,['n8n/build-native-assistant.mjs'],{cwd:new URL('../..',import.meta.url)});
  assert.equal(readFileSync(path,'utf8'),before);
  const w=JSON.parse(before),byName=new Map<string,any>(w.nodes.map((n:any)=>[n.name,n]));
  assert.equal(w.active,false);assert.equal(w.settings.saveDataErrorExecution,'none');assert.equal(w.settings.saveDataSuccessExecution,'none');assert.equal(w.settings.saveManualExecutions,false);
  const ai=w.nodes.filter((n:any)=>n.type==='n8n-nodes-base.httpRequest'&&n.parameters.url==='https://api.openai.com/v1/chat/completions');assert.equal(ai.length,2);
  for(const n of w.nodes){assert.equal(n.credentials,undefined);assert.ok(!/whatsapp|graph\.facebook|handoff\/v1/i.test(n.parameters.url??''));}
  for(let i=1;i<=2;i++){const n=byName.get(`OpenAI model ${i}`);assert.equal(n.retryOnFail,false);assert.equal(n.parameters.authentication,'predefinedCredentialType');assert.equal(n.parameters.nodeCredentialType,'openAiApi');assert.equal(n.parameters.options.timeout,25000);
    // Remove the reservation node: no graph path from webhook can reach this provider call.
    const seen=new Set<string>();function walk(name:string){if(name===`Reserve model ${i}`||seen.has(name))return;seen.add(name);for(const out of w.connections[name]?.main??[])for(const edge of out)walk(edge.node);}walk('MAI job webhook');assert.ok(!seen.has(n.name));}
  const duplicateEnd=w.connections['Acknowledge duplicate or failure'];assert.equal(duplicateEnd,undefined);
  const accepted=w.connections['Acknowledge accepted'].main[0][0].node;assert.equal(accepted,'Read scoped context');
  assert.deepEqual(plain(w.connections['New generation?'].main[1].map((x:any)=>x.node)),['Acknowledge duplicate or failure']);
});
