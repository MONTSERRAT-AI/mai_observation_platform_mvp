import {strict as assert} from 'node:assert';
import {test,after,afterEach} from 'node:test';
import {mkdtemp,readFile,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {createRequire} from 'node:module';
import {build} from 'esbuild';

// Bundle the real server page. Only external boundaries are replaced; its catch/gate/adaptation run.
const dir=await mkdtemp(join(tmpdir(),'montserrat-pipeline-page-')),output=join(dir,'page.cjs');
const stubs:Record<string,string>={
 'next/server':`export const connection=async()=>{};`,
 '@/lib/clientModuleAccess':`export const requireClientModulePage=async()=>{if(globalThis.__pipelinePageTest.denied)throw Error('access denied');return {scope:{tenantId:'tenant'},client:{id:'client'}}};`,
 '@/lib/access':`export const can=(_,permission)=>permission==='analytics.view'?globalThis.__pipelinePageTest.analytics!==false:true;`,
 '@/lib/resultsQa':`export const resultsQaEnabled=()=>false;export const resultsQaCanMoney=v=>v;export const resultsQaState=()=>'normal';`,
 '@/components/results/ResultsFrame':`export const ResultsFrame=({children})=>children;`,
 '@/components/pipeline/PipelineResultsLoading':`export const PipelineResultsLoading=()=>null;`,
 '@/components/pipeline/PipelinePanel':`export const PipelinePanel=()=>null;`,
 '@worker/db/repositories/attribution.js':`export const listCampaignsWithStats=async()=>[];export const listAdsWithStats=async()=>[];`,
 '@worker/db/repositories/pipeline.js':`export const getClientTimezone=async()=>'America/Bogota',getPipelineSettings=async()=>null,getEarliestCohortMonth=async()=>null,getPipelineBoardDetail=async()=>globalThis.__pipelinePageTest.detail??null;
 export const getCohortFunnel=async()=>({cohort:0,reached_qualified:0,reached_qualified_explicit:0,reached_qualified_implicit:0,reached_booked:0,reached_attended:0,reached_paid:0,lost:0,lost_precio:0,lost_horario:0,lost_no_respondio:0,lost_no_asistio:0,lost_otro:0});
 export const readPipelinePage=async(_tenant,_client,_filters,showRevenue)=>{globalThis.__pipelinePageTest.showRevenue=showRevenue;globalThis.__pipelinePageTest.reads++;if(globalThis.__pipelinePageTest.fail)throw Error('read unavailable');return {rows:globalThis.__pipelinePageTest.rows??[],page:1,pageSize:10,total:0,summary:{total:0,open:0,won:0,lost:0,current:{lead:0,qualified:0,booked:0,attended:0,paid:0},tabs:{all:0,reply:0,waiting:0,lost:0},losses:{precio:0,horario:0,no_respondio:0,no_asistio:0,otro:0},money:null}}};`,
};
await build({entryPoints:[resolve('web/app/clients/[clientId]/pipeline/page.tsx')],outfile:output,bundle:true,platform:'node',format:'cjs',jsx:'automatic',tsconfig:resolve('web/tsconfig.json'),external:['react','react/*'],plugins:[{name:'page-boundaries',setup(b){b.onResolve({filter:/.*/},a=>stubs[a.path]?{path:a.path,namespace:'stub'}:undefined);b.onLoad({filter:/.*/,namespace:'stub'},a=>({loader:'tsx',contents:stubs[a.path]}));}}]});
const req=createRequire(new URL('../../web/package.json',import.meta.url));
await writeFile(output,(await readFile(output,'utf8')).replace(/require\("(react(?:\/[^" ]+)?)"\)/g,(_,name)=>`require(${JSON.stringify(req.resolve(name))})`));
const page=createRequire(import.meta.url)(output).default;
const globals=globalThis as any;
afterEach(()=>{delete globals.__pipelinePageTest;});after(async()=>{await rm(dir,{recursive:true,force:true});});
async function calculate(request:any){const outer=await page(request),calculation=outer.props.children.props.children;return calculation.type(calculation.props);}
const request=()=>({params:Promise.resolve({clientId:'client'}),searchParams:Promise.resolve({period:'2026-10',q:'Ana'})});
test('real read exception renders an unavailable calculation, never a cached/zero success; retry can recover',async()=>{
 globals.__pipelinePageTest={fail:true,reads:0};
 const failed=await calculate(request()),props=failed.props;
 assert.equal(props.results.state,'error');assert.equal(props.results.unavailable,true);assert.equal(props.results.calculatedAt,'');assert.equal(props.results.reference,false);
 assert.equal(props.results.advertising,null);assert.equal(props.summary,null);assert.equal(props.cohort,null);assert.equal(props.pagination,null);assert.equal(props.filters.q,'Ana');
 globals.__pipelinePageTest.fail=false;
 const recovered=await calculate(request());assert.equal(recovered.props.results.state,'empty');assert.equal(recovered.props.results.unavailable,undefined);
 assert.equal(globals.__pipelinePageTest.reads,2);
});
test('access denial propagates without being disguised as a loading/data error',async()=>{
 globals.__pipelinePageTest={denied:true,fail:true,reads:0};
 await assert.rejects(()=>page(request()),/access denied/);assert.equal(globals.__pipelinePageTest.reads,0);
});
test('payments.view without analytics.view serializes no list or off-page detail amount',async()=>{
 const raw={id:'sale',contact_id:'contact',conversation_id:null,stage:'paid',status:'won',contact_name:'Ana',origin_kind:null,paid_total:'90000',paid_method:'Efectivo',appt_list_price:'60000',appt_payment_tracked:true};
 globals.__pipelinePageTest={analytics:false,reads:0,rows:[raw],detail:raw};
 const r=await calculate({params:Promise.resolve({clientId:'client'}),searchParams:Promise.resolve({period:'2026-10',opp:'12345678-1234-4234-8234-123456789abc'})});
 assert.equal(globals.__pipelinePageTest.showRevenue,false);
 for(const card of [r.props.cards[0],r.props.initialCard]){assert.equal(card.paidAmount,null);assert.equal(card.apptListAmount,null);assert.equal(card.paidMethod,null);}
 assert.equal(r.props.summary.money,null);assert.equal(r.props.results.canMoney,false);
});
