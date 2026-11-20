import {strict as assert} from 'node:assert';
import {after,afterEach,test} from 'node:test';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {createRequire} from 'node:module';
import {build} from 'esbuild';
import {dom} from './support/dom.js';
import {makeOccupancyReferenceFixture} from '../../web/lib/occupancyReference.js';

const d=await dom();
const temp=await mkdtemp(join(tmpdir(),'occupancy-panel-'));
const outfile=join(temp,'panel.cjs');
const globals=globalThis as typeof globalThis & {__occupancyPushes:string[];__occupancyRefreshes:number};
globals.__occupancyPushes=[];globals.__occupancyRefreshes=0;
await build({entryPoints:[resolve('web/components/scheduling/OccupancyPanel.tsx')],outfile,bundle:true,platform:'node',format:'cjs',jsx:'automatic',external:['react','react/*'],loader:{'.css':'empty'},plugins:[{name:'next-navigation-test-boundary',setup(b){
  b.onResolve({filter:/^next\/navigation$/},()=>({path:'routing',namespace:'occupancy-test'}));
  b.onLoad({filter:/.*/,namespace:'occupancy-test'},()=>({contents:`export function usePathname(){return '/clients/test/scheduling/ocupacion';} export function useSearchParams(){return new URLSearchParams('qaData=fixture');} export function useRouter(){return {push(value){globalThis.__occupancyPushes.push(value)},refresh(){globalThis.__occupancyRefreshes++}};}`}));
}}]});
const req=createRequire(new URL('../../web/package.json',import.meta.url));
let source=await readFile(outfile,'utf8');
source=source.replace(/require\("(react(?:\/[^" ]+)?)"\)/g,(_,id)=>`require(${JSON.stringify(req.resolve(id))})`);
await writeFile(outfile,source);
const {OccupancyPanel}=createRequire(import.meta.url)(outfile);
afterEach(async()=>{await d.cleanup();globals.__occupancyPushes=[];globals.__occupancyRefreshes=0;});
after(async()=>{await d.cleanup();await rm(temp,{recursive:true,force:true});});
const render=(state:'normal'|'empty'|'partial'|'error'|'loading'='normal',money=false)=>d.render(d.h(OccupancyPanel,{clientId:'test',view:makeOccupancyReferenceFixture(state,money)}));

