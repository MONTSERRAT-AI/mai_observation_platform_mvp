import {after,afterEach,test} from 'node:test';
import assert from 'node:assert/strict';
import {createHmac,randomUUID} from 'node:crypto';
import {query} from '../../src/db/client.js';
import {encrypt} from '../../src/crypto.js';
import {setClientModuleEnabled} from '../../src/db/repositories/clientModules.js';
import {configureNativeAssistantAccount,getNativeAssistantJob} from '../../src/db/repositories/nativeAssistant.js';
import {dispatchNativeAssistantOnce,sendNativeAssistantReplyOnce} from '../../src/nativeAssistant/worker.js';
import type {NativeAssistantJobRow} from '../../src/nativeAssistant/types.js';
import {POST as WebhookPOST} from '../../web/app/api/inbox-channels/meta/route.js';
import {prototypeIntake} from './support/nativeAssistantIntake.js';
import {cleanupTenant,closeDb,seedScenario,seedMember,seedSiteForClient} from './fixtures.js';
import {startNativeAssistantWorkflow,type WorkflowRun} from './support/nativeAssistantWorkflow.js';

const env={NATIVE_ASSISTANT_ENABLED:'true',NATIVE_ASSISTANT_N8N_AUTH_TOKEN:'synthetic-transport-secret-no-live-use',NATIVE_ASSISTANT_JOB_SECRET:'synthetic-job-secret-never-used-live-000',NATIVE_ASSISTANT_ENGINE_ID:'shared-json-contract-test',NATIVE_ASSISTANT_MODEL:'synthetic-no-provider-model',NATIVE_ASSISTANT_N8N_WEBHOOK_URL:'https://n8n.example.test/webhook/mai-native-assistant-v1',META_CHANNELS_ENABLED:'true',META_APP_ID:'10000000001',META_APP_SECRET:'synthetic-meta-app-secret',META_SIGNUP_CONFIG_ID:'10000000002',META_GRAPH_VERSION:'v25.0',META_WEBHOOK_VERIFY_TOKEN:'synthetic-verify-token',BETTER_AUTH_URL:'https://mai.example.test'};
const previous=Object.fromEntries(Object.keys(env).map(k=>[k,process.env[k]]));Object.assign(process.env,env);
const tenants:string[]=[],recipient='573000000001';
afterEach(async()=>{for(const id of tenants.splice(0))await cleanupTenant(id);});
after(async()=>{for(const id of tenants)await cleanupTenant(id);await closeDb();for(const key of Object.keys(env)){if(previous[key]===undefined)delete process.env[key];else process.env[key]=previous[key];}});
const officialId=()=>BigInt('0x'+randomUUID().replaceAll('-','').slice(0,15)).toString();
async function setup(){
  const s=await seedScenario({enableScheduling:true});tenants.push(s.tenantId);const actor=await seedMember(s.tenantId),other=await seedSiteForClient(s.tenantId,s.otherClientId);
  await query(`UPDATE services SET name='Corte piloto A',price=12000 WHERE id=$1`,[s.serviceHaircut]);await query(`UPDATE services SET name='Color piloto B',price=42000 WHERE id=$1`,[other.serviceId]);
  async function account(clientId=s.clientId){
    await setClientModuleEnabled({tenantId:s.tenantId,clientId,moduleKey:'inbox',enabled:true});const id=randomUUID(),phone=officialId(),waba=officialId();
    await query(`INSERT INTO inbox_channel_accounts(id,tenant_id,client_id,kind,transport,label,state,external_account_id,waba_id,access_token_encrypted,last_verified_at,webhook_verified_at)
      VALUES($1,$2,$3,'whatsapp','meta','Synthetic JSON pilot','connected',$4,$5,$6,now(),now())`,[id,s.tenantId,clientId,phone,waba,encrypt('synthetic-provider-token-not-live')]);
    assert.equal(await configureNativeAssistantAccount({tenantId:s.tenantId,clientId,accountId:id,actorUserId:actor,enabled:true,approvePilot:true,allowedRecipients:[recipient]}),true);return {id,phone,waba,clientId};
  }
  return {...s,actor,account,other};
}
type Setup=Awaited<ReturnType<typeof setup>>;
type Account=Awaited<ReturnType<Setup['account']>>;
async function receive(a:Account){
  const wamid='wamid.synthetic-json-'+randomUUID();
  const payload={object:'whatsapp_business_account',entry:[{id:a.waba,changes:[{field:'messages',value:{messaging_product:'whatsapp',metadata:{phone_number_id:a.phone},messages:[{id:wamid,from:recipient,type:'text',text:{body:'¿Cuál es el precio del servicio?'},timestamp:String(Math.floor(Date.now()/1000))}]}}]}]};
  const body=JSON.stringify(payload),signature='sha256='+createHmac('sha256',env.META_APP_SECRET).update(body).digest('hex');
  assert.equal((await WebhookPOST(new Request('https://mai.example.test/api/inbox-channels/meta',{method:'POST',body,headers:{'x-hub-signature-256':signature}}))).status,200);
  // saas-2.5: the live entry never enqueues a prototype job; the retired intake runs from the test helper.
  await prototypeIntake(a.id,wamid);
  const job=(await query<NativeAssistantJobRow>('SELECT * FROM native_assistant_jobs WHERE channel_account_id=$1',[a.id])).rows[0];assert.ok(job);return job;
}
function providerFor(siteId:string,serviceId:string,expectedPrice:number,mode:'reply'|'429'|'network'='reply'){
  let calls=0;
  const provider=async(request:Request,index:number)=>{
    calls++;assert.equal(request.url,'https://api.openai.com/v1/chat/completions');const input=await request.json();assert.equal(input.model,env.NATIVE_ASSISTANT_MODEL);assert.equal(input.stream,false);assert.equal(input.store,false);assert.ok(!JSON.stringify(input).includes('synthetic-provider-token-not-live'));assert.ok(!JSON.stringify(input).includes('Bearer'));
    if(mode==='network')throw Error('private synthetic transport detail');
    if(mode==='429')return Response.json({id:'provider-error-'+randomUUID(),error:{message:'private synthetic rate detail'},usage:{prompt_tokens:17,completion_tokens:0},service_tier:'default'},{status:429,headers:{'x-request-id':'req-error-'+randomUUID()}});
    const common={id:'provider-response-'+randomUUID(),model:env.NATIVE_ASSISTANT_MODEL,service_tier:'default',usage:{prompt_tokens:100+index,completion_tokens:20+index,prompt_tokens_details:{cached_tokens:0},completion_tokens_details:{reasoning_tokens:0}}};
    if(index===1){assert.equal(input.parallel_tool_calls,true);assert.ok(JSON.stringify(input.messages).includes(serviceId),'real MAI service index reaches the model');return Response.json({...common,choices:[{finish_reason:'tool_calls',message:{role:'assistant',content:null,tool_calls:[{id:'catalog-call-'+randomUUID(),type:'function',function:{name:'catalog',arguments:JSON.stringify({siteId,query:null})}},{id:'hours-call-'+randomUUID(),type:'function',function:{name:'hours',arguments:JSON.stringify({siteId})}}]}}]},{headers:{'x-request-id':'req-'+randomUUID()}});}
    assert.equal(index,2);assert.equal(input.tool_choice,'none');assert.equal(input.tools,undefined);const toolMessages=input.messages.filter((m:any)=>m.role==='tool');assert.equal(toolMessages.length,2);const output=toolMessages[0];assert.ok(output);const result=JSON.parse(output.content);assert.equal(result.ok,true);const service=result.data.sites[0].services.find((v:any)=>v.id===serviceId);assert.ok(service);assert.equal(Number(service.price),expectedPrice);assert.equal(service.currency,'COP');assert.ok(JSON.parse(toolMessages[1].content).data.weeklyHours.mon.length>0);
    return Response.json({...common,choices:[{finish_reason:'stop',message:{role:'assistant',content:`${service.name}: ${Number(service.price).toLocaleString('es-CO')} COP.`}}]},{headers:{'x-request-id':'req-'+randomUUID()}});
  };
  return {provider,calls:()=>calls};
}
async function dispatchEngine(options:Parameters<typeof startNativeAssistantWorkflow>[2]){
  let payload:any,run:ReturnType<typeof startNativeAssistantWorkflow>|undefined;
  const transport=(async(url,init)=>{assert.equal(String(url),env.NATIVE_ASSISTANT_N8N_WEBHOOK_URL);assert.equal(new Headers(init?.headers).get('x-mai-engine-key'),env.NATIVE_ASSISTANT_N8N_AUTH_TOKEN);payload=JSON.parse(String(init?.body));assert.ok(!JSON.stringify(payload).includes('synthetic-provider-token-not-live'));run=startNativeAssistantWorkflow(payload,'synthetic-execution-'+randomUUID(),options);return run.ack;}) as typeof fetch;
  assert.equal(await dispatchNativeAssistantOnce(transport),true);assert.ok(run);return {payload,run:await run.done};
}
async function sendAndRecord(){const outputs:Array<{url:string;body:any}>=[];const provider=(async(url,init)=>{outputs.push({url:String(url),body:JSON.parse(String(init?.body))});assert.match(String(url),/^https:\/\/graph.facebook.com\//);return Response.json({messages:[{id:'wamid.synthetic-sent-'+randomUUID()}]});}) as typeof fetch;await sendNativeAssistantReplyOnce(provider);return outputs;}
const reserved=(run:WorkflowRun)=>run.trace.filter(t=>t.node.startsWith('Reserve model')).length;

test('signed ingress → actual n8n JSON expressions → scoped MAI tools → ledger → only original Meta account sends',async()=>{
  const s=await setup(),a=await s.account(),b=await s.account(s.otherClientId),ja=await receive(a),jb=await receive(b);
  const pa=providerFor(s.siteId,s.serviceHaircut,12000),pb=providerFor(s.other.siteId,s.other.serviceId,42000);
  const byClient=new Map([[s.clientId,pa],[s.otherClientId,pb]]),completed:Array<{payload:any;run:WorkflowRun}>=[];
  for(let i=0;i<2;i++){
    let selected:ReturnType<typeof providerFor>|undefined;
    completed.push(await dispatchEngine({provider:async(request,index)=>{assert.ok(selected);return selected.provider(request,index);},beforeHttp:async(node,request)=>{if(node==='Claim once'){const match=/\/jobs\/([^/]+)\//.exec(request.url);assert.ok(match);const job=await getNativeAssistantJob(match[1]);assert.ok(job);selected=byClient.get(job.client_id);}}}));
  }
  assert.equal(pa.calls(),2);assert.equal(pb.calls(),2);
  for(const x of completed){assert.equal(reserved(x.run),2);assert.equal(x.run.trace.find(t=>t.node==='Submit MAI result')?.status,200);assert.ok(x.run.trace.findIndex(t=>t.node==='Claim once')<x.run.trace.findIndex(t=>t.node==='OpenAI model 1'));}
  const outputs=[...await sendAndRecord(),...await sendAndRecord()];assert.equal(outputs.length,2);assert.ok(outputs.some(o=>o.url.includes('/'+a.phone+'/messages')&&o.body.text.body.includes('12.000')));assert.ok(outputs.some(o=>o.url.includes('/'+b.phone+'/messages')&&o.body.text.body.includes('42.000')));assert.ok(outputs.every(o=>o.body.to===recipient));
  const usage=(await query<{client_id:string;job_id:string;input_tokens:string;output_tokens:string;cost_usd:string|null}>(`SELECT client_id,job_id,input_tokens,output_tokens,cost_usd FROM native_assistant_ai_usage WHERE tenant_id=$1`,[s.tenantId])).rows;
  assert.equal(usage.length,4);assert.equal(usage.filter(u=>u.client_id===a.clientId&&u.job_id===ja.id).length,2);assert.equal(usage.filter(u=>u.client_id===b.clientId&&u.job_id===jb.id).length,2);assert.ok(usage.every(u=>u.cost_usd===null),'unpriced mock model is unknown, not zero');assert.equal(usage.reduce((n,u)=>n+Number(u.input_tokens),0),406);
  const replay=startNativeAssistantWorkflow(completed[0].payload,'synthetic-replay-'+randomUUID(),{provider:async()=>{throw Error('duplicate cannot call provider');}});assert.equal((await replay.ack).status,200);const replayed=await replay.done;assert.ok(!replayed.trace.some(t=>t.node.startsWith('OpenAI model')));assert.equal((await query(`SELECT 1 FROM native_assistant_ai_usage WHERE tenant_id=$1`,[s.tenantId])).rowCount,4);
});
test('actual HTTP graph records 429 usage or unknown network coverage, then hands off with no automatic provider retry',async()=>{
  for(const mode of ['429','network'] as const){
    const s=await setup(),a=await s.account(),j=await receive(a),p=providerFor(s.siteId,s.serviceHaircut,12000,mode),completed=await dispatchEngine({provider:p.provider});
    assert.equal(p.calls(),1);assert.equal(reserved(completed.run),1);assert.equal((await getNativeAssistantJob(j.id))?.state,'handoff');assert.equal(completed.run.trace.find(t=>t.node==='Submit MAI result')?.status,200);
    assert.equal((await query<{mode:string}>(`SELECT mode FROM conversations WHERE id=$1`,[j.conversation_id])).rows[0].mode,'pending');assert.equal((await sendAndRecord()).length,0);
    const usage=(await query<{input_tokens:string|null;status:string}>(`SELECT input_tokens,outcome AS status FROM native_assistant_ai_usage WHERE job_id=$1`,[j.id])).rows;
    if(mode==='429'){assert.equal(usage.length,1);assert.equal(Number(usage[0].input_tokens),17);assert.equal(usage[0].status,'failed');}else{assert.equal(usage.length,0);assert.equal((await query(`SELECT 1 FROM native_assistant_execution_usage WHERE job_id=$1 AND kind='model_call' AND status='unknown'`,[j.id])).rowCount,1);}
    const final=completed.run.outputs.get('Finalize proposal')!.result;assert.equal(final.outcome,'handoff');assert.ok(!JSON.stringify(final).includes('private synthetic'));
  }
});
test('turning the account off before the actual JSON callback rejects it while preserving already consumed usage',async()=>{
  const s=await setup(),a=await s.account(),j=await receive(a),p=providerFor(s.siteId,s.serviceHaircut,12000);
  const completed=await dispatchEngine({provider:p.provider,beforeHttp:async(node)=>{if(node==='Submit MAI result')assert.equal(await configureNativeAssistantAccount({tenantId:s.tenantId,clientId:s.clientId,accountId:a.id,actorUserId:s.actor,enabled:false}),true);}});
  assert.equal(completed.run.trace.find(t=>t.node==='Submit MAI result')?.status,409);assert.equal((await getNativeAssistantJob(j.id))?.state,'cancelled');assert.equal((await query(`SELECT 1 FROM native_assistant_ai_usage WHERE job_id=$1`,[j.id])).rowCount,2);assert.equal((await sendAndRecord()).length,0);
});
test('a stale result_ready candidate is cancelled and cannot block a current workflow response',async()=>{
  const s=await setup(),a=await s.account(),b=await s.account(s.otherClientId),stale=await receive(a),current=await receive(b),pa=providerFor(s.siteId,s.serviceHaircut,12000),pb=providerFor(s.other.siteId,s.other.serviceId,42000);
  let selected=pa;
  for(let i=0;i<2;i++)await dispatchEngine({provider:async(request,index)=>selected.provider(request,index),beforeHttp:async(node,request)=>{if(node==='Claim once')selected=request.url.includes(stale.id)?pa:pb;}});
  await query(`UPDATE native_assistant_jobs SET expires_at=now()-interval '1 second',available_at=now()-interval '1 minute' WHERE id=$1`,[stale.id]);
  assert.equal((await sendAndRecord()).length,0);assert.equal((await getNativeAssistantJob(stale.id))?.state,'cancelled');const sent=await sendAndRecord();assert.equal(sent.length,1);assert.ok(sent[0].url.includes('/'+b.phone+'/messages'));assert.equal((await getNativeAssistantJob(current.id))?.state,'sent');
});
