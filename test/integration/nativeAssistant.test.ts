import {after,afterEach,test} from 'node:test';
import assert from 'node:assert/strict';
import {createHmac,randomUUID} from 'node:crypto';
import {query} from '../../src/db/client.js';
import {encrypt} from '../../src/crypto.js';
import {setClientModuleEnabled} from '../../src/db/repositories/clientModules.js';
import {configureNativeAssistantAccount,getNativeAssistantAttempt,getNativeAssistantJob,claimNativeAssistantGeneration,reserveNativeAssistantModelCall,acceptNativeAssistantResult,retryNativeAssistantJob} from '../../src/db/repositories/nativeAssistant.js';
import {dispatchNativeAssistantOnce,recoverNativeAssistantJobs,sendNativeAssistantReplyOnce} from '../../src/nativeAssistant/worker.js';
import {identityForJob,type NativeAssistantJobRow} from '../../src/nativeAssistant/types.js';
import {issueNativeAssistantToken} from '../../src/nativeAssistant/security.js';
import {ingestMetaEvent} from '../../src/inboxChannels/ingress.js';
// saas-2.5: the live entry no longer enqueues prototype jobs; the retired intake is reproduced in a test helper.
import {deliverToPrototype,prototypeIntake,syntheticInbound} from './support/nativeAssistantIntake.js';
import {POST as WebhookPOST} from '../../web/app/api/inbox-channels/meta/route.js';
import {POST as ClaimPOST} from '../../web/app/api/native-assistant/v1/jobs/[jobId]/claim/route.js';
import {POST as ModelPOST} from '../../web/app/api/native-assistant/v1/jobs/[jobId]/model-calls/route.js';
import {POST as ResultPOST} from '../../web/app/api/native-assistant/v1/jobs/[jobId]/result/route.js';
import {POST as UsagePOST} from '../../web/app/api/native-assistant/v1/jobs/[jobId]/usage/route.js';
import {GET as ContextGET} from '../../web/app/api/native-assistant/v1/jobs/[jobId]/context/route.js';
import {cleanupTenant,closeDb,seedScenario,seedMember} from './fixtures.js';
const env={NATIVE_ASSISTANT_ENABLED:'true',NATIVE_ASSISTANT_N8N_AUTH_TOKEN:'synthetic-transport-secret-for-tests-00000',NATIVE_ASSISTANT_JOB_SECRET:'synthetic-job-secret-for-tests-00000000',NATIVE_ASSISTANT_ENGINE_ID:'shared-test-engine',NATIVE_ASSISTANT_MODEL:'synthetic-no-provider-model',NATIVE_ASSISTANT_N8N_WEBHOOK_URL:'https://n8n.example.test/webhook/native',META_CHANNELS_ENABLED:'true',META_APP_ID:'10000000001',META_APP_SECRET:'synthetic-meta-app-secret',META_SIGNUP_CONFIG_ID:'10000000002',META_GRAPH_VERSION:'v25.0',META_WEBHOOK_VERIFY_TOKEN:'synthetic-verify-token',BETTER_AUTH_URL:'https://mai.example.test'};
const prior=Object.fromEntries(Object.keys(env).map(k=>[k,process.env[k]]));Object.assign(process.env,env);
const tenants:string[]=[];
afterEach(async()=>{for(const id of tenants.splice(0))await cleanupTenant(id);});
after(async()=>{for(const id of tenants)await cleanupTenant(id);await closeDb();for(const k of Object.keys(env)){if(prior[k]===undefined)delete process.env[k];else process.env[k]=prior[k];}});
const sender='573000000001';
const officialId=()=>BigInt('0x'+randomUUID().replaceAll('-','').slice(0,15)).toString();
async function setup(){
  const s=await seedScenario({enableScheduling:true});tenants.push(s.tenantId);const actor=await seedMember(s.tenantId);
  async function account(clientId=s.clientId){
    await setClientModuleEnabled({tenantId:s.tenantId,clientId,moduleKey:'inbox',enabled:true});
    const id=randomUUID(),phone=officialId(),waba=officialId();
    await query(`INSERT INTO inbox_channel_accounts(id,tenant_id,client_id,kind,transport,label,state,external_account_id,waba_id,access_token_encrypted,last_verified_at,webhook_verified_at)
      VALUES($1,$2,$3,'whatsapp','meta','Synthetic pilot','connected',$4,$5,$6,now()-interval '1 minute',now())`,[id,s.tenantId,clientId,phone,waba,encrypt('synthetic-meta-token')]);
    assert.equal(await configureNativeAssistantAccount({tenantId:s.tenantId,clientId,accountId:id,actorUserId:actor,enabled:true,approvePilot:true,allowedRecipients:[sender]}),true);
    return {id,phone,waba,clientId};
  }
  return {...s,actor,account};
}
type Account=Awaited<ReturnType<Awaited<ReturnType<typeof setup>>['account']>>;
function inbound(a:Account,text='¿Cuánto cuesta el corte?',contentType='text',from=sender){
  return syntheticInbound(a,{text,type:contentType,from});
}
async function receive(a:Account){await deliverToPrototype(a,inbound(a));const j=(await query<NativeAssistantJobRow>('SELECT * FROM native_assistant_jobs WHERE channel_account_id=$1 ORDER BY created_at DESC LIMIT 1',[a.id])).rows[0];assert.ok(j);return j;}
async function grant(j:NativeAssistantJobRow){const a=await getNativeAssistantAttempt(j.id,j.attempt_no);assert.ok(a);return issueNativeAssistantToken(identityForJob(j),a.nonce,a.expires_at,env.NATIVE_ASSISTANT_JOB_SECRET);}
function post(body:unknown,token:string){return new Request('https://mai.example.test/api/native-assistant',{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify(body)});}
const params=(j:NativeAssistantJobRow)=>({params:Promise.resolve({jobId:j.id})});
async function ready(j:NativeAssistantJobRow,executionId='execution-'+randomUUID()){
  const identity=identityForJob(j),token=await grant(j);
  assert.equal((await (await ClaimPOST(post({executionId},token),params(j))).json()).shouldGenerate,true);
  assert.equal((await (await ModelPOST(post({executionId,callIndex:1},token),params(j))).json()).shouldCall,true);
  const usage={version:1,identity,provider:'openai',executionId,providerRequestId:'req-'+randomUUID(),providerResponseId:'resp-'+randomUUID(),model:j.model,inputTokens:100,outputTokens:20,cacheReadInputTokens:0,reasoningOutputTokens:0,quantitiesSource:'provider',occurredAt:new Date().toISOString(),callIndex:1,status:'succeeded',serviceTier:'standard'};
  assert.equal((await UsagePOST(post(usage,token),params(j))).status,200);
  const result={version:1 as const,identity,executionId,outcome:'reply' as const,text:'El precio del corte se consulta en MAI.'};
  assert.equal((await ResultPOST(post(result,token),params(j))).status,200);
  return {identity,token,executionId,result,usage};
}
test('signed duplicate inbound atomically persists Inbox + job; same sender/account isolation and exact callback identity',async()=>{
  const s=await setup(),a=await s.account(),b=await s.account(s.otherClientId),event=inbound(a);
  const payload={object:'whatsapp_business_account',entry:[{id:a.waba,changes:[{field:'messages',value:{messaging_product:'whatsapp',metadata:{phone_number_id:a.phone},messages:[{id:event.externalId,from:sender,type:'text',text:{body:event.text},timestamp:String(Math.floor(Date.now()/1000))}]}}]}]};
  const raw=JSON.stringify(payload),signature='sha256='+createHmac('sha256',env.META_APP_SECRET).update(raw).digest('hex');
  const request=(sig=signature)=>new Request('https://mai.example.test/api/inbox-channels/meta',{method:'POST',body:raw,headers:{'x-hub-signature-256':sig}});
  assert.equal((await WebhookPOST(request('sha256='+'0'.repeat(64)))).status,403);
  assert.deepEqual((await Promise.all([WebhookPOST(request()),WebhookPOST(request())])).map(r=>r.status),[200,200]);
  // saas-2.5: the entry registers the message once and never enqueues a bot job by itself.
  assert.equal((await query('SELECT * FROM handoff_messages WHERE external_message_id=$1',[event.externalId])).rowCount,1);
  assert.equal((await query('SELECT * FROM native_assistant_jobs WHERE channel_account_id=$1',[a.id])).rowCount,0);
  await prototypeIntake(a.id,event.externalId);await prototypeIntake(a.id,event.externalId);
  const jobs=(await query<NativeAssistantJobRow>('SELECT * FROM native_assistant_jobs WHERE channel_account_id=$1',[a.id])).rows;assert.equal(jobs.length,1);
  const ja=jobs[0],jb=await receive(b);assert.notEqual(ja.conversation_id,jb.conversation_id);assert.notEqual(ja.client_id,jb.client_id);
  const ga=await ready(ja),gb=await ready(jb);assert.equal((await ResultPOST(post({...ga.result,identity:gb.identity},ga.token),params(ja))).status,403);
  assert.equal((await ContextGET(new Request('https://mai.example.test/context?executionId='+ga.executionId,{headers:{Authorization:'Bearer '+ga.token}}),params(jb))).status,403);
  const outputs:any[]=[];
  const provider=(async(url,init)=>{assert.match(String(url),/^https:\/\/graph.facebook.com\//);outputs.push({url:String(url),body:JSON.parse(String(init?.body))});return Response.json({messages:[{id:'wamid.sent-'+randomUUID()}]});}) as typeof fetch;
  await sendNativeAssistantReplyOnce(provider);await sendNativeAssistantReplyOnce(provider);await sendNativeAssistantReplyOnce(provider);
  assert.equal(outputs.length,2);assert.ok(outputs.some(o=>o.url.includes('/'+a.phone+'/messages')));assert.ok(outputs.some(o=>o.url.includes('/'+b.phone+'/messages')));assert.ok(outputs.every(o=>o.body.to===sender));
  assert.equal((await ResultPOST(post(ga.result,ga.token),params(ja))).status,200);
  assert.equal((await query('SELECT * FROM native_assistant_ai_usage WHERE client_id=$1',[a.clientId])).rowCount,1);
});
test('concurrent claim/reservation/callback/senders produce one generation and one provider attempt',async()=>{
  const s=await setup(),a=await s.account(),j=await receive(a),i=identityForJob(j),executionId='execution-'+randomUUID();
  assert.deepEqual((await Promise.all([claimNativeAssistantGeneration(i,executionId),claimNativeAssistantGeneration(i,executionId)])).sort(),[false,true]);
  assert.deepEqual((await Promise.all([reserveNativeAssistantModelCall(i,1,executionId),reserveNativeAssistantModelCall(i,1,executionId)])).sort(),[false,true]);
  const result={version:1 as const,identity:i,executionId,outcome:'reply' as const,text:'Respuesta sintética'};
  const accepted=await Promise.all([acceptNativeAssistantResult(i,result),acceptNativeAssistantResult(i,result)]);assert.equal(accepted.filter(v=>v==='accepted').length,1);
  let sends=0;await Promise.all([sendNativeAssistantReplyOnce((async()=>{sends++;return Response.json({messages:[{id:'wamid.once'}]});}) as typeof fetch),sendNativeAssistantReplyOnce((async()=>{sends++;return Response.json({messages:[{id:'wamid.once'}]});}) as typeof fetch)]);
  assert.equal(sends,1);assert.equal((await query("SELECT * FROM handoff_messages WHERE conversation_id=$1 AND sender='bot'",[j.conversation_id])).rowCount,1);
});
test('lost n8n acceptance is reconciled by the persisted claim; transport retry cannot buy another generation',async()=>{
  const s=await setup(),j=await receive(await s.account());let starts=0;
  const lost=(async(_url,init)=>{const payload=JSON.parse(String(init?.body));assert.equal(payload.token.includes('synthetic-meta-token'),false);const r=await ClaimPOST(post({executionId:'execution-lost-ack'},payload.token),params(j));if((await r.json()).shouldGenerate)starts++;throw Error('synthetic lost ack');}) as typeof fetch;
  await dispatchNativeAssistantOnce(lost);assert.equal((await getNativeAssistantJob(j.id))?.state,'generating');await dispatchNativeAssistantOnce(lost);assert.equal(starts,1);
  assert.equal(await claimNativeAssistantGeneration(identityForJob(j),'execution-replay'),false);
});
test('unknown send is durable, never retried, and reconciles from a signed receipt even after disconnect',async()=>{
  const s=await setup(),a=await s.account(),j=await receive(a);await ready(j);let sends=0;
  const uncertain=(async()=>{sends++;throw Error('synthetic provider timeout');}) as typeof fetch;
  await sendNativeAssistantReplyOnce(uncertain);const unknown=(await getNativeAssistantJob(j.id))!;assert.equal(unknown.state,'send_unknown');assert.ok(unknown.outbound_message_id);
  await sendNativeAssistantReplyOnce(uncertain);await recoverNativeAssistantJobs();assert.equal(sends,1);
  assert.equal(await retryNativeAssistantJob({tenantId:s.tenantId,clientId:s.clientId,jobId:j.id,actorUserId:s.actor,acknowledgeAdditionalUsage:true}),false);
  const before=(await query<{at:Date}>('SELECT last_user_message_at at FROM conversations WHERE id=$1',[j.conversation_id])).rows[0].at;
  await query("UPDATE inbox_channel_accounts SET state='disconnected',access_token_encrypted=NULL WHERE id=$1",[a.id]);
  assert.equal(await ingestMetaEvent({kind:'status',phoneNumberId:a.phone,wabaId:a.waba,externalId:'wamid.confirmed-later',callbackMessageId:unknown.outbound_message_id,errorCode:null,status:'delivered',occurredAt:new Date(),pricing:{category:'service',billable:false,pricingModel:'PMP',recipientMarket:null}}),'processed');
  assert.equal((await getNativeAssistantJob(j.id))?.state,'sent');assert.equal((await query<{at:Date}>('SELECT last_user_message_at at FROM conversations WHERE id=$1',[j.conversation_id])).rows[0].at.getTime(),before.getTime());
  assert.equal((await query<{status:string}>('SELECT status FROM handoff_messages WHERE id=$1',[unknown.outbound_message_id])).rows[0].status,'sent');
});
test('human takeover, new inbound, pilot pause and revocation invalidate generated replies before send',async()=>{
  for(const action of ['human','new_inbound','pause','revoke']){
    const s=await setup(),a=await s.account(),j=await receive(a),g=await ready(j);
    if(action==='human')await query("UPDATE conversations SET mode='human',assigned_agent_user_id=$2 WHERE id=$1",[j.conversation_id,s.actor]);
    if(action==='new_inbound')await deliverToPrototype(a,{...inbound(a,'Una pregunta más reciente'),occurredAt:new Date()});
    if(action==='pause')await configureNativeAssistantAccount({tenantId:s.tenantId,clientId:s.clientId,accountId:a.id,actorUserId:s.actor,enabled:false});
    if(action==='revoke')await query("UPDATE inbox_channel_accounts SET state='attention',access_token_encrypted=NULL WHERE id=$1",[a.id]);
    let sent=0;await sendNativeAssistantReplyOnce((async()=>{sent++;throw Error('should not send');}) as typeof fetch);assert.equal(sent,0,action);
    assert.equal((await ResultPOST(post(g.result,g.token),params(j))).status,409,action);
    // Usage already consumed is still attributable after human takeover/pause.
    assert.equal((await UsagePOST(post(g.usage,g.token),params(j))).status,200,action);
  }
});
test('non-text and non-allowlisted contacts stay manual; disabled route preserves Inbox without jobs',async()=>{
  const s=await setup(),a=await s.account();
  await deliverToPrototype(a,inbound(a,'[Audio]','audio'));
  await deliverToPrototype(a,inbound(a,undefined,undefined,'573000000009'));
  assert.equal((await query('SELECT * FROM native_assistant_jobs WHERE channel_account_id=$1',[a.id])).rowCount,0);
  assert.equal((await query("SELECT * FROM conversations WHERE tenant_id=$1 AND mode='pending'",[s.tenantId])).rowCount,2);
  process.env.NATIVE_ASSISTANT_ENABLED='false';try{await deliverToPrototype(a,inbound(a,undefined,undefined,'573000000008'));}finally{process.env.NATIVE_ASSISTANT_ENABLED='true';}
  assert.equal((await query('SELECT * FROM native_assistant_jobs WHERE channel_account_id=$1',[a.id])).rowCount,0);
});
test('closed window and explicit provider rejection retain bot text, mark pending and never retry automatically',async()=>{
  for(const closed of [true,false]){
    const s=await setup(),a=await s.account(),j=await receive(a);await ready(j);if(closed)await query("UPDATE conversations SET last_user_message_at=now()-interval '25 hours' WHERE id=$1",[j.conversation_id]);
    let sends=0;await sendNativeAssistantReplyOnce((async()=>{sends++;return Response.json({error:{code:131047}},{status:400});}) as typeof fetch);
    assert.equal(sends,closed?0:1);assert.equal((await getNativeAssistantJob(j.id))?.state,'failed');
    assert.equal((await query<{mode:string}>('SELECT mode FROM conversations WHERE id=$1',[j.conversation_id])).rows[0].mode,'pending');
    await sendNativeAssistantReplyOnce((async()=>{throw Error('no automatic retry');}) as typeof fetch);
  }
});
test('restart recovery marks interrupted sends unknown and regenerates only after explicit additional-usage acknowledgement',async()=>{
  const s=await setup(),a=await s.account(),j=await receive(a),i=identityForJob(j);assert.equal(await claimNativeAssistantGeneration(i,'execution-old'),true);
  assert.equal(await reserveNativeAssistantModelCall(i,1,'execution-old'),true);
  await query("UPDATE native_assistant_jobs SET expires_at=now()-interval '1 second' WHERE id=$1",[j.id]);await recoverNativeAssistantJobs();
  assert.equal((await getNativeAssistantJob(j.id))?.state,'attention');
  assert.equal(await retryNativeAssistantJob({tenantId:s.tenantId,clientId:s.clientId,jobId:j.id,actorUserId:s.actor,acknowledgeAdditionalUsage:false}),false);
  assert.equal(await retryNativeAssistantJob({tenantId:s.tenantId,clientId:s.otherClientId,jobId:j.id,actorUserId:s.actor,acknowledgeAdditionalUsage:true}),false);
  assert.equal(await retryNativeAssistantJob({tenantId:s.tenantId,clientId:s.clientId,jobId:j.id,actorUserId:s.actor,acknowledgeAdditionalUsage:true}),true);
  const next=(await getNativeAssistantJob(j.id))!;assert.equal(next.attempt_no,2);assert.equal(await claimNativeAssistantGeneration(i,'execution-late-old'),false);
  const r=await ready(next);const msg=randomUUID();
  await query(`INSERT INTO handoff_messages(id,tenant_id,conversation_id,sender,text,status,occurred_at,metadata) VALUES($1,$2,$3,'bot','Synthetic interrupted send','sending',now(),$4)`,[msg,s.tenantId,j.conversation_id,JSON.stringify({native_assistant_job_id:j.id,native_assistant_attempt:2})]);
  await query("UPDATE native_assistant_jobs SET state='sending',outbound_message_id=$2,lease_until=now()-interval '1 minute',lease_token=gen_random_uuid() WHERE id=$1",[j.id,msg]);
  await recoverNativeAssistantJobs();assert.equal((await getNativeAssistantJob(j.id))?.state,'send_unknown');
  assert.equal(await retryNativeAssistantJob({tenantId:s.tenantId,clientId:s.clientId,jobId:j.id,actorUserId:s.actor,acknowledgeAdditionalUsage:true}),false);
});
test('pilot daily job/model limits hand off without another model authorization',async()=>{
  const s=await setup(),a=await s.account(),j=await receive(a),i=identityForJob(j);
  await query('UPDATE native_assistant_accounts SET max_daily_calls=1 WHERE channel_account_id=$1',[a.id]);
  assert.equal(await claimNativeAssistantGeneration(i,'quota-execution'),true);
  assert.equal(await reserveNativeAssistantModelCall(i,1,'quota-execution'),true);
  assert.equal(await reserveNativeAssistantModelCall(i,2,'quota-execution'),false);
  assert.equal((await query<{mode:string}>('SELECT mode FROM conversations WHERE id=$1',[j.conversation_id])).rows[0].mode,'pending');
  assert.equal((await query('SELECT * FROM native_assistant_model_calls WHERE job_id=$1',[j.id])).rowCount,1);
  const s2=await setup(),b=await s2.account();await query('UPDATE native_assistant_accounts SET max_daily_jobs=1 WHERE channel_account_id=$1',[b.id]);
  const first=await receive(b);await deliverToPrototype(b,{...inbound(b,'Otra consulta'),occurredAt:new Date()});
  assert.equal((await query('SELECT * FROM native_assistant_jobs WHERE channel_account_id=$1',[b.id])).rowCount,1);
  assert.equal((await query<{mode:string}>('SELECT mode FROM conversations WHERE id=$1',[first.conversation_id])).rows[0].mode,'pending');
});
test('same-second messages supersede by committed insertion and stale ready replies cannot block a valid queue item',async()=>{
  const s=await setup(),a=await s.account(),b=await s.account(s.otherClientId),event=inbound(a);
  await deliverToPrototype(a,event);const old=(await query<NativeAssistantJobRow>('SELECT * FROM native_assistant_jobs WHERE channel_account_id=$1',[a.id])).rows[0];await ready(old);
  await deliverToPrototype(a,{...event,externalId:'wamid.next-'+randomUUID(),text:'La consulta más reciente'});
  const next=(await query<NativeAssistantJobRow>('SELECT * FROM native_assistant_jobs WHERE channel_account_id=$1 ORDER BY created_at DESC,id DESC LIMIT 1',[a.id])).rows[0];assert.notEqual(next.id,old.id);
  assert.equal(await claimNativeAssistantGeneration(identityForJob(old),'obsolete'),false);assert.equal(await claimNativeAssistantGeneration(identityForJob(next),'current'),true);
  const valid=await receive(b);await ready(valid);
  // Simulate an obsolete row from an interrupted older configuration without cancelling it via the trigger.
  await query("UPDATE native_assistant_jobs SET state='result_ready',account_revision=account_revision-1 WHERE id=$1",[old.id]);
  let sends=0;const provider=(async()=>{sends++;return Response.json({messages:[{id:'wamid.only-current'}]});}) as typeof fetch;
  await sendNativeAssistantReplyOnce(provider);await sendNativeAssistantReplyOnce(provider);
  assert.equal((await getNativeAssistantJob(old.id))?.state,'cancelled');assert.equal((await getNativeAssistantJob(valid.id))?.state,'sent');assert.equal(sends,1);
});
test('a late dispatch cannot exceed cluster-wide generation concurrency after its transport lease expired',async()=>{
  const s=await setup(),a=await s.account(),b=await s.account(s.otherClientId),t=await setup(),c=await t.account();
  const one=await receive(a),two=await receive(b),late=await receive(c);
  assert.equal(await claimNativeAssistantGeneration(identityForJob(one),'active-1'),true);
  assert.equal(await claimNativeAssistantGeneration(identityForJob(two),'active-2'),true);
  assert.equal(await claimNativeAssistantGeneration(identityForJob(late),'late-3'),false);
  await query("UPDATE conversations SET mode='pending' WHERE id=$1",[one.conversation_id]);
  assert.equal(await claimNativeAssistantGeneration(identityForJob(late),'late-3'),true);
});
