import {strict as assert} from 'node:assert';
import {after,mock,test} from 'node:test';
import {createRequire} from 'node:module';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {cleanupTenant,closeDb,seedMember,seedScenario} from './fixtures.js';

let current:{id:string;email:string}|null=null;
mock.module('../../web/lib/session.ts',{namedExports:{getServerSession:async()=>current?{user:current,session:{}}:null}});
const req=createRequire(pathToFileURL(resolve('web/lib/access.ts')));
const url=(spec:string)=>pathToFileURL(req.resolve(spec)).href;
mock.module(url('next/navigation'),{namedExports:{redirect:()=>{throw new Error('redirect');},notFound:()=>{throw new Error('notFound');}}});
mock.module(url('next/headers'),{namedExports:{headers:async()=>new Headers(),cookies:async()=>({get:()=>undefined,getAll:()=>[]})}});
mock.module(url('next/cache'),{namedExports:{revalidatePath:()=>{},revalidateTag:()=>{}}});
// Only the read side fails. Permission, client/module/site/staff scoping and the
// availability engine below still run against the isolated test database.
mock.module('../../src/db/repositories/scheduling/occupancyReads.ts',{namedExports:{
  occupancyDays:async()=>{throw new Error('read connection lost');},
  sumOccupancyByStaff:()=>[],
  occupancyTotalsByStaff:async()=>{throw new Error('read connection lost');},
  freeMinutesByStaff:async()=>{throw new Error('read connection lost');},
  occupancySeriesByStaff:async()=>{throw new Error('read connection lost');},
  occupancyCalculatedAt:async()=>{throw new Error('read connection lost');},
}});
const {loadOccupancyView}=await import('../../web/lib/occupancyData.js');
const tenants:string[]=[];
after(async()=>{for(const t of tenants)await cleanupTenant(t);await closeDb();});

test('read failure after authorization keeps a scoped error view with unavailable calculations, never a generic page failure or invented cached timestamp',async()=>{
  const s=await seedScenario({enableScheduling:true});tenants.push(s.tenantId);
  const id=await seedMember(s.tenantId,{role:'member',clientId:s.clientId,clientRole:'setter'});
  current={id,email:id+'@test.local'};
  const res=await loadOccupancyView(s.clientId,{g:'semana',d:'2020-06-02'});
  assert.ok(res.ok);if(!res.ok)return;
  assert.equal(res.view.results?.state,'error');
  assert.equal(res.view.results?.calculatedAt,null,'no fabricated last-calculation timestamp');
  assert.equal(res.view.rows.length,2,'professional structure survives even though totals failed');
  assert.deepEqual(new Set(res.view.results?.missingStaffIds),new Set([s.staffA,s.staffB]));
  assert.deepEqual(new Set(res.view.results?.nextMissingStaffIds),new Set([s.staffA,s.staffB]));
  assert.ok(res.view.results?.weeks.every(b=>b.missing&&b.percent===null));
  assert.ok(res.view.heatmap,'available independent data remains usable');
  assert.equal(res.view.canMoney,false);assert.equal(JSON.stringify(res.view).includes('collectedAmount'),false);
  const other=await loadOccupancyView(s.otherClientId,{g:'semana',d:'2020-06-02'});
  assert.equal(other.ok,false,'an unavailable query must not bypass the business gate');
});
