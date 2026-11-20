import {after,test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {query,withTransaction} from '../../src/db/client.js';
import {setClientModuleEnabled} from '../../src/db/repositories/clientModules.js';
import {createException} from '../../src/db/repositories/scheduling/exceptions.js';
import {loadAvailability} from '../../src/db/repositories/scheduling/availabilityData.js';
import {localMinuteToUtc,addDays} from '../../src/scheduling/series.js';
import {readNativeAssistantContext,runNativeAssistantTool} from '../../src/nativeAssistant/tools.js';
import type {NativeAssistantIdentity} from '../../src/nativeAssistant/engineContract.js';
import {cleanupTenant,closeDb,seedScenario,seedSiteForClient,type Scenario} from './fixtures.js';
import {upcomingWeekday,WED} from './clock.js';
import {enqueueNativeAssistantMessage,getNativeAssistantJob,getNativeAssistantAttempt} from '../../src/db/repositories/nativeAssistant.js';
import {identityForJob} from '../../src/nativeAssistant/types.js';
import {issueNativeAssistantToken} from '../../src/nativeAssistant/security.js';
import {GET as ContextGET} from '../../web/app/api/native-assistant/v1/jobs/[jobId]/context/route.js';
import {POST as ToolsPOST} from '../../web/app/api/native-assistant/v1/jobs/[jobId]/tools/route.js';
import {POST as ClaimPOST} from '../../web/app/api/native-assistant/v1/jobs/[jobId]/claim/route.js';

const tenants:string[]=[];
after(async()=>{for(const id of tenants)await cleanupTenant(id);await closeDb();});
const runtime={model:'test-model-not-a-real-provider-call',maxOutputTokens:500,maxModelCalls:2,maxToolCalls:4,maxInputBytes:16384,maxReplyChars:1500};
async function nativeThread(s:Scenario,clientId=s.clientId):Promise<NativeAssistantIdentity>{
  await setClientModuleEnabled({tenantId:s.tenantId,clientId,moduleKey:'inbox',enabled:true});
  const accountId=randomUUID(),conversationId=randomUUID(),messageId=randomUUID();
  await query(`INSERT INTO inbox_channel_accounts(id,tenant_id,client_id,kind,transport,label,state,external_account_id,waba_id,access_token_encrypted,last_verified_at,webhook_verified_at)
    VALUES($1,$2,$3,'whatsapp','meta','Synthetic account','connected',$4,$5,'not-a-real-credential',now(),now())`,[accountId,s.tenantId,clientId,'synthetic-phone-'+accountId,'synthetic-waba-'+accountId]);
  // The identical sender is intentionally used for both businesses; it is never an authorization key.
  await query(`INSERT INTO conversations(id,tenant_id,n8n_workflow_id,conversation_ref,mode) VALUES($1,$2,$3,'synthetic-same-sender','bot')`,[conversationId,s.tenantId,'inbox-channel:'+accountId]);
  await query(`INSERT INTO inbox_channel_conversations(tenant_id,client_id,account_id,conversation_id,recipient_address) VALUES($1,$2,$3,$4,'synthetic-same-sender')`,[s.tenantId,clientId,accountId,conversationId]);
  await query(`INSERT INTO handoff_messages(id,tenant_id,conversation_id,sender,text,status,occurred_at,created_at,metadata)
    VALUES($1,$2,$3,'user','¿Qué servicios tienen?','received',now(),now(),'{"private_note":"DO_NOT_SHARE","access_token":"DO_NOT_SHARE"}')`,[messageId,s.tenantId,conversationId]);
  return {tenantId:s.tenantId,clientId,channelAccountId:accountId,conversationId,inboundMessageId:messageId,jobId:randomUUID(),attempt:1,assistantVersion:'pilot-v1',engineId:'shared-synthetic-engine'};
}
async function fixture(){const s=await seedScenario({enableScheduling:true});tenants.push(s.tenantId);return {...s,identity:await nativeThread(s)};}
const catalog=(siteId:string|null=null,search:string|null=null)=>({id:'catalog-1',name:'catalog',arguments:{siteId,query:search}});
const data=(result:Awaited<ReturnType<typeof runNativeAssistantTool>>):any=>{assert.equal(result.ok,true);return (result as {ok:true;data:unknown}).data;};

test('shared engine + same sender: real catalogs/context remain scoped to the channel business',async()=>{
  const s=await fixture(),other=await seedSiteForClient(s.tenantId,s.otherClientId),identityB=await nativeThread(s,s.otherClientId);
  await query(`UPDATE services SET name='Private service B',price=42000 WHERE id=$1`,[other.serviceId]);
  const a=data(await runNativeAssistantTool(s.identity,catalog())),b=data(await runNativeAssistantTool(identityB,catalog()));
  assert.ok(a.sites[0].services.some((v:any)=>v.id===s.serviceHaircut));assert.ok(!JSON.stringify(a).includes('Private service B'));
  assert.equal(b.sites[0].services[0].name,'Private service B');assert.equal(Number(b.sites[0].services[0].price),42000);assert.equal(b.sites[0].services[0].currency,'COP');
  assert.ok(!JSON.stringify(b).includes(s.serviceHaircut));
  const context:any=await readNativeAssistantContext(s.identity,runtime);assert.equal(context.identity.clientId,s.clientId);assert.equal(context.business.name,'Business A');assert.equal(context.business.sites[0].id,s.siteId);
  assert.ok(context.business.sites[0].services.some((v:any)=>v.id===s.serviceHaircut));assert.ok(!Number.isNaN(Date.parse(context.asOf)));
  assert.equal(context.capabilities.createAppointment,false);assert.ok(!JSON.stringify(context).includes('DO_NOT_SHARE'));assert.ok(!JSON.stringify(context).includes(other.siteId));
  assert.deepEqual(await runNativeAssistantTool(s.identity,catalog(other.siteId)),{ok:false,error:'not_found'});
  assert.equal(await readNativeAssistantContext({...s.identity,clientId:s.otherClientId},runtime),null);
  assert.equal(await readNativeAssistantContext({...s.identity,inboundMessageId:identityB.inboundMessageId},runtime),null);
  assert.equal(await readNativeAssistantContext({...s.identity,tenantId:randomUUID()},runtime),null);
});
test('context includes bounded history of the authorized thread only, before the triggering inbound',async()=>{
  const s=await fixture();
  await query(`UPDATE handoff_messages SET created_at=now()-interval '1 minute' WHERE id=$1`,[s.identity.inboundMessageId]);
  for(let i=0;i<5;i++)await query(`INSERT INTO handoff_messages(tenant_id,conversation_id,sender,text,status,occurred_at,created_at) VALUES($1,$2,'bot',$3,'sent',now()-interval '2 minutes',now()-interval '2 minutes'+$4*interval '1 second')`,[s.tenantId,s.identity.conversationId,'history-'+i+'x'.repeat(900),i]);
  await query(`INSERT INTO handoff_messages(tenant_id,conversation_id,sender,text,status,occurred_at) VALUES($1,$2,'user','FUTURE_MESSAGE_DO_NOT_SHARE','received',now())`,[s.tenantId,s.identity.conversationId]);
  const c:any=await readNativeAssistantContext(s.identity,runtime);
  assert.equal(c.messages.length,4);assert.equal(c.messages.at(-1).current,true);assert.equal(c.messages[0].text.length,750);assert.ok(!JSON.stringify(c).includes('FUTURE_MESSAGE_DO_NOT_SHARE'));assert.ok(!JSON.stringify(c).includes('history-0'));
});
test('hours redact internal absence notes; availability matches the existing MAI engine without booking writes',async()=>{
  const s=await fixture(),now=new Date(),date=upcomingWeekday(WED),from=localMinuteToUtc(date,0,'America/Bogota'),to=localMinuteToUtc(addDays(date,1),0,'America/Bogota');
  await createException({tenantId:s.tenantId,siteId:s.siteId,startsAt:localMinuteToUtc(date,9*60,'America/Bogota'),endsAt:localMinuteToUtc(date,10*60,'America/Bogota'),reason:'PRIVATE_MEDICAL_NOTE',publicReason:'site_closed'});
  const hours=data(await runNativeAssistantTool(s.identity,{id:'hours-1',name:'hours',arguments:{siteId:s.siteId}},now));
  assert.ok(hours.weeklyHours.wed.length>0);assert.equal(hours.closures[0].reason,'site_closed');assert.ok(!JSON.stringify(hours).includes('PRIVATE_MEDICAL_NOTE'));
  const before=(await query<{n:string}>(`SELECT count(*) AS n FROM appointments WHERE tenant_id=$1`,[s.tenantId])).rows[0].n;
  const tool=data(await runNativeAssistantTool(s.identity,{id:'avail-1',name:'availability',arguments:{siteId:s.siteId,serviceId:s.serviceHaircut,date,staffId:null}},now));
  const actual=await loadAvailability({tenantId:s.tenantId,siteId:s.siteId,serviceId:s.serviceHaircut,from,to,now});assert.ok(actual);
  assert.ok(tool.slots.length>0);assert.deepEqual(tool.slots.map((v:any)=>v.startAt),actual.slots.slice(0,40).map(v=>v.start_at.toISOString()));
  assert.equal(tool.slots[0].startAt,localMinuteToUtc(date,10*60,'America/Bogota').toISOString());assert.equal(tool.createsAppointment,false);
  const afterCount=(await query<{n:string}>(`SELECT count(*) AS n FROM appointments WHERE tenant_id=$1`,[s.tenantId])).rows[0].n;assert.equal(afterCount,before);
  const other=await seedSiteForClient(s.tenantId,s.otherClientId);
  for(const args of [{siteId:other.siteId,serviceId:other.serviceId,date,staffId:null},{siteId:s.siteId,serviceId:other.serviceId,date,staffId:null},{siteId:s.siteId,serviceId:s.serviceHaircut,date,staffId:other.staffId}])assert.deepEqual(await runNativeAssistantTool(s.identity,{id:'bad',name:'availability',arguments:args},now),{ok:false,error:'not_found'});
});
test('tool arguments cannot widen scope or write; absent modules, human takeover and disconnected accounts fail closed',async()=>{
  const s=await fixture();
  for(const input of [{...catalog(),arguments:{siteId:null,query:null,clientId:s.otherClientId}},{id:'bad',name:'createAppointment',arguments:{}},{id:'bad',name:'availability',arguments:{siteId:s.siteId,serviceId:s.serviceHaircut,date:'not-a-date',staffId:null}},{id:'bad',name:'http',arguments:{url:'https://evil.test'}}])assert.deepEqual(await runNativeAssistantTool(s.identity,input),{ok:false,error:'invalid_input'});
  await setClientModuleEnabled({tenantId:s.tenantId,clientId:s.clientId,moduleKey:'scheduling',enabled:false});
  assert.deepEqual(await runNativeAssistantTool(s.identity,catalog()),{ok:false,error:'module_unavailable'});
  const handoff=data(await runNativeAssistantTool(s.identity,{id:'human',name:'handoff',arguments:{reason:'Quiero hablar con recepción'}}));assert.equal(handoff.handoffRequested,true);assert.equal(handoff.createsAppointment,false);
  assert.equal((await query<{mode:string}>(`SELECT mode FROM conversations WHERE id=$1`,[s.identity.conversationId])).rows[0].mode,'bot','handoff tool only proposes; authenticated result owns the transition');
  await query(`UPDATE conversations SET mode='pending' WHERE id=$1`,[s.identity.conversationId]);assert.equal(await readNativeAssistantContext(s.identity,runtime),null);
  await query(`UPDATE conversations SET mode='bot' WHERE id=$1`,[s.identity.conversationId]);
  await query(`UPDATE inbox_channel_accounts SET state='disconnected' WHERE id=$1`,[s.identity.channelAccountId]);assert.deepEqual(await runNativeAssistantTool(s.identity,catalog()),{ok:false,error:'not_found'});
});
test('actual context/tools HTTP routes require job + execution grants and count tool calls atomically',async()=>{
  const env={NATIVE_ASSISTANT_ENABLED:'true',NATIVE_ASSISTANT_N8N_AUTH_TOKEN:'synthetic-n8n-key-for-tests-only-000000',NATIVE_ASSISTANT_JOB_SECRET:'synthetic-job-key-for-tests-only-000000',NATIVE_ASSISTANT_ENGINE_ID:'shared-synthetic-engine',NATIVE_ASSISTANT_MODEL:'test-model-not-a-real-provider-call',NATIVE_ASSISTANT_N8N_WEBHOOK_URL:'https://n8n.example.test/webhook/mai-native-assistant-v1'};
  const previous=Object.fromEntries(Object.keys(env).map(k=>[k,process.env[k]]));Object.assign(process.env,env);
  try{
    const s=await fixture();
    await query(`INSERT INTO native_assistant_accounts(channel_account_id,tenant_id,client_id,enabled,pilot_approved,approved_at,allowed_recipients) VALUES($1,$2,$3,true,true,now(),'{synthetic-same-sender}')`,[s.identity.channelAccountId,s.tenantId,s.clientId]);
    const jobId=await withTransaction(db=>enqueueNativeAssistantMessage(db,{tenantId:s.tenantId,clientId:s.clientId,channelAccountId:s.identity.channelAccountId,conversationId:s.identity.conversationId,inboundMessageId:s.identity.inboundMessageId,occurredAt:new Date(),contentType:'text',text:'¿Qué servicios tienen?'}));assert.ok(jobId);
    const job=await getNativeAssistantJob(jobId);assert.ok(job);const attempt=await getNativeAssistantAttempt(jobId,1);assert.ok(attempt);
    const token=issueNativeAssistantToken(identityForJob(job),attempt.nonce,attempt.expires_at,env.NATIVE_ASSISTANT_JOB_SECRET),params={params:Promise.resolve({jobId})};
    const get=(executionId='execution-test',bearer=token)=>new Request('https://mai.example.test/context?executionId='+executionId,{headers:{Authorization:'Bearer '+bearer}});
    const post=(value:unknown,bearer=token)=>new Request('https://mai.example.test/tools',{method:'POST',headers:{Authorization:'Bearer '+bearer,'content-type':'application/json'},body:JSON.stringify(value)});
    assert.equal((await ContextGET(get(),params)).status,409,'before claim, context is inaccessible');
    assert.equal((await ContextGET(get('execution-test','invalid'),params)).status,403);
    assert.equal((await ClaimPOST(post({executionId:'execution-test'}),params)).status,200);
    assert.equal((await ContextGET(get('other-execution'),params)).status,404);
    const context=await ContextGET(get(),params);assert.equal(context.status,200);const body=await context.json();assert.equal(body.identity.clientId,s.clientId);assert.equal(body.runtime.model,env.NATIVE_ASSISTANT_MODEL);assert.ok(!JSON.stringify(body).includes('DO_NOT_SHARE'));
    assert.equal((await ContextGET(get(),{params:Promise.resolve({jobId:randomUUID()})})).status,403);
    assert.equal((await ToolsPOST(post({version:1,executionId:'execution-test',calls:[catalog()],clientId:s.otherClientId}),params)).status,400);
    assert.equal((await ToolsPOST(post({version:1,executionId:'other-execution',calls:[catalog()]}),params)).status,404);
    const valid=await ToolsPOST(post({version:1,executionId:'execution-test',calls:[catalog()]}),params);assert.equal(valid.status,200);const result=await valid.json();assert.equal(result.results[0].result.ok,true);
    const concurrent=await Promise.all(Array.from({length:4},(_,i)=>ToolsPOST(post({version:1,executionId:'execution-test',calls:[{id:'human-'+i,name:'handoff',arguments:{reason:'Prueba sintética'}}]}),params)));
    assert.deepEqual(concurrent.map(r=>r.status).sort(),[200,200,200,429]);assert.equal((await getNativeAssistantJob(jobId))?.tool_calls,4);
    await query(`UPDATE native_assistant_accounts SET enabled=false WHERE channel_account_id=$1`,[s.identity.channelAccountId]);
    assert.equal((await ContextGET(get(),params)).status,409);assert.equal((await ToolsPOST(post({version:1,executionId:'execution-test',calls:[catalog()]}),params)).status,409);
  }finally{for(const key of Object.keys(env)){if(previous[key]===undefined)delete process.env[key];else process.env[key]=previous[key];}}
});
