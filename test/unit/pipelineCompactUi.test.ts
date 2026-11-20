import {strict as assert} from 'node:assert';
import {test,after,afterEach} from 'node:test';
import {mkdtemp,readFile,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createRequire} from 'node:module';
import {dom} from './support/dom.js';
import {bundlePipeline} from '../ui/pipeline/build.mjs';
import {cohortFunnelSteps,pipelineNextAction,type BoardCard} from '../../web/lib/pipelineBoard.js';
import {makePipelineReferenceFixture,unavailablePipelineResults} from '../../web/lib/pipelineResults.js';
const d=await dom(),dir=await mkdtemp(join(tmpdir(),'montserrat-pipeline-ui-')),output=join(dir,'panel.cjs');
await bundlePipeline(output);
const req=createRequire(new URL('../../web/package.json',import.meta.url));
await writeFile(output,(await readFile(output,'utf8')).replace(/require\("(react(?:\/[^" ]+)?)"\)/g,(_,name)=>`require(${JSON.stringify(req.resolve(name))})`));
const ui=createRequire(import.meta.url)(output),globals=globalThis as any;
afterEach(async()=>{await d.cleanup();localStorage.clear();delete globals.__pipelineQA;});
after(async()=>{await d.cleanup();await rm(dir,{recursive:true,force:true});});
const card=(patch:Partial<BoardCard>={}):BoardCard=>({id:'sale',contactId:'contact',conversationId:'conversation',stage:'lead',status:'open',name:'María',originChip:{label:'WhatsApp',tone:''},originDetail:null,adName:null,isTestAd:false,stageSince:null,lastMessageAt:null,spokeLast:'customer',lostReason:null,lostNote:null,closedAt:null,paidAmount:null,paidMethod:null,lastMessageText:'¿Hay horario?',qualService:null,qualTimeframe:null,qualifiedBy:null,apptStartAt:null,apptStatus:null,apptTz:'America/Bogota',apptListAmount:null,stale:null,avatar:'MC',nameMuted:false,apptId:null,apptService:null,apptStaffName:null,hasPayment:false,paymentTracked:true,...patch});
const summary={total:100,open:45,won:30,lost:25,current:{lead:20,qualified:15,booked:10,attended:5,paid:25},tabs:{all:75,reply:14,waiting:8,lost:25},losses:{precio:5,horario:0,no_respondio:20,no_asistio:0,otro:0},money:{booked:600000,attended:240000,paid:1500000}};
const steps=cohortFunnelSteps({cohort:100,reached_qualified:60,reached_qualified_explicit:60,reached_qualified_implicit:0,reached_booked:40,reached_attended:30,reached_paid:25,lost:25,lost_precio:5,lost_horario:0,lost_no_respondio:20,lost_no_asistio:0,lost_otro:0});
function props(patch:any={}){return {clientId:'test',cards:[card()],initialCard:null,summary,pagination:{page:3,pageSize:10,total:75},period:{key:'2026-11',controlLabel:'Entraron: Noviembre',label:'Noviembre'},periodMonths:[],cohort:{steps,size:100,lost:25},reopenWindowDays:30,campaigns:[],ads:[],filters:{origin:'',campaign:'',ad:'',status:'',q:'',stage:'',tab:'all',loss:''},...patch};}
async function render(patch:any={},query='period=2026-11&page=3'){
 globals.__pipelineQA={query,navigation:[],actions:[]};return d.render(d.h(ui.PipelinePanel,props(patch)));
}
const href=()=>new URL(globals.__pipelineQA.navigation.at(-1),'http://localhost');
test('reference component: four KPIs and distinct cumulative funnel and complete current snapshot',async()=>{
 const host=await render();assert.equal(host.querySelectorAll('.pc-sale').length,1);
 assert.match(d.textOf(host),/25 de 100 leads iniciados/);assert.match(d.textOf(host),/75 leads abiertos o ganados, por etapa actual/);
 assert.equal(host.querySelectorAll('.pr-kpi').length,4);assert.ok(!d.textOf(host).includes('Por responder'));
 assert.equal(host.querySelectorAll('.pr-funnel-row').length,5);assert.equal(host.querySelectorAll('.pr-snapshot-row').length,5);assert.equal(host.querySelectorAll('.pc-surface').length,1);
 assert.match(d.textOf(host),/21–30 de 75 leads/);assert.equal(host.querySelector('.pc-board'),null);
 assert.deepEqual(globals.__pipelineQA.actions,[]);
});
test('stage filter preserves global scope and search, resets page; selected chip clears stage only',async()=>{
 const host=await render({},'period=2026-11&origin=organico&q=Mar&page=3');
 await d.click(host.querySelectorAll('.pr-snapshot-row')[2]);assert.equal(href().searchParams.get('stage'),'booked');assert.equal(href().searchParams.get('page'),null);assert.equal(href().searchParams.get('q'),'Mar');assert.equal(href().searchParams.get('origin'),'organico');
 assert.match(d.textOf(host),/25 de 100 leads iniciados/);
 await d.cleanup();const selected=await render({filters:{...props().filters,stage:'booked'}},'period=2026-11&stage=booked&q=Mar');
 await d.click(selected.querySelector('[aria-label="Quitar Etapa: Reservó"]'));assert.equal(href().searchParams.get('stage'),null);assert.equal(href().searchParams.get('q'),'Mar');
});
test('stage list filters and pagination use URL and retain period/search without stale page',async()=>{
 const host=await render({},'period=2026-11&page=3&stage=lead&q=Mar');
 await d.click(d.getButton('Reservó 10',host));assert.equal(href().searchParams.get('stage'),'booked');assert.equal(href().searchParams.get('page'),null);assert.equal(href().searchParams.get('q'),'Mar');
 await d.click(d.getButton('Siguiente',host));assert.equal(href().searchParams.get('page'),'4');assert.equal(href().searchParams.get('period'),'2026-11');
});
test('explicit saved board preference survives, list default can be restored',async()=>{
 localStorage.setItem('mai.pipelineView','board');const host=await render();assert.ok(host.querySelector('.pc-board'));
 await d.click(d.getButton('Lista',host));assert.equal(host.querySelector('.pc-board'),null);assert.equal(localStorage.getItem('mai.pipelineView'),'list');
});
test('zero cohort and local search miss have different empty explanations, clearing retains period',async()=>{
 const host=await render({cards:[],filters:{...props().filters,q:'Miguel'},pagination:{page:1,pageSize:10,total:0}},'period=2026-11&q=Miguel');
 assert.match(d.textOf(host),/Sin coincidencias para esta búsqueda/);assert.match(d.textOf(host),/100 leads en el resumen/);
 await d.click(d.getButton('Ver todos los leads del periodo',host));assert.equal(href().searchParams.get('period'),'2026-11');assert.equal(href().searchParams.get('q'),null);
 await d.cleanup();const empty=await render({cards:[],summary:{...summary,total:0},cohort:{steps:[],size:0,lost:0},pagination:{page:1,pageSize:10,total:0}});
 assert.match(d.textOf(empty),/No entraron leads/);assert.ok(!d.textOf(empty).includes('NaN'));
});
test('authorized off-page card opens detail even with no visible rows; close does not send',async()=>{
 const host=await render({cards:[],initialCard:card({id:'offpage',name:'Fuera de página'})},'period=2026-11&opp=offpage');
 assert.equal(host.querySelector('[role="dialog"]')?.getAttribute('aria-label'),'Fuera de página');await d.click(d.getButton('Cerrar lead',host));assert.equal(href().searchParams.get('opp'),null);assert.deepEqual(globals.__pipelineQA.actions,[]);
});
test('monetary visibility null stays hidden, historical attended does not show collection action or money',async()=>{
 const host=await render({summary:{...summary,money:null},cards:[card({stage:'attended',status:'won',paymentTracked:false,apptId:'appointment',apptListAmount:null})]});
 assert.ok(!d.textOf(host).includes('$'));assert.match(d.textOf(host),/Histórica · fuera del seguimiento/);assert.equal(d.findButton('Cobrar:',host),null);
});
test('reminder helper uses the live store, preserves attempts/new writing and is idempotent per appointment',()=>{
 const key=ui.draftKey('test','reminder');ui.updateReplyDraft(key,'Texto que falló');const attempt=ui.beginReply(key);ui.finishReply(key,attempt.id,{kind:'unknown'});ui.updateReplyDraft(key,'Texto nuevo');
 ui.appendReplyDraft(key,'Recordatorio','appointment:1');ui.appendReplyDraft(key,'Recordatorio actualizado','appointment:1');
 assert.equal(ui.readReplyDraft(key).text,'Texto nuevo\n\nRecordatorio');assert.equal(ui.readReplyDraft(key).replies[0].state,'unknown');
 const other=ui.draftKey('other','reminder');assert.equal(ui.readReplyDraft(other).text,'');
 ui.updateReplyDraft(key,'');ui.appendReplyDraft(key,'Recordatorio actualizado','appointment:1');assert.equal(ui.readReplyDraft(key).text,'Recordatorio actualizado');
});
test('next actions: expired, cancelled, confirmed, historical and paid appointments cannot prompt unsafe reminder/collection',()=>{
 const now=new Date('2026-11-17T12:00:00Z');const base=card({stage:'booked',apptId:'appt',apptStatus:'scheduled',apptStartAt:'2026-11-18T15:00:00Z'});
 assert.equal(pipelineNextAction(base,now),'remind');assert.equal(pipelineNextAction({...base,apptStartAt:'2026-11-17T15:00:00Z'},now),'confirm');
 for(const apptStatus of ['confirmed','cancelled','completed'])assert.equal(pipelineNextAction({...base,apptStatus},now),'detail');
 assert.equal(pipelineNextAction({...base,apptStartAt:'2026-11-16T12:00:00Z'},now),'detail');
 assert.equal(pipelineNextAction(card({stage:'attended',apptId:'appt',paymentTracked:false}),now),'detail');
 assert.equal(pipelineNextAction(card({stage:'attended',apptId:'appt',hasPayment:true}),now),'detail');
 assert.equal(pipelineNextAction(card({stage:'attended',apptId:'appt'}),now),'collect');
});

