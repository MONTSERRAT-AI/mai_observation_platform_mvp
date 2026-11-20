import { strict as assert } from 'node:assert';
import { test, after } from 'node:test';
import { query } from '../../src/db/client.js';
import { readPipelinePage } from '../../src/db/repositories/pipeline.js';
import { seedScenario, seedContact, cleanupTenant, closeDb } from './fixtures.js';

const tenants: string[] = [];
after(async () => { for (const id of tenants) await cleanupTenant(id); await closeDb(); });
test('stalled is time in current stage, not creation/last message/backfill; scope and local filters stay independent', async () => {
  const s = await seedScenario({ enableCrm: true }); tenants.push(s.tenantId);
  async function sale(name: string, stage = 'lead', status = 'open', client = s.clientId) {
    const contact = await seedContact(s.tenantId,client,{name});
    return (await query<{id:string}>(`INSERT INTO opportunities(tenant_id,client_id,contact_id,stage,status,lead_at,created_at,paid_at,closed_at,lost_reason)
      VALUES($1,$2,$3,$4,$5,now()-interval '30 days',now()-interval '30 days',CASE WHEN $4='paid' THEN now() END,CASE WHEN $5<>'open' THEN now() END,CASE WHEN $5='lost' THEN 'precio' END) RETURNING id`,[s.tenantId,client,contact,stage,status])).rows[0].id;
  }
  async function event(id: string, to: string, age: number, from: string|null = null, reason: string|null = null, client = s.clientId) {
    await query(`INSERT INTO opportunity_stage_events(tenant_id,client_id,opportunity_id,from_stage,to_stage,from_status,to_status,actor,reason,occurred_at)
      VALUES($1,$2,$3,$4,$5,NULL,'open','system',$6,now()-($7::int*interval '1 hour'))`,[s.tenantId,client,id,from,to,reason,age]);
  }
  const old = await sale('Etapa antigua'); await event(old,'lead',49);
  const returned = await sale('Retornó hace una hora'); await event(returned,'lead',700); await event(returned,'qualified',72,'lead'); await event(returned,'lead',1,'qualified');
  const noEvent = await sale('Sin historial fiable');
  const backfill = await sale('Backfill'); await event(backfill,'lead',700,null,'backfill');
  const mismatch = await sale('Etapa no coincide','booked'); await event(mismatch,'qualified',70,'lead');
  const lost = await sale('Perdida','lead','lost'); await event(lost,'lead',70);
  const paid = await sale('Pagada','paid','won'); await event(paid,'paid',70,'attended');
  const foreign = await sale('Otro cliente','lead','open',s.otherClientId); await event(foreign,'lead',70,null,null,s.otherClientId);
  const baseline = await readPipelinePage(s.tenantId,s.clientId,{},false);
  assert.equal(baseline.summary.total,7);
  assert.deepEqual(baseline.summary.stalled,{count:1,unknown:3});
  assert.equal(baseline.summary.money,null);
  assert.equal(baseline.summary.origins?.reduce((sum,o)=>sum+o.opened,0),7);
  assert.equal(baseline.summary.origins?.reduce((sum,o)=>sum+o.paid,0),1);
  const stalled = await readPipelinePage(s.tenantId,s.clientId,{stalled:true},false);
  assert.deepEqual(stalled.rows.map(r=>r.id),[old]);
  assert.deepEqual(stalled.summary,baseline.summary);
  const miss = await readPipelinePage(s.tenantId,s.clientId,{stalled:true,search:'Sin coincidencia'},false);
  assert.equal(miss.total,0); assert.deepEqual(miss.summary,baseline.summary);
  assert.equal((await readPipelinePage(s.tenantId,s.otherClientId,{stalled:true})).summary.stalled?.count,1);
  assert.ok(!stalled.rows.some(r=>[returned,noEvent,backfill,mismatch,lost,paid,foreign].includes(r.id)));
});
