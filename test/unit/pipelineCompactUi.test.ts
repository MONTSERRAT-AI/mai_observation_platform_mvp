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
const columnTotals={lead:20,qualified:15,booked:19,attended:0,paid:25};
const boardScope={origin:'',campaign:'',ad:'',openedFrom:'2025-11-01T05:00:00.000Z',openedTo:'2025-12-01T05:00:00.000Z',status:'',q:'',stage:'',tab:'all',loss:'',test:false};
const steps=cohortFunnelSteps({cohort:100,reached_qualified:60,reached_qualified_explicit:60,reached_qualified_implicit:0,reached_booked:40,reached_attended:30,reached_paid:25,lost:25,lost_precio:5,lost_horario:0,lost_no_respondio:20,lost_no_asistio:0,lost_otro:0});
function props(patch:any={}){return {clientId:'test',cards:[card()],initialCard:null,summary,boardScope,columnTotals,pagination:{page:3,pageSize:10,total:75},period:{key:'2026-11',controlLabel:'Entraron: Noviembre',label:'Noviembre'},periodMonths:[],cohort:{steps,size:100,lost:25},reopenWindowDays:30,canEdit:true,lostRules:{autoLostAfterHours:72,settingsHref:'/clients/test/campaigns/settings'},campaigns:[],ads:[],filters:{origin:'',campaign:'',ad:'',status:'',q:'',stage:'',tab:'all',loss:''},...patch};}
async function render(patch:any={},query='period=2026-11&page=3'){
 globals.__pipelineQA={query,navigation:[],actions:[]};return d.render(d.h(ui.PipelinePanel,props(patch)));
}
const href=()=>new URL(globals.__pipelineQA.navigation.at(-1),'http://localhost');
test('real compact component: complete snapshot independent of loaded rows, all stage names and one surface',async()=>{
 const host=await render();assert.equal(host.querySelectorAll('.pc-sale').length,1);
 // fase-1 D: the big rate stays; the counts behind it live in its ⓘ.
 assert.match(d.textOf(host.querySelector('.pc-conversion')),/^25%llegaron a pago/);assert.ok(!/de 100 ventas que entraron|abiertas · /.test(d.textOf(host)));
 await d.click(host.querySelector('[data-metric-info="conversion_pago"]'));const info=d.textOf(document.body.querySelector('[data-metric-definition="conversion_pago"]'));
 assert.match(info,/25 de 100 ventas que entraron/);assert.match(info,/45 abiertas · 30 ganadas · 25 perdidas/);assert.match(info,/Hasta hoy/);
 assert.match(d.textOf(host),/Abiertas y ganadas · 75/);assert.match(d.textOf(host),/14 por responder/);
 assert.equal(host.querySelectorAll('.pc-stage').length,5);assert.equal(host.querySelectorAll('.pc-surface').length,1);
 assert.match(d.textOf(host),/21–30 de 75 ventas/);assert.equal(host.querySelector('.pc-board'),null);
 assert.deepEqual(globals.__pipelineQA.actions,[]);
});
test('stage filter preserves global scope and search, resets page; selected chip clears stage only',async()=>{
 const host=await render({},'period=2026-11&origin=organico&q=Mar&page=3');
 await d.click(host.querySelectorAll('.pc-stage')[2]);assert.equal(href().searchParams.get('stage'),'booked');assert.equal(href().searchParams.get('page'),null);assert.equal(href().searchParams.get('q'),'Mar');assert.equal(href().searchParams.get('origin'),'organico');
 assert.match(d.textOf(host.querySelector('.pc-conversion')),/^25%/);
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
 assert.match(d.textOf(empty),/No entraron ventas en este ámbito/);assert.ok(!d.textOf(empty).includes('NaN'));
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
test('restore guard: the help explaining the numbers has a visible opener (fase-1 D: the rate\'s ⓘ)',async()=>{
 const host=await render();
 assert.ok(!document.body.textContent?.includes('Hasta hoy'));
 await d.click(host.querySelector('[data-metric-info="conversion_pago"]'));
 assert.match(document.body.textContent ?? '',/Hasta hoy: cuenta el pago[^]*«Llegaron»: el recorrido acumulado/,'the explanation opens from the rate');
});

// ── pipeline-board-2 §1: every column loads on its own ──────────────────────────────────────────
type ColumnCall=[string,any,string,string|null];
const colCalls=()=>(globals.__pipelineQA.columns??[]) as ColumnCall[];
const column=(host:HTMLElement,label:string)=>Array.from(host.querySelectorAll<HTMLElement>('.pc-column')).find(c=>c.querySelector('h2')?.textContent?.startsWith(label))!;
/** A fake server: `per[stage]` sales, paged 20 at a time by a numeric cursor. With `overlap`, every
 *  later page repeats the previous page's last row (the board must not render it twice). */
function fakeColumns(per:Record<string,number>,overlap=false){
 return (_client:string,_scope:any,stage:string,cursor:string|null)=>{
  const start=cursor?Number(cursor):0,end=Math.min(start+20,per[stage]??0),from=overlap&&start>0?start-1:start;
  return {ok:true,cards:Array.from({length:end-from},(_,i)=>card({id:`${stage}-${from+i}`,name:`${stage} ${from+i}`,stage:stage as BoardCard['stage']})),nextCursor:end<(per[stage]??0)?String(end):null};
 };
}
async function board(column:(...a:ColumnCall)=>unknown,patch:any={}){
 localStorage.setItem('mai.pipelineView','board');
 globals.__pipelineQA={query:'period=2026-11',navigation:[],actions:[],columns:[],column};
 const host=await d.render(d.h(ui.PipelinePanel,props(patch)));await d.flush();return host;
}
const only=(stage:string,n:number)=>({columnTotals:{lead:0,qualified:0,booked:0,attended:0,paid:0,[stage]:n}});
test('board: no global page; each column fetches its own first 20 under the page scope; header = column total',async()=>{
 const host=await board(fakeColumns({lead:20,qualified:15,booked:19,paid:25}));
 // Columns with rows ask for their first page (cursor null) with exactly the page's resolved scope; an empty column asks nothing.
 assert.deepEqual(colCalls().map(c=>c[2]).sort(),['booked','lead','paid','qualified']);
 for(const c of colCalls()){assert.equal(c[0],'test');assert.equal(c[3],null);assert.deepEqual(c[1],boardScope);}
 assert.match(d.textOf(column(host,'Reservó').querySelector('h2')),/19 en el periodo/);
 assert.equal(column(host,'Reservó').querySelectorAll('.pc-sale-card').length,19);
 assert.equal(column(host,'Pagó').querySelectorAll('.pc-sale-card').length,20);
 // Empty text only where the TOTAL is 0; the old page text is gone.
 assert.equal(host.querySelectorAll('.pc-board-empty').length,1);
 assert.match(d.textOf(column(host,'Asistió')),/Sin ventas en esta etapa/);
 assert.ok(!d.textOf(host).includes('Sin ventas en esta página'));
 // The list paginator is only for the list (it stands in for the board below 1000 px).
 assert.ok(host.querySelector('.pc-pagination')?.classList.contains('pc-pagination-list-only'));
 // Fully loaded columns end quietly: no button, no banner.
 assert.equal(d.findButton('Cargar más',column(host,'Reservó')),null);
});
test('board: «Cargar más» appends the next 20 without duplicates; the header never moves; the end is silent',async()=>{
 const host=await board(fakeColumns({paid:45},true),only('paid',45));
 const paid=()=>column(host,'Pagó');
 assert.equal(paid().querySelectorAll('.pc-sale-card').length,20);assert.match(d.textOf(paid().querySelector('h2')),/45 en el periodo/);
 await d.click(d.getButton('Cargar más',paid()));await d.flush();
 assert.equal(colCalls().at(-1)![3],'20');
 assert.equal(paid().querySelectorAll('.pc-sale-card').length,40,'the repeated row is not drawn twice');
 assert.match(d.textOf(paid().querySelector('h2')),/45 en el periodo/);
 await d.click(d.getButton('Cargar más',paid()));await d.flush();
 const names=Array.from(paid().querySelectorAll('.pc-sale-card .pc-name')).map(n=>n.textContent);
 assert.equal(names.length,45);assert.equal(new Set(names).size,45);
 assert.equal(d.findButton('Cargar más',paid()),null);assert.equal(paid().querySelectorAll('.pc-skeleton').length,0);
 assert.match(d.textOf(paid().querySelector('h2')),/45 en el periodo/);
 assert.equal(colCalls().filter(c=>c[2]==='paid').length,3);
});
test('board: a new search (or any scope change) resets every column to its first 20',async()=>{
 localStorage.setItem('mai.pipelineView','board');
 globals.__pipelineQA={query:'period=2026-11',navigation:[],actions:[],columns:[],column:fakeColumns({lead:45})};
 const R=d.React;let setQ:(q:string)=>void=()=>{};
 function Harness(){const [q,set]=R.useState('');setQ=set;return d.h(ui.PipelinePanel,props({...only('lead',45),boardScope:{...boardScope,q}}));}
 const host=await d.render(d.h(Harness));await d.flush();
 await d.click(d.getButton('Cargar más',column(host,'Lead')));await d.flush();
 assert.equal(column(host,'Lead').querySelectorAll('.pc-sale-card').length,40);
 await d.act(async()=>setQ('Mar'));await d.flush();
 const last=colCalls().at(-1)!;assert.equal(last[3],null);assert.equal(last[1].q,'Mar');
 assert.equal(column(host,'Lead').querySelectorAll('.pc-sale-card').length,20);
});
test('board: a failed column load offers a retry instead of claiming the column is empty',async()=>{
 let fail=true;const ok=fakeColumns({lead:3});
 const host=await board((...a)=>fail?{ok:false,error:'x'}:ok(...a),only('lead',3));
 assert.ok(!d.textOf(column(host,'Lead')).includes('Sin ventas en esta etapa'));
 fail=false;await d.click(d.getButton('Reintentar',column(host,'Lead')));await d.flush();
 assert.equal(column(host,'Lead').querySelectorAll('.pc-sale-card').length,3);
});

// ── pipeline-board-2 §4: the lost view by stage ─────────────────────────────────────────────────
const lostFilters={...props().filters,tab:'lost'};
test('lost board: headers are the LOST totals per stage (not the open ones); Pagó only when it has rows',async()=>{
 const lostTotals={lead:30,qualified:5,booked:6,attended:0,paid:0};
 const host=await board(fakeColumns(lostTotals),{filters:lostFilters,columnTotals:lostTotals,boardScope:{...boardScope,tab:'lost'}});
 assert.deepEqual(Array.from(host.querySelectorAll('.pc-column h2')).map(h=>d.textOf(h)),['Lead30 en el periodo','Calificado5 en el periodo','Reservó6 en el periodo','Asistió0 en el periodo']);
 assert.equal(column(host,'Pagó'),undefined,'no paid sale can be lost → no Pagó column');
 assert.equal(column(host,'Reservó').querySelectorAll('.pc-sale-card').length,6);
 for(const c of colCalls())assert.equal(c[1].tab,'lost');
 await d.cleanup();
 const withPaid=await board(fakeColumns({...lostTotals,paid:1}),{filters:lostFilters,columnTotals:{...lostTotals,paid:1},boardScope:{...boardScope,tab:'lost'}});
 assert.ok(column(withPaid,'Pagó'),'a (data-error) lost sale with a payment is not hidden');
 await d.cleanup();
 const open=await board(fakeColumns({}),{columnTotals:{lead:0,qualified:0,booked:0,attended:0,paid:0}});
 assert.ok(column(open,'Pagó'),'the open board keeps its five columns');
});
test('lost board: «¿Cuándo se pierde una venta?» explains the CURRENT settings and where to change them',async()=>{
 const host=await render({filters:lostFilters,lostRules:{autoLostAfterHours:48,settingsHref:'/clients/test/campaigns/settings'},reopenWindowDays:15},'tab=lost');
 assert.ok(d.findButton('¿Cuándo se pierde una venta?',host));
 await d.click(d.getButton('¿Cuándo se pierde una venta?',host));
 const dialog=document.querySelector('[role="dialog"][aria-label="¿Cuándo se pierde una venta?"]')!;
 const text=d.textOf(dialog);
 assert.match(text,/48 horas \(2 días\)/);assert.ok(!text.includes('72'));
 assert.match(text,/15 días/);
 assert.match(text,/inasistencia en la Agenda/);assert.match(text,/Reservó/);
 assert.match(text,/Precio, Horario, No respondió, No asistió, Otro/);
 assert.equal(dialog.querySelector('a')?.getAttribute('href'),'/clients/test/campaigns/settings');
 await d.cleanup();
 const setter=await render({filters:lostFilters,lostRules:{autoLostAfterHours:5,settingsHref:null}},'tab=lost');
 await d.click(d.getButton('¿Cuándo se pierde una venta?',setter));
 const text2=d.textOf(document.querySelector('[role="dialog"]'));
 assert.match(text2,/5 horas/);assert.match(text2,/los cambia la agencia/);assert.equal(document.querySelector('[role="dialog"] a'),null);
 // Only in Perdidas.
 await d.cleanup();assert.equal(d.findButton('¿Cuándo se pierde una venta?',await render()),null);
});

// ── pipeline-board-2 §3: compact cards ─────────────────────────────────────────────────────────
const one=(c:BoardCard)=>()=>({ok:true,cards:[c],nextCursor:null});
test('compact card: three lines — name + origin chip, one-line context, status + action; full text on hover',async()=>{
 const c=card({id:'c1',name:'María Fernanda Castañeda',lastMessageText:'Hola, ¿cuánto cuesta un tatuaje pequeño en el antebrazo?',originChip:{label:'Anuncio',tone:'bg-origin-ad-bg text-origin-ad-fg'},adName:'Factos Fede',originDetail:'Factos Fede · Noviembre',lastMessageAt:new Date(Date.now()-4*3600_000).toISOString()});
 const host=await board(one(c),only('lead',1));
 const el=host.querySelector<HTMLElement>('.pc-card')!;
 assert.equal(el.querySelectorAll(':scope>div').length,3,'three rows');
 const chip=el.querySelector('.pc-origin')!;
 assert.equal(d.textOf(chip),'Anuncio · Factos Fede');assert.equal(chip.getAttribute('title'),'Anuncio · Factos Fede · Noviembre');
 assert.ok(chip.className.includes('bg-origin-ad-bg'),'the origin palette is kept');
 assert.equal(el.querySelector('.pc-name')?.getAttribute('title'),'María Fernanda Castañeda');
 assert.equal(el.querySelector('.pc-card-context p')?.getAttribute('title'),'“Hola, ¿cuánto cuesta un tatuaje pequeño en el antebrazo?”');
 const foot=el.querySelector('.pc-card-foot>span')!;
 assert.match(d.textOf(foot),/^Espera tu respuesta · 4 h$/);assert.ok(foot.classList.contains('pc-attention'),'warn only for the urgent case');
 assert.ok(d.findButton('Responder: María Fernanda Castañeda',el));
});
test('compact card: no amount → no amount and no «—» line; paid amount is the only success colour',async()=>{
 const lead=await board(one(card({id:'l'})),only('lead',1));
 const el=lead.querySelector('.pc-card')!;
 assert.equal(el.querySelector('.pc-card-context strong'),null);assert.ok(!d.textOf(el).includes('—'));
 await d.cleanup();
 const paid=await board(one(card({id:'p',stage:'paid',status:'won',paidAmount:90000 as never,paidMethod:'Nequi',spokeLast:null})),only('paid',1));
 const amount=paid.querySelector('.pc-card .pc-card-context strong')!;
 assert.match(d.textOf(amount),/90\.000/);assert.ok(amount.classList.contains('pc-collected'));
 assert.equal(amount.getAttribute('title'),'Cobrado registrado');
 await d.cleanup();
 // A viewer without payments.view gets cards with null amounts → nothing to show (the gate stays server-side).
 const hidden=await board(one(card({id:'h',stage:'paid',status:'won',paidAmount:null,spokeLast:null})),only('paid',1));
 assert.equal(hidden.querySelector('.pc-card .pc-card-context strong'),null);assert.ok(!d.textOf(hidden.querySelector('.pc-card')).includes('$'));
 await d.cleanup();
 // A lost sale whose customer spoke last is not "urgent": no warn colour.
 const lost=await board(one(card({id:'x',status:'lost',lostReason:'no_respondio'})),{...only('lead',1),filters:lostFilters});
 assert.ok(!lost.querySelector('.pc-card-foot>span')!.classList.contains('pc-attention'));
 assert.match(d.textOf(lost.querySelector('.pc-card-foot')),/Perdida · No respondió/);
});
test('compact card: the whole card opens the drawer; the action button keeps its own action',async()=>{
 const host=await board(one(card({id:'c2',name:'Lucía'})),only('lead',1));
 await d.click(host.querySelector('.pc-card-context p'));
 assert.equal(document.querySelector('[role="dialog"]')?.getAttribute('aria-label'),'Lucía','clicking the card body opens the sale');
 await d.click(d.getButton('Cerrar venta'));assert.equal(document.querySelector('[role="dialog"]'),null);
 await d.click(d.getButton('Responder: Lucía',host));
 assert.equal(document.querySelector('[role="dialog"]'),null,'the button does not open the drawer');
 assert.equal(href().pathname,'/clients/test/inbox');assert.equal(href().searchParams.get('c'),'conversation');
});
test('list rows below 1000 px: no «—» line when there is no amount (class hook), the desktop Importe column keeps it',async()=>{
 const host=await render({cards:[card({id:'n'}),card({id:'b',stage:'booked',apptListAmount:60000 as never,apptStartAt:new Date(Date.now()+86400_000).toISOString()})]});
 const rows=host.querySelectorAll('.pc-list .pc-sale');
 assert.ok(rows[0].classList.contains('pc-no-amount'));assert.ok(!rows[1].classList.contains('pc-no-amount'));
});

test('ux-3 C: without pipeline.edit a lead card never offers «Calificar» — it opens the sale instead', async () => {
  const lead = card({ spokeLast: 'business' });
  const host = await render({ cards: [lead], canEdit: false });
  assert.equal(d.findButton('Calificar', host), null, 'no «Calificar» on the card');
  await d.click(d.getButton('Ver venta', host));
  assert.equal(document.querySelector('[role="dialog"]')?.getAttribute('aria-label'), 'María', 'the sale opens, no qualify modal');
  await d.cleanup();
  const editable = await render({ cards: [lead], canEdit: true });
  assert.ok(d.findButton('Calificar', editable), 'with pipeline.edit the card qualifies');
});

// ── fase-1 D: the summary is numbers; the Reservó cards carry one tag ──────────────────────────
test('summary: only Cobrado under Pagó, no list-price lines, no caption; «N sin cerrar» chip with the amount in its ⓘ',async()=>{
 const host=await render({summary:{...summary,unclosedBooked:19,money:{...summary.money,unclosed:1545000}},cohort:{steps,size:100,lost:25,compare:{label:'Oct 2025',size:80,paid:16}},period:{...props().period,kind:'month',inProgress:false,compare:{label:'Oct 2025',fromDay:'2025-10-01'},window:{fromDay:'2025-11-01'}}});
 const text=d.textOf(host);
 for(const gone of ['Valor reservado','Asistieron sin cobro','precio de lista','Barras:','aparte','Hasta hoy ⓘ']) assert.ok(!text.includes(gone),gone);
 assert.equal(host.querySelectorAll('.pc-stage-money').length,1,'only Pagó keeps its money');
 assert.match(d.textOf(host.querySelector('.pc-stage-money')),/1\.500\.000/);
 const chip=host.querySelector('[data-unclosed-booked]')!;
 assert.equal(d.textOf(chip.querySelector('[data-sale-tag="warn"]')),'19 sin cerrar');
 assert.equal(chip.closest('button'),null,'never inside the step button');
 await d.click(chip.querySelector('[data-metric-info="ventas_cita_sin_cerrar"]'));
 assert.match(d.textOf(document.body.querySelector('[data-metric-definition="ventas_cita_sin_cerrar"]')),/1\.545\.000/);
 // 25 % vs 20 %: in points, the previous period in the title.
 const cmp=host.querySelector('.pc-conversion [data-compare]')!;
 assert.ok(cmp,'the comparison stays beside the rate');
 assert.match(cmp.getAttribute('title')!,/^Oct 2025: 16 de 80 · 20 %$/);
});
test('Reservó cards: amber «Sin cerrar», neutral «Próxima · …»; Perdidas: red «No asistió»',async()=>{
 const past=new Date(Date.now()-3*3600_000).toISOString(),ahead=new Date(Date.now()+30*86400_000).toISOString();
 const host=await render({cards:[
  card({id:'u',name:'Ana',stage:'booked',apptStartAt:past,apptTz:'America/Bogota',apptUnclosed:true,apptService:'Corte'}),
  card({id:'n',name:'Bea',stage:'booked',apptStartAt:ahead,apptTz:'America/Bogota',apptStatus:'confirmed',apptService:'Corte'}),
  card({id:'l',name:'Cris',stage:'booked',status:'lost',lostReason:'no_asistio'}),
  card({id:'p',name:'Dani',stage:'booked',status:'lost',lostReason:'precio'}),
 ]});
 const tagOf=(name:string)=>{const row=Array.from(host.querySelectorAll('.pc-sale')).find(r=>d.textOf(r).includes(name))!;const t=row.querySelector('[data-sale-tag]');return t?[t.getAttribute('data-sale-tag'),d.textOf(t)]:null;};
 assert.deepEqual(tagOf('Ana'),['warn','Sin cerrar']);
 const [tone,text]=tagOf('Bea')!;assert.equal(tone,'neutral');assert.match(text!,/^Próxima · (?:dom|lun|mar|mié|jue|vie|sáb) \d{1,2} [a-z]{3}, \d{1,2}:\d{2} [ap]\. m\.$/);
 assert.match(d.textOf(Array.from(host.querySelectorAll('.pc-sale')).find(r=>d.textOf(r).includes('Bea'))!.querySelector('.pc-context p')),/^Corte · Confirmada$/,'the day lives in the tag, not twice');
 assert.deepEqual(tagOf('Cris'),['danger','No asistió']);
 assert.equal(tagOf('Dani'),null,'other losses keep their plain line');
});
