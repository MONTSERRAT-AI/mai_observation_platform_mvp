import {strict as assert} from 'node:assert';
import {randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {after,mock,test} from 'node:test';
import {query} from '../../src/db/client.js';
import {setClientModuleEnabled} from '../../src/db/repositories/clientModules.js';
import {getNativeAssistantAccount} from '../../src/db/repositories/nativeAssistant.js';
import {cleanupTenant,closeDb,seedMember,seedScenario} from './fixtures.js';
let current:{id:string;email:string}|null=null;
mock.module('../../web/lib/session.ts',{namedExports:{getServerSession:async()=>current?{user:current,session:{}}:null}});
const req=createRequire(pathToFileURL(resolve(process.cwd(),'web/lib/access.ts')));
const url=(name:string)=>pathToFileURL(req.resolve(name)).href;
mock.module(url('next/navigation'),{namedExports:{redirect:()=>{throw new Error('redirect');},notFound:()=>{throw new Error('notFound');}}});
mock.module(url('next/headers'),{namedExports:{headers:async()=>new Headers(),cookies:async()=>({get:()=>undefined,getAll:()=>[]})}});
const {loadNativeAssistantAccount,configureNativeAssistantAction,recoverNativeAssistantJobAction}=await import('../../web/lib/nativeAssistantActions.js');
const tenants:string[]=[];
after(async()=>{for(const t of tenants)await cleanupTenant(t);await closeDb();});
const asUser=(id:string)=>{current={id,email:`${id}@test.local`};};
test('only agency explicitly approves a controlled pilot; business owners may pause it but cannot approve or expand recipients',async()=>{
  const s=await seedScenario();tenants.push(s.tenantId);
  await setClientModuleEnabled({tenantId:s.tenantId,clientId:s.clientId,moduleKey:'inbox',enabled:true});
  const agency=await seedMember(s.tenantId),owner=await seedMember(s.tenantId,{role:'member',clientId:s.clientId,clientRole:'owner'});
  const reader=await seedMember(s.tenantId,{role:'member',clientId:s.clientId,clientRole:'setter'});
  const accountId=(await query<{id:string}>(`INSERT INTO inbox_channel_accounts(tenant_id,client_id,kind,label,state) VALUES($1,$2,'whatsapp','Cuenta piloto aislada','configuring') RETURNING id`,[s.tenantId,s.clientId])).rows[0].id;
  const approval={enabled:false,approvePilot:true,acknowledgeControlledRecipients:true,allowedRecipients:['+573005550142'],maxDailyJobs:5};
  asUser(owner);
  assert.equal((await configureNativeAssistantAction(s.clientId,accountId,approval)).ok,false);
  assert.equal((await configureNativeAssistantAction(s.clientId,accountId,{enabled:false})).ok,false,'unapproved business cannot self-enable by manipulating fields');
  asUser(agency);
  for(const patch of [{acknowledgeControlledRecipients:false},{enabled:true},{allowedRecipients:[]},{allowedRecipients:['573005550142']},{allowedRecipients:Array(6).fill('+573005550142')},{maxDailyJobs:0}]){
    assert.equal((await configureNativeAssistantAction(s.clientId,accountId,{...approval,...patch})).ok,false);
  }
  const saved=await configureNativeAssistantAction(s.clientId,accountId,approval);
  assert.ok(saved.ok);if(saved.ok){assert.equal(saved.settings.enabled,false);assert.equal(saved.settings.pilotApproved,true);assert.deepEqual(saved.settings.allowedRecipients,approval.allowedRecipients);}
  assert.equal((await getNativeAssistantAccount(s.tenantId,s.clientId,accountId))!.approved_by,agency);
  asUser(owner);
  assert.equal((await configureNativeAssistantAction(s.clientId,accountId,{enabled:false,allowedRecipients:['+573005550143']})).ok,false);
  assert.equal((await configureNativeAssistantAction(s.clientId,accountId,{enabled:false})).ok,true,'business may pause an already approved pilot');
  assert.equal((await configureNativeAssistantAction(s.clientId,accountId,{enabled:true})).ok,false,'no connection evidence / external motor means activation stays blocked');
  const own=await loadNativeAssistantAccount(s.clientId,accountId);assert.ok(own.ok);if(own.ok){assert.equal(own.canApprove,false);assert.equal(own.canManage,true);}
  assert.equal((await loadNativeAssistantAccount(s.otherClientId,accountId)).ok,false);
  assert.equal((await loadNativeAssistantAccount(s.clientId,randomUUID())).ok,false);
  assert.equal((await recoverNativeAssistantJobAction(s.clientId,accountId,randomUUID(),{acknowledgeAdditionalUsage:false})).ok,false);
  assert.equal((await recoverNativeAssistantJobAction(s.clientId,accountId,randomUUID(),{acknowledgeAdditionalUsage:true})).ok,false,'a made-up or foreign job cannot be recovered through this account');
  asUser(reader);
  const read=await loadNativeAssistantAccount(s.clientId,accountId);assert.ok(read.ok);if(read.ok){assert.equal(read.canManage,false);assert.equal(read.canApprove,false);}
  assert.equal((await configureNativeAssistantAction(s.clientId,accountId,{enabled:false})).ok,false);
});