test('changing lost status back to open exits the lost-only view and preserves global scope',async()=>{
 const host=await render({filters:{...props().filters,tab:'lost',status:'lost'}},'period=2026-11&tab=lost&status=lost');
 await d.click(d.getButton('Más filtros de Pipeline',host));
 await d.type(d.getField('Estado del listado',host),'open');
 assert.equal(href().searchParams.get('tab'),'all');assert.equal(href().searchParams.get('status'),'open');assert.equal(href().searchParams.get('period'),'2026-11');
});
test('reference funnel percentage base and Recorrido stay separate from snapshot and list filters',async()=>{
 const fixture=makePipelineReferenceFixture(true),host=await render({...fixture,cards:fixture.cards.slice(0,10)},'period=2026-10');
 assert.match(d.textOf(host.querySelector('.pr-funnel-detail')!),/95 de 321 iniciados \(30 % del total\) y 95 de 123/);
 await d.click(d.getButton('% del paso anterior',host));
 assert.equal(host.querySelectorAll('.pr-funnel-row')[3].getAttribute('aria-label'),'Asistieron: 95 leads, 77 % del paso anterior');
 assert.equal(globals.__pipelineQA.navigation.length,0);
 await d.click(d.getButton('Recorrido',host));assert.equal(host.querySelectorAll('.pr-flow>button').length,5);
 assert.equal(host.querySelectorAll('.pr-snapshot-row').length,5);assert.equal(host.querySelectorAll('.pr-kpi').length,4);
 await d.click(host.querySelectorAll('.pr-snapshot-row')[2]);assert.equal(href().searchParams.get('stage'),'booked');
});
test('reference calculator validates COP and its paid-sale denominator without performing writes',async()=>{
 const fixture=makePipelineReferenceFixture(true),host=await render({...fixture,cards:fixture.cards.slice(0,10)});
 assert.match(d.textOf(host.querySelector('.pr-costs')!),/Por lead que llegó a pago\$30\.000/);
 assert.ok(!d.textOf(host.querySelector('.pr-costs')!).includes('CAC'));
 await d.type(d.getField('Inversión en anuncios en COP',host),'$12.000');assert.match(d.textOf(host.querySelector('.pr-costs')!),/Por lead que llegó a pago\$1\.200/);
 await d.type(d.getField('Inversión en anuncios en COP',host),'12.34');assert.equal(host.querySelector('.pr-costs'),null);assert.match(d.textOf(host.querySelector('[role="alert"]')!),/Usa 12000 o 12\.000/);
 await d.click(d.getButton('Responder: Laura Gómez',host));assert.deepEqual(globals.__pipelineQA.actions,[]);
});
test('empty/loading/error/partial states retain explicit meaning and money-free view exposes no amount input',async()=>{
 for(const state of ['empty','loading','error','partial'] as const){
  const fixture=makePipelineReferenceFixture(false,state),host=await render({...fixture,cards:fixture.cards.slice(0,10)});
  assert.doesNotMatch(d.textOf(host),/\bventas?\b/i);
  assert.ok(!d.textOf(host).includes('$'));assert.equal(host.querySelector('[aria-label="Inversión en anuncios en COP"]'),null);
  if(state==='empty'){assert.match(d.textOf(host),/El cálculo terminó/);assert.equal(host.querySelectorAll('.pr-kpi').length,0);}
  if(state==='loading'){assert.match(d.textOf(host),/Calculando con los datos del periodo/);assert.equal(host.querySelectorAll('.pr-kpi').length,0);}
  if(state==='error'){assert.match(d.textOf(host),/último cálculo guardado/);assert.ok(d.getButton('Reintentar',host));assert.equal(host.querySelectorAll('.pr-kpi').length,4);}
  if(state==='partial'){assert.match(d.textOf(host),/Datos incompletos/);assert.equal(host.querySelectorAll('.pr-kpi').length,4);}
  await d.cleanup();
 }
});
test('Pipeline names its entity leads consistently in the funnel, list, advertising and accessible labels',async()=>{
 const fixture=makePipelineReferenceFixture(true),host=await render({...fixture,cards:fixture.cards.slice(0,10)});
 const labels=()=>Array.from(host.querySelectorAll('[aria-label]')).map(n=>n.getAttribute('aria-label')).join(' ');
 assert.match(d.textOf(host),/Leads iniciados del 1 al 31 oct/);
 assert.match(d.textOf(host),/Cómo avanzaron los 321 leads/);
 assert.match(d.textOf(host),/Un lead cuenta en cada etapa que alcanzó/);
 assert.match(d.textOf(host),/123 leads abiertos o ganados/);
 assert.match(d.textOf(host),/Por lead que llegó a pago/);
 assert.doesNotMatch(d.textOf(host),/\bventas?\b/i);assert.doesNotMatch(labels(),/\bventas?\b/i);
 await d.click(d.getButton('Recorrido',host));assert.match(d.textOf(host),/Recorrido de los 321 leads/);
 await d.click(d.getButton('Más filtros de Pipeline',host));assert.ok(d.getField('Estado del listado',host));
 assert.doesNotMatch(d.textOf(host),/\bventas?\b/i);assert.doesNotMatch(labels(),/\bventas?\b/i);
});
test('failed real calculation keeps all blocks with unavailable values and never claims cached or zero results',async()=>{
 const f=makePipelineReferenceFixture(false),results=unavailablePipelineResults(f.period,false);
 const host=await render({results,cards:[],cohort:{steps:[],size:0,lost:0},summary:{...f.summary,total:0,money:null}});
 assert.match(d.textOf(host),/No pudimos cargar este cálculo/);assert.ok(!d.textOf(host).includes('último cálculo guardado'));
 assert.equal(host.querySelectorAll('.pr-kpi').length,4);assert.equal(host.querySelectorAll('.pr-kpi-value').length,3);
 assert.equal(host.querySelectorAll('.pr-snapshot-row').length,5);assert.ok(d.textOf(host).includes('Qué origen trae leads'));
 assert.ok(!d.textOf(host).includes('0 leads'));assert.ok(!d.textOf(host).includes('$'));assert.equal(host.querySelectorAll('.pr-funnel-bar').length,0);
 assert.ok(d.getButton('Reintentar',host));assert.ok(d.getButton('Reintentar consulta',host));
});
