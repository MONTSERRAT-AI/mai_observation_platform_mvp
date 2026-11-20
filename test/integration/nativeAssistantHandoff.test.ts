import {strict as assert} from 'node:assert';
import {randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {after,mock,test} from 'node:test';
import {query,pool} from '../../src/db/client.js';
import {setClientModuleEnabled} from '../../src/db/repositories/clientModules.js';
import {transitionMode} from '../../src/db/repositories/handoff.js';
import {autoReturnIfStale} from '../../src/handoff/autoReturn.js';
import {cleanupTenant,closeDb,seedScenario,seedMember} from './fixtures.js';

let CURRENT:{id:string;email:string}|null=null;
mock.module('../../web/lib/session.ts',{namedExports:{getServerSession:async()=>CURRENT?{user:CURRENT,session:{}}:null}});
const req=createRequire(pathToFileURL(resolve(process.cwd(),'web/lib/access.ts'))),urlOf=(spec:string)=>pathToFileURL(req.resolve(spec)).href;
mock.module(urlOf('next/navigation'),{namedExports:{redirect:()=>{throw Error('redirect');},notFound:()=>{throw Error('notFound');}}});
mock.module(urlOf('next/headers'),{namedExports:{headers:async()=>new Headers(),cookies:async()=>({get:()=>undefined,getAll:()=>[]})}});
mock.module(urlOf('next/cache'),{namedExports:{revalidatePath:()=>{},revalidateTag:()=>{}}});
const {takeConversationAction,dismissConversationAction,returnConversationToBotAction}=await import('../../web/lib/inboxActions.js');
const {loadInboxChannel}=await import('../../web/lib/inboxData.js');
const testEnv={NATIVE_ASSISTANT_ENABLED:'true',NATIVE_ASSISTANT_N8N_AUTH_TOKEN:'synthetic-engine-key-not-a-real-secret',NATIVE_ASSISTANT_JOB_SECRET:'synthetic-job-key-not-a-real-secret-000',NATIVE_ASSISTANT_ENGINE_ID:'shared-handoff-test',NATIVE_ASSISTANT_MODEL:'test-model-not-a-provider-call',NATIVE_ASSISTANT_N8N_WEBHOOK_URL:'https://n8n.example.test/webhook/pilot'};
const previous=Object.fromEntries(Object.keys(testEnv).map(k=>[k,process.env[k]]));Object.assign(process.env,testEnv);
const tenants:string[]=[];
after(async()=>{for(const id of tenants)await cleanupTenant(id);await closeDb();for(const key of Object.keys(testEnv)){if(previous[key]===undefined)delete process.env[key];else process.env[key]=previous[key];}});
const asUser=(id:string)=>{CURRENT={id,email:id+'@test.local'};};
async function fixture(){
  const s=await seedScenario();tenants.push(s.tenantId);await setClientModuleEnabled({tenantId:s.tenantId,clientId:s.clientId,moduleKey:'inbox',enabled:true});
  const userId=await seedMember(s.tenantId,{role:'member',clientId:s.clientId}),colleague=await seedMember(s.tenantId,{role:'member',clientId:s.clientId}),owner=await seedMember(s.tenantId);
  const accountId=randomUUID(),conversationId=randomUUID();
  await query(`INSERT INTO inbox_channel_accounts(id,tenant_id,client_id,kind,transport,label,state,external_account_id,waba_id,access_token_encrypted,last_verified_at,webhook_verified_at)
    VALUES($1,$2,$3,'whatsapp','meta','Synthetic pilot','connected',$4,'synthetic-waba','synthetic-encrypted',now(),now())`,[accountId,s.tenantId,s.clientId,'synthetic-'+accountId]);
  await query(`INSERT INTO conversations(id,tenant_id,n8n_workflow_id,conversation_ref,mode,assigned_agent_user_id) VALUES($1,$2,$3,'synthetic-recipient','human',$4)`,[conversationId,s.tenantId,'inbox-channel:'+accountId,userId]);
  await query(`INSERT INTO inbox_channel_conversations(tenant_id,client_id,account_id,conversation_id,recipient_address) VALUES($1,$2,$3,$4,'573000000001')`,[s.tenantId,s.clientId,accountId,conversationId]);
  await query(`INSERT INTO native_assistant_accounts(channel_account_id,tenant_id,client_id,enabled,pilot_approved,approved_by,approved_at,allowed_recipients)
    VALUES($1,$2,$3,true,true,$4,now(),'{573000000001}')`,[accountId,s.tenantId,s.clientId,owner]);
  asUser(userId);return {...s,userId,colleague,owner,accountId,conversationId};
}
const state=async(id:string)=>(await query<{mode:string;assigned_agent_user_id:string|null}>(`SELECT mode,assigned_agent_user_id FROM conversations WHERE id=$1`,[id])).rows[0];

test('native assigned employee can return, take and dismiss only an explicitly active account; no proactive message',async()=>{
  const s=await fixture();assert.equal((await loadInboxChannel(s.tenantId,s.clientId,s.conversationId))?.assistantAvailable,true);
  const returned=await returnConversationToBotAction(s.clientId,s.conversationId);assert.equal(returned.ok,true);assert.equal(returned.header?.channelAccount?.assistantAvailable,true);assert.equal(returned.header?.mode,'bot');assert.equal((await state(s.conversationId)).assigned_agent_user_id,null);
  assert.equal((await takeConversationAction(s.clientId,s.conversationId)).ok,true);
  await query(`UPDATE conversations SET mode='pending',assigned_agent_user_id=NULL WHERE id=$1`,[s.conversationId]);
  assert.equal((await dismissConversationAction(s.clientId,s.conversationId)).ok,true);
  assert.equal((await state(s.conversationId)).mode,'bot');assert.equal((await query(`SELECT 1 FROM handoff_messages WHERE conversation_id=$1`,[s.conversationId])).rowCount,0);
  const transitions=(await query(`SELECT from_mode,to_mode,source,agent_user_id FROM conversation_mode_transitions WHERE conversation_id=$1 ORDER BY created_at,id`,[s.conversationId])).rows;
  assert.deepEqual(transitions.map(t=>[t.from_mode,t.to_mode]),[['human','bot'],['bot','human'],['pending','bot']]);assert.ok(transitions.every(t=>t.source==='agent'&&t.agent_user_id===s.userId));
});
test('non-assigned employee and foreign client are refused; supervisor may return; assignment is rechecked under lock',async()=>{
  const s=await fixture();asUser(s.colleague);assert.equal((await returnConversationToBotAction(s.clientId,s.conversationId)).ok,false);assert.equal((await returnConversationToBotAction(s.otherClientId,s.conversationId)).ok,false);assert.equal((await state(s.conversationId)).mode,'human');
  const direct=await transitionMode(s.tenantId,s.conversationId,'bot',{source:'agent',agentUserId:s.colleague,expectedFrom:'human',inboxGate:{clientId:s.clientId},nativeAssistantGate:{clientId:s.clientId,canSupervise:false}});assert.equal(direct.changed,false);assert.equal((await state(s.conversationId)).assigned_agent_user_id,s.userId);
  asUser(s.owner);assert.equal((await returnConversationToBotAction(s.clientId,s.conversationId)).ok,true);assert.equal((await state(s.conversationId)).mode,'bot');
});
test('pause, disconnection, recipient restriction, module off and missing runtime cannot offer or execute native return',async()=>{
  const s=await fixture();
  for(const change of ["UPDATE native_assistant_accounts SET enabled=false WHERE channel_account_id=$1","UPDATE native_assistant_accounts SET allowed_recipients='{573000000002}' WHERE channel_account_id=$1","UPDATE inbox_channel_accounts SET state='disconnected' WHERE id=$1"]){
    await query(change,[s.accountId]);assert.equal((await loadInboxChannel(s.tenantId,s.clientId,s.conversationId))?.assistantAvailable,false);assert.equal((await returnConversationToBotAction(s.clientId,s.conversationId)).ok,false);assert.equal((await state(s.conversationId)).mode,'human');
    await query(`UPDATE inbox_channel_accounts SET state='connected' WHERE id=$1`,[s.accountId]);await query(`UPDATE native_assistant_accounts SET enabled=true,allowed_recipients='{573000000001}' WHERE channel_account_id=$1`,[s.accountId]);
  }
  process.env.NATIVE_ASSISTANT_ENABLED='false';try{assert.equal((await loadInboxChannel(s.tenantId,s.clientId,s.conversationId))?.assistantAvailable,false);assert.equal((await returnConversationToBotAction(s.clientId,s.conversationId)).ok,false);}finally{process.env.NATIVE_ASSISTANT_ENABLED='true';}
  await query(`UPDATE client_modules SET enabled=false WHERE tenant_id=$1 AND client_id=$2 AND module_key='inbox'`,[s.tenantId,s.clientId]);assert.equal((await returnConversationToBotAction(s.clientId,s.conversationId)).ok,false);assert.equal((await state(s.conversationId)).mode,'human');
});
test('pause racing a return serializes on account before conversation; committed pause wins without audit',async()=>{
  const s=await fixture(),db=await pool.connect();let pending:Promise<unknown>|undefined;
  try{
    await db.query('BEGIN');await db.query(`SELECT id FROM inbox_channel_accounts WHERE id=$1 FOR UPDATE`,[s.accountId]);const pid=(await db.query<{pid:number}>('SELECT pg_backend_pid() pid')).rows[0].pid;
    pending=returnConversationToBotAction(s.clientId,s.conversationId);void pending.catch(()=>{});
    let blocked=false;for(let i=0;i<100;i++){const r=await query<{blocked:boolean}>(`SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))) blocked`,[pid]);if(r.rows[0].blocked){blocked=true;break;}await new Promise(resolve=>setTimeout(resolve,10));}
    assert.equal(blocked,true,'return must wait for the account lock before changing conversation');
    await db.query(`UPDATE native_assistant_accounts SET enabled=false WHERE channel_account_id=$1`,[s.accountId]);await db.query('COMMIT');
    const result=await pending as {ok:boolean};assert.equal(result.ok,false);assert.equal((await state(s.conversationId)).mode,'human');assert.equal((await query(`SELECT 1 FROM conversation_mode_transitions WHERE conversation_id=$1`,[s.conversationId])).rowCount,0);
  }finally{await db.query('ROLLBACK').catch(()=>{});db.release();if(pending)await pending;}
});
test('native pilot return remains manual even when stale; existing auto-return does not invent eligibility',async()=>{
  const s=await fixture();await query(`UPDATE conversations SET mode='pending',assigned_agent_user_id=NULL WHERE id=$1`,[s.conversationId]);
  await query(`INSERT INTO conversation_mode_transitions(tenant_id,conversation_id,from_mode,to_mode,source,created_at) VALUES($1,$2,'bot','pending','platform_rule',now()-interval '30 hours')`,[s.tenantId,s.conversationId]);
  assert.equal(await autoReturnIfStale(s.tenantId,s.conversationId),false);assert.equal((await state(s.conversationId)).mode,'pending');
});