test('day/history, professional detail and accessible map/table expose actual values without money capability',async()=>{
  const host=await render();
  for(const heading of ['Horario ocupado por día','Horas con más flujo','Por profesional','Próximos 7 días','Cuándo hay citas']) assert.ok(d.textOf(host).includes(heading));
  await d.click(d.getButton('Semanas',host));
  assert.ok(d.textOf(host).includes('Histórico por semana'));
  assert.equal(host.querySelectorAll('.occ-column').length,7);
  await d.click(d.getButton('Sem 26 oct',host));
  assert.match(d.textOf(host.querySelector('.occ-selection')),/35 %/);
  await d.click(host.querySelector('.occ-professional-row'));
  assert.ok(host.querySelector('.occ-professional-detail'));
  assert.equal(d.textOf(host).includes('Servicios cobrados'),false);
  assert.equal(d.textOf(host).includes('$'),false);
  const cell=host.querySelector<HTMLButtonElement>('[data-day="0"][data-hour="10"]')!;
  await d.act(()=>cell.focus());await d.flush();
  assert.match(d.textOf(host.querySelector('.occ-map-detail')),/0 %/);
  await d.act(()=>cell.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowRight',bubbles:true})));await d.flush();
  assert.equal(document.activeElement?.getAttribute('data-hour'),'11');
  assert.match(d.textOf(host.querySelector('.occ-map-detail')),/100 %/);
  await d.click(d.getButton('Tabla',host));
  assert.equal(host.querySelector('[data-occupancy-grid]'),null);
  assert.equal(host.querySelectorAll('.occ-map-table [role="row"]').length,7);
  assert.match(d.textOf(host.querySelector('.occ-map-table')),/11h 100 %/);
});

test('period/map controls preserve the active search scope, and next-seven-day dates do not change with period navigation',async()=>{
  const host=await render('normal',true);
  await d.click(d.getButton('Periodo anterior',host));
  const url=new URL(globals.__occupancyPushes[0],'http://localhost');
  assert.equal(url.searchParams.get('qaData'),'fixture');assert.ok(url.searchParams.has('d'));
  assert.match(d.textOf(host.querySelector('.occ-next')),/Desde hoy, jue 19, hasta el mié 25 nov/);
  await d.click(d.getButton('Martín',host.querySelector('.occ-map-controls')!));
  const staffUrl=new URL(globals.__occupancyPushes[1],'http://localhost');
  assert.equal(staffUrl.searchParams.get('staff'),'a');assert.equal(staffUrl.searchParams.get('qaData'),'fixture');
  await d.click(host.querySelector('.occ-professional-row'));
  assert.match(d.textOf(host.querySelector('.occ-professional-detail')),/\$855\.000/);
  assert.ok(host.querySelector<HTMLAnchorElement>('.occ-next>a')!.href.includes('/scheduling/agenda?'));
});

test('error keeps all available blocks, has a real retry, and empty/loading/partial have distinct messages',async()=>{
  let host=await render('error');
  assert.ok(host.querySelector('.occ-main-chart'));assert.ok(host.querySelector('.occ-map'));
  await d.click(d.getButton('Reintentar',host));assert.equal(globals.__occupancyRefreshes,1);
  await d.cleanup();host=await render('empty');
  assert.ok(d.textOf(host).includes('Sin horario cargado esta semana'));
  assert.equal(host.querySelector('.occ-main-chart'),null);
  await d.cleanup();host=await render('loading');assert.ok(host.querySelector('[aria-label="Cargando ocupación"]'));
  await d.cleanup();host=await render('partial');assert.match(d.textOf(host.querySelector('[role="status"]')),/Datos incompletos.*Falta el horario/);
});

test('uncached read error says the calculation could not load and missing totals/next-seven-day results never display zero',async()=>{
  const view=makeOccupancyReferenceFixture('error',false);
  view.results={...view.results!,isExample:false,calculatedAt:null,calculatedLabel:undefined,missingStaffIds:view.rows.map(r=>r.staffId),nextMissingStaffIds:view.rows.map(r=>r.staffId)};
  const host=await d.render(d.h(OccupancyPanel,{clientId:'test',view}));
  assert.match(d.textOf(host.querySelector('[role="status"]')),/No pudimos cargar este cálculo/);
  assert.equal(d.textOf(host).includes('último cálculo guardado'),false);
  assert.equal(d.textOf(host.querySelector('.occ-next-amount')),'Sin dato');
  assert.equal(d.textOf(host.querySelector('.occ-ring strong')),'—');
  assert.ok([...host.querySelectorAll('.occ-free-row strong')].every(el=>d.textOf(el)==='Sin dato'));
});

test('no site keeps the shared state and title, gates Ir a Sedes and omits every occupancy control',async()=>{
  const view=makeOccupancyReferenceFixture('normal',false);
  view.sites=[];view.selectedSiteId=null;view.rows=[];view.siteTotal=null;view.heatmap=null;view.results=undefined;
  let host=await d.render(d.h(OccupancyPanel,{clientId:'test',canSites:false,view}));
  assert.equal(host.querySelectorAll('h1').length,1);assert.equal(d.textOf(host.querySelector('h1')),'Ocupación');
  assert.match(d.textOf(host),/Aún no hay sedes.*Pide a quien administra el negocio/);
  assert.equal(d.findButton('Ir a Sedes',host),null);
  assert.equal(host.querySelector('button,select,.occ-period,.occ-chart-controls,.occ-map-controls'),null);
  assert.equal(host.querySelectorAll('main').length,1);
  await d.cleanup();
  host=await d.render(d.h(OccupancyPanel,{clientId:'test',canSites:true,view}));
  const sites=d.getButton('Ir a Sedes',host);
  assert.equal(sites.tagName,'A');assert.match(sites.getAttribute('href')??'',/^\/clients\/test\/scheduling\/sites/);
  assert.match(d.textOf(host),/Crea la primera en Sedes/);
  assert.equal(host.querySelector('button,select,.occ-period,.occ-chart-controls,.occ-map-controls'),null);
});
