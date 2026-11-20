import {strict as assert} from 'node:assert';
import {createRequire} from 'node:module';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {after,mock,test} from 'node:test';
import {query} from '../../src/db/client.js';
import {cleanupTenant,closeDb,seedMember,seedScenario} from './fixtures.js';

let current:string|null=null;
mock.module('../../web/lib/session.ts',{namedExports:{getServerSession:async()=>current?{user:{id:current,email:`${current}@test.local`},session:{}}:null}});
const req=createRequire(pathToFileURL(resolve(process.cwd(),'web/lib/access.ts')));
const moduleUrl=(s:string)=>pathToFileURL(req.resolve(s)).href;
mock.module(moduleUrl('next/navigation'),{namedExports:{redirect:()=>{throw Error('redirect');},notFound:()=>{throw Error('notFound');}}});
mock.module(moduleUrl('next/headers'),{namedExports:{headers:async()=>new Headers(),cookies:async()=>({get:()=>undefined,getAll:()=>[]})}});
mock.module(moduleUrl('next/cache'),{namedExports:{revalidatePath:()=>{},revalidateTag:()=>{}}});
const {registerNativeAssistantCostRecord}=await import('../../web/lib/nativeAssistantCostActions.js');
const {GET}=await import('../../web/app/api/costos-ia/route.js');
const tenants:string[]=[];after(async()=>{for(const t of tenants)await cleanupTenant(t);await closeDb();});

test('client owner cannot register tariffs/charges/allocations or read another business via direct costs URL',async()=>{
  const s=await seedScenario();tenants.push(s.tenantId);
  current=await seedMember(s.tenantId,{role:'member',clientId:s.clientId,clientRole:'owner'});
  await assert.rejects(registerNativeAssistantCostRecord('{}'),/Forbidden/);
  assert.equal((await query(`SELECT count(*)::int n FROM native_assistant_meta_tariffs WHERE tenant_id=$1`,[s.tenantId])).rows[0].n,0);
  const denied=await GET(new Request(`http://localhost/api/costos-ia?cliente=${s.otherClientId}`));assert.equal(denied.status,404);
  const wide=await GET(new Request('http://localhost/api/costos-ia'));assert.equal(wide.status,404);
  current=null;assert.equal((await GET(new Request('http://localhost/api/costos-ia'))).status,401);
});
test('agency record uses server tenant and actor; caller cannot inject another scope or mutate a stored tariff',async()=>{
  const s=await seedScenario();tenants.push(s.tenantId);current=await seedMember(s.tenantId);
  const record={kind:'meta_tariff',version:'synthetic',recipientMarket:'TEST_MARKET',category:'utility',currency:'COP',amount:'1.234',effectiveFrom:'2026-11-01',effectiveTo:'2026-11-30',sourceRef:'test-only-not-provider-rate'};
  assert.equal((await registerNativeAssistantCostRecord(JSON.stringify({...record,tenantId:s.otherClientId}))).ok,false);
  assert.equal((await registerNativeAssistantCostRecord(JSON.stringify(record))).ok,true);
  const rows=(await query<{tenant_id:string;recorded_by:string;amount:string}>(`SELECT tenant_id,recorded_by,amount::text FROM native_assistant_meta_tariffs WHERE tenant_id=$1`,[s.tenantId])).rows;
  assert.equal(rows.length,1);assert.equal(rows[0].recorded_by,current);assert.equal(rows[0].tenant_id,s.tenantId);
  assert.equal((await registerNativeAssistantCostRecord(JSON.stringify({...record,amount:'999'}))).ok,false);
});
