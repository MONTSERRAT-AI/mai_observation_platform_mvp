import {strict as assert} from 'node:assert';
import {test,after,afterEach} from 'node:test';
import {mkdtemp,readFile,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createRequire} from 'node:module';
import {dom} from './support/dom.js';
import {bundlePipeline} from '../ui/pipeline/build.mjs';
import {cohortFunnelSteps,pipelineNextAction,type BoardCard} from '../../web/lib/pipelineBoard.js';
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
test('real compact component: complete snapshot independent of loaded rows, all stage names and one surface',async()=>{
 const host=await render();assert.equal(host.querySelectorAll('.pc-sale').length,1);
 assert.match(d.textOf(host),/25 de 100 ventas iniciadas/);assert.match(d.textOf(host),/45 abiertas · 30 ganadas · 25 perdidas/);
 assert.match(d.textOf(host),/Abiertas y ganadas · 75/);assert.match(d.textOf(host),/14 por responder/);
 assert.equal(host.querySelectorAll('.pc-stage').length,5);assert.equal(host.querySelectorAll('.pc-surface').length,1);
 assert.match(d.textOf(host),/21–30 de 75 ventas/);assert.equal(host.querySelector('.pc-board'),null);
 assert.deepEqual(globals.__pipelineQA.actions,[]);
});
test('stage filter preserves global scope and search, resets page; selected chip clears stage only',async()=>{
 const host=await render({},'period=2026-11&origin=organico&q=Mar&page=3');
 await d.click(host.querySelectorAll('.pc-stage')[2]);assert.equal(href().searchParams.get('stage'),'booked');assert.equal(href().searchParams.get('page'),null);assert.equal(href().searchParams.get('q'),'Mar');assert.equal(href().searchParams.get('origin'),'organico');
 assert.match(d.textOf(host),/25 de 100 ventas iniciadas/);
 await d.cleanup();const selected=await render({filters:{...props().filters,stage:'booked'}},'period=2026-11&stage=booked&q=Mar');
 await d.click(selected.querySelector('[aria-label="Quitar Etapa: Reservó"]'));assert.equal(href().searchParams.get('stage'),null);assert.equal(href().searchParams.get('q'),'Mar');
});
test('attention tabs and pagination use URL and retain period/search without stale page',async()=>{
 const host=await render({},'period=2026-11&page=3&stage=lead&q=Mar');
 await d.click(d.getButton('Por responder · 14',host));assert.equal(href().searchParams.get('tab'),'reply');assert.equal(href().searchParams.get('stage'),null);assert.equal(href().searchParams.get('page'),null);assert.equal(href().searchParams.get('q'),'Mar');
 await d.click(d.getButton('Siguiente',host));assert.equal(href().searchParams.get('page'),'4');assert.equal(href().searchParams.get('period'),'2026-11');
});
test('explicit saved board preference survives, list default can be restored',async()=>{
 localStorage.setItem('mai.pipelineView','board');const host=await render();assert.ok(host.querySelector('.pc-board'));
 await d.click(d.getButton('Lista',host));assert.equal(host.querySelector('.pc-board'),null);assert.equal(localStorage.getItem('mai.pipelineView'),'list');
});
test('zero cohort and local search miss have different empty explanations, clearing retains period',async()=>{
 const host=await render({cards:[],filters:{...props().filters,q:'Miguel'},pagination:{page:1,pageSize:10,total:0}},'period=2026-11&q=Miguel');
 assert.match(d.textOf(host),/Sin coincidencias para esta búsqueda/);assert.match(d.textOf(host),/100 ventas en el resumen/);
 await d.click(d.getButton('Ver todas las ventas del periodo',host));assert.equal(href().searchParams.get('period'),'2026-11');assert.equal(href().searchParams.get('q'),null);
 await d.cleanup();const empty=await render({cards:[],summary:{...summary,total:0},cohort:{steps:[],size:0,lost:0},pagination:{page:1,pageSize:10,total:0}});
 assert.match(d.textOf(empty),/No hay ventas iniciadas en este ámbito/);assert.ok(!d.textOf(empty).includes('NaN'));
});
test('authorized off-page card opens detail even with no visible rows; close does not send',async()=>{
 const host=await render({cards:[],initialCard:card({id:'offpage',name:'Fuera de página'})},'period=2026-11&opp=offpage');
 assert.equal(host.querySelector('[role="dialog"]')?.getAttribute('aria-label'),'Fuera de página');await d.click(d.getButton('Cerrar venta',host));assert.equal(href().searchParams.get('opp'),null);assert.deepEqual(globals.__pipelineQA.actions,[]);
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

// RESTORE GUARD (pipeline-restore, 2026-11): the archived redesign removed the attention queues from
// the UI (only reachable by typing ?tab= in the URL), buried Perdidas behind the filters modal and left
// the "Cómo leer estos datos" help without an opener. All four views must stay one click away.
test('restore guard: the four list views are visible tabs that each select their own view',async()=>{
 const host=await render({},'period=2026-11&q=Mar');
 const views:Array<[string,string|null]>=[['Por responder · 14','reply'],['Esperando al cliente · 8','waiting'],['Perdidas · 25','lost'],['Abiertas y ganadas · 75',null]];
 for(const [label,tab] of views){
  await d.click(d.getButton(label,host));
  assert.equal(href().searchParams.get('tab'),tab,`${label} selects its view`);
  assert.equal(href().searchParams.get('period'),'2026-11');assert.equal(href().searchParams.get('q'),'Mar');
 }
});
test('restore guard: the help explaining the numbers has a visible opener',async()=>{
 const host=await render();
 assert.ok(!document.body.textContent?.includes('Cómo leer estos datos'));
 await d.click(d.getButton('Hasta hoy ⓘ',host));
 assert.ok(document.body.textContent?.includes('Cómo leer estos datos'),'the help modal opens');
});
