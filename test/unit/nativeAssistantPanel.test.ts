import {strict as assert} from 'node:assert';
import {after,afterEach,test} from 'node:test';
import {mkdtemp,readFile,writeFile,rm} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {createRequire} from 'node:module';
import {build} from 'esbuild';
import {dom} from './support/dom.js';
const d=await dom(),temp=await mkdtemp(join(tmpdir(),'assistant-panel-')),output=join(temp,'ui.cjs'),root=resolve(process.cwd());
await build({stdin:{contents:`export {NativeAssistantAccountPanel} from './web/components/NativeAssistantAccountPanel.tsx'`,resolveDir:root,loader:'tsx'},
  outfile:output,bundle:true,platform:'node',format:'cjs',jsx:'automatic',external:['react','react/jsx-runtime'],tsconfig:resolve(root,'web/tsconfig.json'),
  plugins:[{name:'assistant-actions',setup(b){b.onResolve({filter:/^@\/lib\/nativeAssistantActions$/},args=>({path:args.path,namespace:'assistant-test'}));b.onLoad({filter:/.*/,namespace:'assistant-test'},()=>({loader:'js',contents:`export const loadNativeAssistantAccount=(...args)=>globalThis.__assistantQA.load(...args);export const configureNativeAssistantAction=(...args)=>globalThis.__assistantQA.save(...args);export const recoverNativeAssistantJobAction=(...args)=>globalThis.__assistantQA.recover(...args);` }));}}]});
const web=createRequire(new URL('../../web/package.json',import.meta.url));
await writeFile(output,(await readFile(output,'utf8')).replace(/require\("(react(?:\/[^" ]+)?)"\)/g,(_,id:string)=>`require(${JSON.stringify(web.resolve(id))})`));
const {NativeAssistantAccountPanel}=createRequire(import.meta.url)(output),g=globalThis as any;
const data={ok:true,canManage:true,canApprove:true,installationReady:true,accountConnected:true,
  settings:{enabled:false,pilotApproved:false,label:'Asistente de prueba',allowedRecipients:[],maxDailyJobs:20,maxDailyCalls:40,maxDailyReservedTokens:100000,approvedAt:null},jobs:[]};
function setup(value:unknown=data){const calls:unknown[]=[];g.__assistantQA={load:async()=>value,save:async(...args:unknown[])=>{calls.push(args);return value;}};return calls;}
const mount=async()=>{const host=await d.render(d.h(NativeAssistantAccountPanel,{clientId:'client-test',accountId:'account-test'}));await d.flush();return host;};
afterEach(async()=>{await d.cleanup();delete g.__assistantQA;});after(async()=>{await rm(temp,{recursive:true,force:true});});
test('agency approval requires explicit controlled-recipient acknowledgement and never enables in the approval request',async()=>{
  const calls=setup(),host=await mount();
  const approve=d.getButton('Aprobar piloto con asistente apagado',host);
  assert.equal(approve.disabled,true);assert.equal(d.getButton('Activar piloto',host).disabled,true);
  await d.type(host.querySelector('textarea')!,'+573005550142');
  await d.click(d.getField('Confirmo que esta cuenta piloto',host));
  assert.equal(approve.disabled,false);await d.click(approve);
  assert.equal(calls.length,1);assert.equal((calls[0] as any[])[2].enabled,false);assert.equal((calls[0] as any[])[2].approvePilot,true);
});
test('business approval is read only; an approved pilot may pause and unknown delivery never offers automatic retry',async()=>{
  const calls=setup({...data,canApprove:false,settings:{...data.settings,pilotApproved:true,enabled:true},jobs:[{id:'job-test',state:'send_unknown',attemptNo:1,createdAt:new Date(0).toISOString(),updatedAt:new Date(0).toISOString()}]}),host=await mount();
  assert.equal(host.querySelector('textarea'),null);assert.match(d.textOf(host),/Resultado del envío desconocido/);assert.match(d.textOf(host),/No repitas el envío/);
  assert.equal(d.findButton('Reintentar',host),null);assert.equal(d.findButton('Volver a generar',host),null);await d.click(d.getButton('Pausar asistente',host));
  assert.equal((calls[0] as any[])[2].enabled,false);assert.equal((calls[0] as any[])[2].approvePilot,undefined);
});
test('a recoverable failed generation requires a separate acknowledgement of additional consumption',async()=>{
  setup({...data,settings:{...data.settings,pilotApproved:true,enabled:true},jobs:[{id:'job-test',state:'failed',failureCode:'engine_failed',attemptNo:1,createdAt:new Date(0).toISOString(),updatedAt:new Date(0).toISOString()}]});
  const calls:unknown[]=[];g.__assistantQA.recover=async(...args:unknown[])=>{calls.push(args);return {ok:false,error:'Prueba sin generar consumo real.'};};
  const host=await mount();await d.click(d.getButton('Volver a generar',host));
  assert.match(d.textOf(host),/consumo adicional/);assert.equal(d.getButton('Confirmar nueva generación',host).disabled,true);assert.equal(calls.length,0);
  await d.click(d.getField('Entiendo y autorizo',host));await d.click(d.getButton('Confirmar nueva generación',host));
  assert.equal(calls.length,1);assert.deepEqual((calls[0] as any[])[3],{acknowledgeAdditionalUsage:true});
});
