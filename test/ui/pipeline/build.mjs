import {build} from 'esbuild';
import {resolve,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
const root=resolve(dirname(fileURLToPath(import.meta.url)),'../../..');
export async function bundlePipeline(outfile){
 await build({entryPoints:[resolve(root,'test/ui/pipeline/exports.ts')],outfile,bundle:true,platform:'node',format:'cjs',jsx:'automatic',tsconfig:resolve(root,'web/tsconfig.json'),nodePaths:[resolve(root,'web/node_modules')],external:['react','react/*','react-dom/*'],loader:{'.css':'empty'},plugins:[{name:'pipeline-test-boundary',setup(b){
 b.onResolve({filter:/^(next\/navigation|@\/lib\/(pipelineActions|schedulingActions)|\.\/OpportunityDrawer)$/},a=>({path:a.path,namespace:'stub'}));
 b.onLoad({filter:/.*/,namespace:'stub'},a=>({loader:'tsx',contents:a.path==='next/navigation'?`export const usePathname=()=>'/clients/test/pipeline';export const useSearchParams=()=>new URLSearchParams(globalThis.__pipelineQA.query);export const useRouter=()=>({replace:href=>globalThis.__pipelineQA.navigation.push(href),push:href=>globalThis.__pipelineQA.navigation.push(href),refresh(){}});`:a.path==='./OpportunityDrawer'?`import React from 'react';export const OpportunityDrawer=({card,onClose})=><div role="dialog" aria-label={card.name}><button onClick={onClose}>Cerrar venta</button></div>;`:`const action=async(...args)=>{globalThis.__pipelineQA.actions.push(args);return {ok:true}};export const qualifyOpportunityAction=action,markOpportunityLostAction=action,reopenOpportunityAction=action,unqualifyOpportunityAction=action,confirmAppointmentAction=action;export const loadPipelineColumnAction=async(...args)=>{const qa=globalThis.__pipelineQA;(qa.columns??=[]).push(args);return qa.column?qa.column(...args):{ok:true,cards:[],nextCursor:null}};` }));
 }}]});
}
