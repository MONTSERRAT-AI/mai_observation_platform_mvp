import {strict as assert} from 'node:assert';
import {randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {after,mock,test} from 'node:test';
import {query} from '../../src/db/client.js';
import {setClientModuleEnabled} from '../../src/db/repositories/clientModules.js';
import {transitionMode} from '../../src/db/repositories/handoff.js';
import {cleanupTenant,closeDb,seedScenario,seedMember,seedWorkflow} from './fixtures.js';

/**
 * saas-B — the Inbox «Devolver al bot» on a conversation linked to a Meta connection. Before, only the
 * native-assistant prototype pilot made it returnable; a thread the ENGINE answers, or a client's n8n
 * workflow thread linked by #219 (Gallery after the switch), was refused with «no tiene un asistente».
 * Synthetic data only; no network.
 */
let CURRENT:{id:string;email:string}|null=null;
mock.module('../../web/lib/session.ts',{namedExports:{getServerSession:async()=>CURRENT?{user:CURRENT,session:{}}:null}});
const req=createRequire(pathToFileURL(resolve(process.cwd(),'web/lib/access.ts'))),urlOf=(spec:string)=>pathToFileURL(req.resolve(spec)).href;
mock.module(urlOf('next/navigation'),{namedExports:{redirect:()=>{throw Error('redirect');},notFound:()=>{throw Error('notFound');}}});
mock.module(urlOf('next/headers'),{namedExports:{headers:async()=>new Headers(),cookies:async()=>({get:()=>undefined,getAll:()=>[]})}});
mock.module(urlOf('next/cache'),{namedExports:{revalidatePath:()=>{},revalidateTag:()=>{}}});
const {returnConversationToBotAction,dismissConversationAction}=await import('../../web/lib/inboxActions.js');
const {loadInboxChannel}=await import('../../web/lib/inboxData.js');

const KEYS=['MAI_ENV','RAILWAY_ENVIRONMENT_NAME','MAI_ENGINE_TEST_CLIENT_IDS','NATIVE_ASSISTANT_ENABLED'];
const previous=Object.fromEntries(KEYS.map(k=>[k,process.env[k]]));
Object.assign(process.env,{MAI_ENV:'staging'});delete process.env.RAILWAY_ENVIRONMENT_NAME;delete process.env.NATIVE_ASSISTANT_ENABLED;
const tenants:string[]=[];
after(async()=>{for(const id of tenants)await cleanupTenant(id);await closeDb();for(const k of KEYS){if(previous[k]===undefined)delete process.env[k];else process.env[k]=previous[k];}});
const asUser=(id:string)=>{CURRENT={id,email:id+'@test.local'};};

/** A connected Meta account with NO native-assistant pilot, and one linked conversation a person handles. */
async function fixture(opts:{workflowThread:boolean}){
  const s=await seedScenario();tenants.push(s.tenantId);
  await setClientModuleEnabled({tenantId:s.tenantId,clientId:s.clientId,moduleKey:'inbox',enabled:true});
  const userId=await seedMember(s.tenantId,{role:'member',clientId:s.clientId}),owner=await seedMember(s.tenantId);
  const wf=`wf-${randomUUID().slice(0,8)}`;if(opts.workflowThread)await seedWorkflow(s.tenantId,s.clientId,wf);
  const accountId=randomUUID(),conversationId=randomUUID(),recipient='573000000001';
  await query(`INSERT INTO inbox_channel_accounts(id,tenant_id,client_id,kind,transport,label,state,external_account_id,waba_id,access_token_encrypted,last_verified_at,webhook_verified_at,thread_namespace)
    VALUES($1,$2,$3,'whatsapp','meta','Synthetic engine account','connected',$4,'synthetic-waba','synthetic-encrypted',now(),now(),$5)`,
    [accountId,s.tenantId,s.clientId,'synthetic-'+accountId,opts.workflowThread?wf:null]);
  const namespace=opts.workflowThread?wf:'inbox-channel:'+accountId;
  await query(`INSERT INTO conversations(id,tenant_id,n8n_workflow_id,conversation_ref,mode,assigned_agent_user_id) VALUES($1,$2,$3,$4,'human',$5)`,[conversationId,s.tenantId,namespace,recipient,userId]);
  await query(`INSERT INTO inbox_channel_conversations(tenant_id,client_id,account_id,conversation_id,recipient_address) VALUES($1,$2,$3,$4,$5)`,[s.tenantId,s.clientId,accountId,conversationId,recipient]);
  asUser(userId);return {...s,userId,owner,accountId,conversationId};
}
type F=Awaited<ReturnType<typeof fixture>>;
const modeOf=async(id:string)=>(await query<{mode:string}>(`SELECT mode FROM conversations WHERE id=$1`,[id])).rows[0].mode;
/** The client on «mai» (stored as the switch stores it; its prerequisite checks are switch.ts's own tests). */
const toMai=async(f:F)=>{process.env.MAI_ENGINE_TEST_CLIENT_IDS=f.clientId;await query(`INSERT INTO client_assistant_settings(tenant_id,client_id,mode) VALUES($1,$2,'mai') ON CONFLICT (client_id) DO UPDATE SET mode='mai'`,[f.tenantId,f.clientId]);};

test('the connection\'s own thread, answered by the ENGINE (client on «mai»): offered and returned to the bot', async()=>{
  const f=await fixture({workflowThread:false});await toMai(f);
  assert.equal((await loadInboxChannel(f.tenantId,f.clientId,f.conversationId))?.assistantAvailable,true);
  const r=await returnConversationToBotAction(f.clientId,f.conversationId);
  assert.equal(r.ok,true,JSON.stringify(r));assert.equal(await modeOf(f.conversationId),'bot');
});

test('the connection\'s own thread with NO bot (client not on «mai», no pilot): still refused — nothing changes', async()=>{
  const f=await fixture({workflowThread:false});
  assert.equal((await loadInboxChannel(f.tenantId,f.clientId,f.conversationId))?.assistantAvailable,false);
  assert.equal((await returnConversationToBotAction(f.clientId,f.conversationId)).ok,false);
  assert.equal(await modeOf(f.conversationId),'human');
  // «mai» stored but no engine can answer it (not the staging test client): no bot either.
  await toMai(f);process.env.MAI_ENGINE_TEST_CLIENT_IDS='';
  assert.equal((await loadInboxChannel(f.tenantId,f.clientId,f.conversationId))?.assistantAvailable,false);
  assert.equal((await returnConversationToBotAction(f.clientId,f.conversationId)).ok,false);
  assert.equal(await modeOf(f.conversationId),'human');
});

test('a client\'s n8n WORKFLOW thread linked to the connection (Gallery after #219): returnable as before the link, on any switch value', async()=>{
  const f=await fixture({workflowThread:true});
  assert.equal((await loadInboxChannel(f.tenantId,f.clientId,f.conversationId))?.assistantAvailable,true);
  assert.equal((await returnConversationToBotAction(f.clientId,f.conversationId)).ok,true);
  assert.equal(await modeOf(f.conversationId),'bot');
  // pending → bot through «Descartar» uses the same gate.
  await query(`UPDATE conversations SET mode='pending',assigned_agent_user_id=NULL WHERE id=$1`,[f.conversationId]);
  assert.equal((await dismissConversationAction(f.clientId,f.conversationId)).ok,true);
  assert.equal(await modeOf(f.conversationId),'bot');
});

test('the gate inside transitionMode decides by itself (a direct call, not only the UI pre-check)', async()=>{
  const f=await fixture({workflowThread:false});
  const gate={source:'agent' as const,agentUserId:f.userId,expectedFrom:'human' as const,inboxGate:{clientId:f.clientId},nativeAssistantGate:{clientId:f.clientId,canSupervise:false}};
  await assert.rejects(transitionMode(f.tenantId,f.conversationId,'bot',gate),{name:'NativeAssistantUnavailableError'});
  await toMai(f);
  assert.equal((await transitionMode(f.tenantId,f.conversationId,'bot',gate)).changed,true);
});
