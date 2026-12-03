import {strict as assert} from 'node:assert';
import {test,after} from 'node:test';
import {randomUUID} from 'node:crypto';
import {query} from '../../src/db/client.js';
import {readPipelinePage,getCohortFunnel,getPipelineBoardDetail,listBoardOpportunities,listAwaitingBusinessReply} from '../../src/db/repositories/pipeline.js';
import {seedScenario,seedContact,seedWorkflow,cleanupTenant,closeDb} from './fixtures.js';
import {getOrCreateConversation} from '../../src/db/repositories/handoff.js';
import {toBoardCard} from '../../web/lib/pipelineBoard.js';
const tenants:string[]=[];
after(async()=>{for(const id of tenants)await cleanupTenant(id);await closeDb();});
async function fixture(){const s=await seedScenario({enableCrm:true});tenants.push(s.tenantId);return s;}
async function opp(s:Awaited<ReturnType<typeof fixture>>,options:{stage?:string;status?:string;lead?:string;created?:string;booked?:boolean;paid?:boolean;name?:string;conversation?:string}={}){
 const contact=await seedContact(s.tenantId,s.clientId,{name:options.name??'Persona '+randomUUID()});
 const stage=options.stage??'lead',status=options.status??'open';
 const id=(await query<{id:string}>(`INSERT INTO opportunities(tenant_id,client_id,contact_id,conversation_id,stage,status,lead_at,created_at,booked_at,paid_at,closed_at,lost_reason) VALUES($1,$2,$3,$4,$5,$6,$7,$8,CASE WHEN $9 THEN now() END,CASE WHEN $10 THEN now() END,CASE WHEN $6 <> 'open' THEN now() END,CASE WHEN $6='lost' THEN 'precio' END) RETURNING id`,[s.tenantId,s.clientId,contact,options.conversation??null,stage,status,options.lead??'2026-11-01T05:00:00Z',options.created??'2026-10-01T05:00:00Z',options.booked??false,options.paid??false])).rows[0].id;
 return {id,contact};
}
test('canonical initiated date: business month [from,to), detail outside filters, tenant isolation',async()=>{
 const s=await fixture();
 const included=await opp(s,{lead:'2026-11-01T05:00:00Z',created:'2026-10-31T04:00:00Z'});
 await opp(s,{lead:'2026-11-01T04:59:59Z',created:'2026-11-20T12:00:00Z'});
 await opp(s,{lead:'2026-12-01T05:00:00Z',created:'2026-11-20T12:00:00Z'});
 const filter={openedFrom:'2026-11-01T05:00:00Z',openedTo:'2026-12-01T05:00:00Z'};
 const result=await readPipelinePage(s.tenantId,s.clientId,filter);
 assert.deepEqual(result.rows.map(r=>r.id),[included.id]);assert.equal(result.summary.total,1);
 assert.deepEqual((await listBoardOpportunities(s.tenantId,s.clientId,filter)).map(r=>r.id),[included.id]);
 assert.equal((await getCohortFunnel(s.tenantId,s.clientId,{},filter.openedFrom,filter.openedTo)).cohort,1);
 assert.equal((await readPipelinePage(s.tenantId,s.clientId,{...filter,search:'inexistente'})).total,0);
 assert.equal((await getPipelineBoardDetail(s.tenantId,s.clientId,included.id))?.id,included.id);
 assert.equal(await getPipelineBoardDetail(s.tenantId,s.otherClientId,included.id),null);
 assert.equal(await getPipelineBoardDetail(randomUUID(),s.clientId,included.id),null);
});
test('537 sales and 237 waiting for business: complete aggregates, stable pages, local filters never change snapshot',async()=>{
 const s=await fixture(),wf='compact-'+randomUUID();await seedWorkflow(s.tenantId,s.clientId,wf);
 for(let i=0;i<537;i++){
  let conversation:string|undefined;
  if(i<237){const c=await getOrCreateConversation(s.tenantId,wf,'compact-'+i);conversation=c.id;await query(`INSERT INTO handoff_messages(tenant_id,conversation_id,sender,status,text,content_type,occurred_at) VALUES($1,$2,'user','received','Pregunta','text',now())`,[s.tenantId,c.id]);}
  const o=await opp(s,{name:'Persona '+i,conversation});
  if(conversation)await query('UPDATE conversations SET contact_id=$1 WHERE id=$2',[o.contact,conversation]);
 }
 const baseline=await readPipelinePage(s.tenantId,s.clientId,{pageSize:37},true);
 assert.equal(baseline.total,537);assert.equal(baseline.summary.total,537);assert.equal(baseline.summary.tabs.reply,237);
 assert.equal(baseline.summary.current.lead,537);
 const ids:string[]=[];
 for(let page=1;page<=Math.ceil(537/37);page++){const result=await readPipelinePage(s.tenantId,s.clientId,{pageSize:37,page},true);ids.push(...result.rows.map(r=>r.id));assert.deepEqual(result.summary,baseline.summary);}
 assert.equal(ids.length,537);assert.equal(new Set(ids).size,537);
 const queue=await readPipelinePage(s.tenantId,s.clientId,{tab:'reply',pageSize:100,page:3},true);
 assert.equal(queue.total,237);assert.equal(queue.rows.length,37);assert.deepEqual(queue.summary,baseline.summary);
 const none=await readPipelinePage(s.tenantId,s.clientId,{search:'ninguna coincidencia',stage:'booked',page:999},true);
 assert.equal(none.page,1);assert.equal(none.total,0);assert.deepEqual(none.summary,baseline.summary);
 const last=await readPipelinePage(s.tenantId,s.clientId,{page:999,pageSize:37});assert.equal(last.page,15);assert.equal(last.rows.length,19);
 assert.equal(last.summary.money,null);
 // A priced booking outside page 1 must still contribute its full value to the snapshot.
 const pricedId=ids.at(-1)!;
 await query("UPDATE opportunities SET stage='booked',booked_at=now() WHERE id=$1",[pricedId]);
 await query(`INSERT INTO appointments(tenant_id,client_id,site_id,staff_id,service_id,opportunity_id,start_at,service_end_at,blocked_from,blocked_until,service_name_snapshot,duration_min_snapshot,price_snapshot,status,origin,created_by_type)
 VALUES($1,$2,$3,$4,$5,$6,now()+interval '2 days',now()+interval '2 days 1 hour',now()+interval '2 days',now()+interval '2 days 1 hour','Corte',60,60000,'scheduled','internal','agent')`,[s.tenantId,s.clientId,s.siteId,s.staffA,s.serviceHaircut,pricedId]);
 const priced=await readPipelinePage(s.tenantId,s.clientId,{pageSize:37},true);
 assert.ok(!priced.rows.some(r=>r.id===pricedId));
 assert.equal(priced.summary.money?.booked,60000);
 assert.equal(priced.summary.current.booked,1);

 // Legacy queues use the same canonical start date too.
 assert.equal((await listAwaitingBusinessReply(s.tenantId,s.clientId,{openedFrom:'2026-11-01T05:00:00Z'},500)).length,237);
});
test('current vs reached: cancellation, attended won without payment, historical stage and zero cohort',async()=>{
 const s=await fixture();
 await opp(s,{stage:'qualified',booked:true}); // cancelled appointment: once reached booked
 await opp(s,{stage:'attended',status:'won',booked:true});
 await opp(s,{stage:'lead',status:'lost'});
 const current=await readPipelinePage(s.tenantId,s.clientId,{},true);
 const reached=await getCohortFunnel(s.tenantId,s.clientId,{});
 assert.equal(current.summary.total,3);assert.equal(current.summary.current.booked,0);assert.equal(current.summary.current.attended,1);
 assert.equal(current.summary.won,1);assert.equal(current.summary.open,1);assert.equal(current.summary.lost,1);
 assert.equal(reached.reached_booked,2);assert.equal(reached.reached_paid,0);
 assert.deepEqual(current.summary.money,{booked:0,attended:0,paid:0,unclosed:0});
 const empty=await readPipelinePage(s.tenantId,s.clientId,{openedFrom:'2099-01-01T00:00:00Z'},true);
 assert.equal(empty.summary.total,0);assert.equal(empty.total,0);assert.deepEqual(empty.summary.current,{lead:0,qualified:0,booked:0,attended:0,paid:0});
 assert.equal(toBoardCard(current.rows[0],false).paidAmount,null);assert.equal(toBoardCard(current.rows[0],false).apptListAmount,null);
});
