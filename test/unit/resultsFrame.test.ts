import {strict as assert} from 'node:assert';
import {test,after,afterEach} from 'node:test';
import {mkdtemp,readFile,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {createRequire} from 'node:module';
import {build} from 'esbuild';

const dir=await mkdtemp(join(tmpdir(),'montserrat-results-frame-')),out=join(dir,'frame.cjs');
const stubs:Record<string,string>={
  '@/lib/access':`export const getAccessScope=async()=>{if(globalThis.__resultsFrame.denied)throw Error('access denied');return {tenantId:'tenant'}};export const can=(_,p)=>globalThis.__resultsFrame.permissions.includes(p);`,
  '@worker/db/repositories/clientModules.js':`export const isClientModuleEnabled=async(t,c,key)=>{if(t!=='tenant'||c!=='client')throw Error('scope changed');const value=globalThis.__resultsFrame.modules[key];if(value==='fail')throw Error('lookup unavailable');return value;};`,
  './ResultsMobileNav':`export const ResultsMobileNav=()=>null;`,
};
await build({entryPoints:[resolve('web/components/results/ResultsFrame.tsx')],outfile:out,bundle:true,platform:'node',format:'cjs',jsx:'automatic',tsconfig:resolve('web/tsconfig.json'),external:['react','react/*'],loader:{'.css':'empty'},plugins:[{name:'boundaries',setup(b){b.onResolve({filter:/.*/},a=>stubs[a.path]?{path:a.path,namespace:'stub'}:undefined);b.onLoad({filter:/.*/,namespace:'stub'},a=>({loader:'tsx',contents:stubs[a.path]}));}}]});
const webRequire=createRequire(new URL('../../web/package.json',import.meta.url));
await writeFile(out,(await readFile(out,'utf8')).replace(/require\("(react(?:\/[^" ]+)?)"\)/g,(_,name)=>`require(${JSON.stringify(webRequire.resolve(name))})`));
const {ResultsFrame}=createRequire(import.meta.url)(out);
const globals=globalThis as any;
afterEach(()=>{delete globals.__resultsFrame;});after(()=>rm(dir,{recursive:true,force:true}));
const input={clientId:'client',current:'pipeline',children:'authorized calculation with retry'};
test('failed optional navigation lookup preserves the authorized panel and fails closed for links',async()=>{
  globals.__resultsFrame={permissions:['pipeline.view','agenda.view'],modules:{crm:'fail',scheduling:true}};
  let tree=await ResultsFrame(input);
  assert.deepEqual(tree.props.children[0].props.pages,['occupancy','sales']);
  assert.equal(tree.props.children[1].props.children,input.children);
  globals.__resultsFrame.modules.scheduling='fail';
  tree=await ResultsFrame(input);
  assert.deepEqual(tree.props.children[0].props.pages,[]);
  assert.equal(tree.props.children[1].props.children,input.children);
});
test('navigation requires both enabled modules and permissions; authentication errors propagate',async()=>{
  globals.__resultsFrame={permissions:[],modules:{crm:true,scheduling:true}};
  assert.deepEqual((await ResultsFrame(input)).props.children[0].props.pages,[]);
  globals.__resultsFrame={permissions:['pipeline.view','agenda.view'],modules:{crm:false,scheduling:false}};
  assert.deepEqual((await ResultsFrame(input)).props.children[0].props.pages,[]);
  globals.__resultsFrame.denied=true;
  await assert.rejects(()=>ResultsFrame(input),/access denied/);
});
