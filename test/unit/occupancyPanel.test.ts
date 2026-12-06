import {strict as assert} from 'node:assert';
import {after,afterEach,test} from 'node:test';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {createRequire} from 'node:module';
import {build} from 'esbuild';
import {dom} from './support/dom.js';
import {makeOccupancyReferenceFixture} from '../../web/lib/occupancyReference.js';
import {occupancyDayShift} from '../../web/lib/occupancyResults.js';
import type {OccupancyView} from '../../web/lib/occupancyData.js';

const d=await dom();
const temp=await mkdtemp(join(tmpdir(),'occupancy-panel-')),outfile=join(temp,'panel.cjs');
const globals=globalThis as typeof globalThis & {__occupancyPushes:string[];__occupancyRefreshes:number;__occupancyQuery:string};
globals.__occupancyPushes=[];globals.__occupancyRefreshes=0;globals.__occupancyQuery='qaData=fixture';
await build({entryPoints:[resolve('web/components/scheduling/OccupancyPanel.tsx')],outfile,bundle:true,platform:'node',format:'cjs',jsx:'automatic',external:['react','react/*'],loader:{'.css':'empty'},plugins:[{name:'next-navigation-test-boundary',setup(b){
  b.onResolve({filter:/^next\/navigation$/},()=>({path:'routing',namespace:'occupancy-test'}));
  b.onLoad({filter:/.*/,namespace:'occupancy-test'},()=>({contents:`export function usePathname(){return '/clients/test/scheduling/ocupacion';} export function useSearchParams(){return new URLSearchParams(globalThis.__occupancyQuery);} export function useRouter(){return {push(value){globalThis.__occupancyPushes.push(value)},refresh(){globalThis.__occupancyRefreshes++}};}`}));
}}]});
const req=createRequire(new URL('../../web/package.json',import.meta.url));
let source=await readFile(outfile,'utf8');source=source.replace(/require\("(react(?:\/[^" ]+)?)"\)/g,(_,id)=>`require(${JSON.stringify(req.resolve(id))})`);await writeFile(outfile,source);
const {OccupancyPanel}=createRequire(import.meta.url)(outfile);
afterEach(async()=>{await d.cleanup();globals.__occupancyPushes=[];globals.__occupancyRefreshes=0;globals.__occupancyQuery='qaData=fixture';});
after(async()=>{await d.cleanup();await rm(temp,{recursive:true,force:true});});
const fixture=(options:Parameters<typeof makeOccupancyReferenceFixture>[2]={})=>makeOccupancyReferenceFixture('normal',false,options);
const renderView=(view:OccupancyView)=>d.render(d.h(OccupancyPanel,{clientId:'test',view}));
const render=(state:'normal'|'empty'|'partial'|'error'|'loading'='normal',money=false)=>renderView(makeOccupancyReferenceFixture(state,money));
const lastUrl=()=>new URL(globals.__occupancyPushes.at(-1)!,'http://localhost');
/** fase-1 A: the view lives in the shared filter bar's period menu (Año · Mes · Semana · Día). */
const LEVEL_NAME={months:'Año',weeks:'Mes',week:'Semana',day:'Día'} as const;
const periodTrigger=(host:Element)=>host.querySelector<HTMLButtonElement>('[data-results-header] [data-period-trigger]')!;
const pickLevel=async(host:Element,level:keyof typeof LEVEL_NAME)=>{
  await d.click(periodTrigger(host));
  const item=Array.from(document.body.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')).find(b=>d.textOf(b)===LEVEL_NAME[level]);
  assert.ok(item,`the period menu offers ${LEVEL_NAME[level]}`);await d.click(item!);
};
const assertCalendarContext=(host:Element,view:OccupancyView)=>{
  assert.equal(host.querySelector('.occ-breadcrumb,.occ-navigation,[data-occ-level],nav[aria-label="Nivel de ocupación"]'),null,'there is no row of level cards');
  const title=host.querySelector('#occ-chart-title')!,period=periodTrigger(host);
  assert.ok(title);assert.ok(period);assert.ok(d.textOf(period).includes(view.period.from.slice(0,4)));
  assert.ok(d.textOf(host.querySelector('.occ-card-title p')).includes(d.textOf(period)),'the title context matches the period control');
  assert.equal(host.querySelector('.occ-back'),null);assert.equal(d.findButton('Volver a ',host),null);
  assert.equal(host.querySelector('select[aria-label="Vista de ocupación"]'),null,'the view is not a second control');
  assert.ok(period.closest('[data-filter-bar]'),'view and date share the one filter bar in the page header');
  assert.equal(period.getAttribute('aria-label'),`Periodo de ocupación: ${d.textOf(period)}`);
};

test('calendar drill-down navigates months to month weeks to week to day without losing scope',async()=>{
  globals.__occupancyQuery='qaData=fixture&qaMoney=0&site=site-a&staff=a';
  let view=fixture({vista:'meses',anchor:'2020-11-19'}),host=await renderView(view);
  assertCalendarContext(host,view);assert.equal(d.textOf(periodTrigger(host)),'2020');
  assert.equal(host.querySelectorAll('.occ-column').length,12);
  assert.match(d.textOf(host.querySelector('.occ-card-title h2')),/Horario ocupado por mes/);
  await d.click(host.querySelectorAll('.occ-column')[11]);
  let url=lastUrl();assert.equal(url.searchParams.get('vista'),'semanas');assert.equal(url.searchParams.get('d'),'2020-12-01');assert.equal(url.searchParams.get('mes'),'2020-12');
  for(const [key,value] of [['qaData','fixture'],['qaMoney','0'],['site','site-a'],['staff','a']])assert.equal(url.searchParams.get(key),value);
  await d.cleanup();globals.__occupancyQuery=url.search.slice(1);view=fixture({vista:'semanas',anchor:'2020-12-01',month:'2020-12'});host=await renderView(view);
  assertCalendarContext(host,view);assert.equal(d.textOf(periodTrigger(host)),'diciembre de 2020');
  assert.match(d.textOf(host.querySelector('#occ-chart-title')),/Semanas de diciembre de 2020/);
  await d.click(host.querySelectorAll('.occ-column')[0]);url=lastUrl();assert.equal(url.searchParams.get('vista'),'semana');assert.equal(url.searchParams.get('d'),'2020-12-01');assert.equal(url.searchParams.get('mes'),'2020-12');
  await d.cleanup();globals.__occupancyQuery=url.search.slice(1);view=fixture({vista:'semana',anchor:'2020-12-01',month:'2020-12'});host=await renderView(view);
  assertCalendarContext(host,view);assert.match(d.textOf(periodTrigger(host)),/Mar 1 – dom 6 dic 2020/);
  assert.match(d.textOf(host.querySelector('#occ-chart-title')),/Horario ocupado por día/);
  const outside=Array.from(host.querySelectorAll<HTMLButtonElement>('.occ-column')).filter(b=>b.disabled);
  assert.equal(outside.length,1);assert.ok(outside.every(b=>b.getAttribute('aria-label')!.includes('fuera del mes seleccionado')));
  await d.click(host.querySelectorAll('.occ-column')[1]);url=lastUrl();assert.equal(url.searchParams.get('vista'),'dia');assert.equal(url.searchParams.get('d'),'2020-12-01');assert.equal(url.searchParams.get('mes'),'2020-12');
  assert.equal(d.textOf(host).includes('$'),false);
});

test('day view exposes only that date in its map, shows hour minutes, links to Agenda and changes to week',async()=>{
  globals.__occupancyQuery='qaData=fixture&site=s1&staff=a&vista=dia&d=2020-11-18&mes=2020-11';
  const view=fixture({vista:'dia',anchor:'2020-11-18',month:'2020-11',staffId:'a'}),host=await renderView(view);
  assertCalendarContext(host,view);assert.equal(d.textOf(periodTrigger(host)),'Miércoles 18 nov 2020');
  assert.match(d.textOf(host.querySelector('#occ-chart-title')),/Horario ocupado por hora/);
  assert.equal(host.querySelectorAll('.occ-map-grid [role="row"]').length,1);
  assert.equal(host.querySelector('.occ-map-day')!.textContent,'Mié18');
  assert.equal(host.querySelector('[data-day="0"]'),null);
  const hour=host.querySelector<HTMLButtonElement>('.occ-column')!;await d.click(hour);
  assert.match(d.textOf(host.querySelector('.occ-selection')),/Miércoles 18 nov.*con citas de.*de horario/);
  const agenda=host.querySelector<HTMLAnchorElement>('.occ-day-agenda')!;assert.ok(agenda.href.includes('/scheduling/agenda?site=reference-site&date=2020-11-18&view=day&staff=a'));
  await d.click(d.getButton('Tabla',host));assert.equal(host.querySelectorAll('.occ-map-table [role="row"]').length,1);
  assert.match(d.textOf(host.querySelector('.occ-map-table')),/^Miércoles 18 nov/);
  await pickLevel(host,'week');const url=lastUrl();assert.equal(url.searchParams.get('vista'),'semana');assert.equal(url.searchParams.get('mes'),'2020-11');assert.equal(url.searchParams.get('staff'),'a');
});

test('the compact view select changes between all levels while preserving anchor, month context and other filters',async()=>{
  const levels=[['months','meses'],['weeks','semanas'],['week','semana'],['day','dia']] as const;
  for(const [current,vista] of levels){
    for(const [target,targetParam] of levels){
      if(current===target)continue;
      const month=current==='months'?undefined:'2020-11';
      globals.__occupancyQuery='qaData=fixture&qaMoney=0&site=s1&staff=a&g=mes&vista='+vista+'&d=2020-11-18'+(month?'&mes='+month:'');
      const view=fixture({vista,anchor:'2020-11-18',month,staffId:'a'}),host=await renderView(view);assertCalendarContext(host,view);
      await pickLevel(host,target);
      const url=lastUrl();assert.equal(url.searchParams.get('vista'),targetParam);assert.equal(url.searchParams.get('d'),'2020-11-18');assert.equal(url.searchParams.get('g'),null);
      assert.equal(url.searchParams.get('mes'),target==='months'?null:target==='weeks'?'2020-11':month??null);
      for(const [key,value] of [['qaData','fixture'],['qaMoney','0'],['site','s1'],['staff','a']])assert.equal(url.searchParams.get(key),value);
      await d.cleanup();
    }
  }
  const anchor=occupancyDayShift(fixture().today,-1),view=fixture({vista:'semana',anchor});
  globals.__occupancyQuery='qaData=fixture&vista=semana&d='+anchor;
  const host=await renderView(view);await pickLevel(host,'day');
  assert.equal(lastUrl().searchParams.get('d'),anchor,'choosing Día keeps the selected date even when the week includes today');
  await d.cleanup();
  globals.__occupancyQuery='qaData=fixture&vista=semana&d=2020-11-30&mes=2020-10';
  const stale=fixture({vista:'semana',anchor:'2020-11-30',month:'2020-10'}),staleHost=await renderView(stale);
  assert.equal(stale.results?.contextMonth,undefined,'the backend discards a month that does not intersect the requested week');
  assert.equal(stale.period.from,'2020-11-30');assert.equal(stale.period.to,'2020-12-06');assertCalendarContext(staleHost,stale);
  assert.equal(d.textOf(staleHost).includes('octubre de 2020'),false);
  assert.equal(d.textOf(staleHost).includes('Se muestran sólo los días que pertenecen'),false);
  const columns=staleHost.querySelectorAll<HTMLButtonElement>('.occ-column');assert.equal(columns.length,7);assert.ok(Array.from(columns).every(column=>!column.disabled));
  await d.click(columns[6]);assert.equal(lastUrl().searchParams.get('d'),'2020-12-06');assert.equal(lastUrl().searchParams.get('mes'),null,'day columns never revive a discarded month');
  await pickLevel(staleHost,'day');assert.equal(lastUrl().searchParams.get('d'),'2020-11-30');assert.equal(lastUrl().searchParams.get('mes'),null,'the view selector never revives a discarded month');
});

test('period arrows cross month boundaries without dropping site, professional or QA scope; next seven days remain independent',async()=>{
  globals.__occupancyQuery='qaData=fixture&site=s1&staff=a&vista=semana&d=2020-11-30&mes=2020-11';
  const host=await renderView(fixture({vista:'semana',anchor:'2020-11-30',month:'2020-11'}));
  await d.click(d.getButton('Periodo siguiente',host));const url=lastUrl();
  assert.equal(url.searchParams.get('d'),'2020-12-01');assert.equal(url.searchParams.get('mes'),'2020-12');assert.equal(url.searchParams.get('vista'),'semana');assert.equal(url.searchParams.get('staff'),'a');
  assert.match(d.textOf(host.querySelector('.occ-next')),/Del 19 – 25 nov 2026.*independiente del periodo seleccionado/);
  const nextAmount=d.textOf(host.querySelector('.occ-next-amount'));assert.notEqual(nextAmount,'0 min');
  await d.cleanup();globals.__occupancyQuery='qaData=fixture&vista=meses&d=2021-11-30';
  const otherYear=await renderView(fixture({vista:'meses',anchor:'2021-11-30'}));
  assert.equal(d.textOf(otherYear.querySelector('.occ-next-amount')),nextAmount);
});

test('complete multi-hour amount is separate from the explanatory label; staff totals and currency are preserved',async()=>{
  const view=makeOccupancyReferenceFixture('normal',true);
  view.rows[0]={...view.rows[0],availableMin:2700,bookedMin:615,attendedMin:310};
  const host=await renderView(view),row=host.querySelectorAll('.occ-professional-row')[1];
  assert.equal(d.textOf(row.querySelector('.occ-person-free-value')),'34 h 45 min');
  assert.equal(d.textOf(row.querySelector('.occ-person-free-label')),'Horario sin citas');
  assert.match(d.textOf(row.querySelector('.occ-person-ratio small')),/10 h 15 min con citas de 45 h/);
  assert.match(row.getAttribute('aria-label')!,/34 h 45 min de horario sin citas/);
  assert.match(d.textOf(host.querySelector('.occ-hours-explainer')),/suma de los tramos.*no es un hueco continuo/);
  assert.match(d.textOf(host.querySelector('.occ-professional-heading')),/total de la sede suma los horarios/);
  await d.click(row);assert.match(d.textOf(host.querySelector('.occ-professional-detail')),/Horario sin citas34 h 45 min/);assert.ok(d.textOf(host.querySelector('.occ-professional-detail')).includes('Cobrado en servicios por quien cobró'));
});

test('map keyboard focus reveals actual minutes; professional filter preserves URL scope and never widens staff access',async()=>{
  const host=await render();
  for(const heading of ['Horario ocupado por día','Horas con más citas','Por profesional','Próximos 7 días','Cuándo hay citas'])assert.ok(d.textOf(host).includes(heading));
  await d.click(host.querySelector('.occ-professional-row'));assert.ok(host.querySelector('.occ-professional-detail'));assert.equal(d.textOf(host).includes('Cobrado en servicios por quien cobró'),false);assert.equal(d.textOf(host).includes('$'),false);
  const cell=host.querySelector<HTMLButtonElement>('[data-day="0"][data-hour="10"]')!;await d.act(()=>cell.focus());await d.flush();assert.match(d.textOf(host.querySelector('.occ-map-detail')),/0 %/);
  await d.act(()=>cell.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowRight',bubbles:true})));await d.flush();assert.equal(document.activeElement?.getAttribute('data-hour'),'11');assert.match(d.textOf(host.querySelector('.occ-map-detail')),/100 %/);
  await d.click(d.getButton('Martín',host.querySelector('.occ-map-controls')!));assert.equal(lastUrl().searchParams.get('staff'),'a');assert.equal(lastUrl().searchParams.get('qaData'),'fixture');
  await d.click(d.getButton('Tabla',host));assert.equal(host.querySelectorAll('.occ-map-table [role="row"]').length,7);
  await d.cleanup();const own=await renderView(fixture({isStaff:true,staffId:'a',vista:'dia',anchor:'2020-11-18'}));assert.equal(own.querySelector('[aria-label="Profesional del gráfico y mapa"]'),null);assert.equal(d.textOf(own).toLowerCase().includes('toda la sede'),false);assert.match(d.textOf(own),/Tu horario/);
});

test('aggregate maps label a recurring weekday pattern, not a fabricated individual date',async()=>{
  const host=await renderView(fixture({vista:'semanas',anchor:'2020-11-01'}));
  assert.match(d.textOf(host.querySelector('#occ-map-title')),/Patrón por día de la semana/);
  assert.equal(host.querySelector('.occ-map-day')!.textContent,'Lun');
  const cell=host.querySelector<HTMLButtonElement>('[data-day="0"][data-hour="11"]')!;await d.click(cell);
  assert.match(d.textOf(host.querySelector('.occ-map-detail h3')),/^Lunes · 11:00/);
  assert.match(d.textOf(host.querySelector('.occ-map-detail')),/suma de los días iguales del periodo/);
});

test('empty known closure retains navigation and avoids claiming missing configuration; loading and partial remain distinct',async()=>{
  let view=makeOccupancyReferenceFixture('empty',false,{vista:'dia',anchor:'2020-11-22'}),host=await renderView(view);
  assert.match(d.textOf(host.querySelector('.occ-empty')),/No hay horario en este día.*Puede ser un día de cierre/);
  assertCalendarContext(host,view);assert.equal(d.textOf(host).includes('Sin horario cargado'),false);
  await pickLevel(host,'week');assert.equal(lastUrl().searchParams.get('vista'),'semana');
  await d.cleanup();host=await render('loading');assert.ok(host.querySelector('[aria-label="Cargando ocupación"]'));
  await d.cleanup();host=await render('partial');assert.match(d.textOf(host.querySelector('[role="status"]')),/Datos incompletos.*Falta el horario/);
});

test('uncached error shows no fictitious saved timestamp or zero and retry refreshes',async()=>{
  const view=makeOccupancyReferenceFixture('error',false);view.results={...view.results!,isExample:false,calculatedAt:null,calculatedLabel:undefined,missingStaffIds:view.rows.map(r=>r.staffId),nextMissingStaffIds:view.rows.map(r=>r.staffId)};
  const host=await renderView(view);assert.match(d.textOf(host.querySelector('[role="status"]')),/No pudimos cargar este cálculo/);assert.equal(d.textOf(host).includes('último cálculo guardado'),false);assert.equal(d.textOf(host.querySelector('.occ-next-amount')),'Sin dato');assert.equal(d.textOf(host.querySelector('.occ-ring strong')),'—');
  await d.click(d.getButton('Reintentar',host));assert.equal(globals.__occupancyRefreshes,1);
});

test('no site keeps shared state, gated action and title but omits navigation and occupancy controls',async()=>{
  const view=fixture();view.sites=[];view.selectedSiteId=null;view.rows=[];view.siteTotal=null;view.heatmap=null;view.results=undefined;
  let host=await d.render(d.h(OccupancyPanel,{clientId:'test',canSites:false,view}));assert.equal(host.querySelectorAll('h1').length,1);assert.match(d.textOf(host),/Aún no hay sedes.*Pide a quien administra el negocio/);assert.equal(d.findButton('Ir a Sedes',host),null);assert.equal(host.querySelector('button,select,.occ-breadcrumb'),null);
  await d.cleanup();host=await d.render(d.h(OccupancyPanel,{clientId:'test',canSites:true,view}));assert.match(d.getButton('Ir a Sedes',host).getAttribute('href')??'',/^\/clients\/test\/scheduling\/sites/);assert.equal(host.querySelector('button,select,.occ-breadcrumb'),null);
});
