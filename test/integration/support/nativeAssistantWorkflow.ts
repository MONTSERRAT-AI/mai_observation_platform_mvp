import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import {POST as ClaimPOST} from '../../../web/app/api/native-assistant/v1/jobs/[jobId]/claim/route.js';
import {GET as ContextGET} from '../../../web/app/api/native-assistant/v1/jobs/[jobId]/context/route.js';
import {POST as ModelPOST} from '../../../web/app/api/native-assistant/v1/jobs/[jobId]/model-calls/route.js';
import {POST as ToolsPOST} from '../../../web/app/api/native-assistant/v1/jobs/[jobId]/tools/route.js';
import {POST as UsagePOST} from '../../../web/app/api/native-assistant/v1/jobs/[jobId]/usage/route.js';
import {POST as ResultPOST} from '../../../web/app/api/native-assistant/v1/jobs/[jobId]/result/route.js';

type Json=Record<string,any>;
export interface WorkflowTrace {node:string;status?:number}
export interface WorkflowRun {trace:WorkflowTrace[];outputs:Map<string,Json>}

/** A deliberately small LOCAL contract adapter, not an n8n runtime. It executes the exported
 * Code/IF/HTTP expressions and graph verbatim, substitutes only operator configuration and
 * credential lookup, and dispatches MAI calls to real handlers. Every other URL must be the
 * OpenAI mock; no network access is possible. n8n import/version/credentials still need live QA. */
export function startNativeAssistantWorkflow(input:Json,executionId:string,options:{
  provider:(request:Request,callIndex:number)=>Promise<Response>;
  beforeHttp?:(node:string,request:Request)=>Promise<void>;
}):{ack:Promise<Response>;done:Promise<WorkflowRun>}{
  const workflow=JSON.parse(readFileSync(new URL('../../../n8n/native-assistant.workflow.json',import.meta.url),'utf8'));
  const nodes=new Map<string,Json>(workflow.nodes.map((n:Json)=>[n.name,n]));
  let resolveAck!:(r:Response)=>void,rejectAck!:(error:unknown)=>void;
  const ack=new Promise<Response>((resolve,reject)=>{resolveAck=resolve;rejectAck=reject;});
  const done=(async()=>{
    const outputs=new Map<string,Json>(),trace:WorkflowTrace[]=[];
    let current:Json={body:input},name='MAI job webhook',steps=0,providerCalls=0,ackSent=false;
    const sandbox=()=>({Buffer,$json:current,$input:{first:()=>({json:current})},$execution:{id:executionId},$:((other:string)=>({first:()=>{const json=outputs.get(other);assert.ok(json,'referenced n8n node must have run');return {json};}}))});
    function evaluate(value:any):any{return typeof value==='string'&&value.startsWith('={{')&&value.endsWith('}}')?vm.runInNewContext('('+value.slice(3,-2).trim()+')',sandbox(),{timeout:1000}):value;}
    while(name){
      assert.ok(++steps<100,'bounded acyclic workflow');const node=nodes.get(name);assert.ok(node);trace.push({node:name});const p=node.parameters;let branch=0;
      if(node.type==='n8n-nodes-base.webhook'){
        assert.equal(p.authentication,'headerAuth');assert.equal(p.responseMode,'responseNode');assert.equal(node.credentials,undefined,'export never embeds a credential identifier or value');
      }else if(node.type==='n8n-nodes-base.code'){
        const code=p.jsCode.replace("const MAI_ORIGIN='https://configure-mai-origin.invalid'","const MAI_ORIGIN='https://mai.example.test'");
        const result=vm.runInNewContext('(function(){'+code+'\n})()',sandbox(),{timeout:1000});assert.equal(result.length,1);current=result[0].json;
      }else if(node.type==='n8n-nodes-base.if'){
        assert.equal(p.conditions.combinator,'and');branch=p.conditions.conditions.every((c:Json)=>evaluate(c.leftValue)===true)?0:1;
      }else if(node.type==='n8n-nodes-base.respondToWebhook'){
        assert.equal(ackSent,false,'one response per execution');ackSent=true;resolveAck(Response.json(evaluate(p.responseBody),{status:evaluate(p.options.responseCode)}));
      }else if(node.type==='n8n-nodes-base.httpRequest'){
        assert.equal(node.retryOnFail,false);assert.equal(node.onError,'continueRegularOutput');assert.equal(p.options.response.response.fullResponse,true);assert.equal(p.options.response.response.neverError,true);assert.equal(p.options.redirect.redirect.followRedirects,false);
        const url=new URL(evaluate(p.url)),headers=new Headers();
        for(const h of p.headerParameters?.parameters??[])headers.set(h.name,evaluate(h.value));
        for(const q of p.queryParameters?.parameters??[])url.searchParams.set(q.name,evaluate(q.value));
        if(p.authentication==='predefinedCredentialType'){assert.equal(p.nodeCredentialType,'openAiApi');assert.equal(url.href,'https://api.openai.com/v1/chat/completions');headers.set('Authorization','Bearer synthetic-openai-credential-only-in-adapter');}
        const body=p.sendBody?evaluate(p.jsonBody):undefined;if(body!==undefined)headers.set('content-type','application/json');
        const request=new Request(url,{method:p.method,headers,body:body===undefined?undefined:JSON.stringify(body),redirect:'error'});
        await options.beforeHttp?.(name,request.clone());
        let response:Response;
        try{
          if(url.origin==='https://api.openai.com'){providerCalls++;response=await options.provider(request,providerCalls);}
          else{
            assert.equal(url.origin,'https://mai.example.test','business content cannot choose a destination');
            const match=/^\/api\/native-assistant\/v1\/jobs\/([0-9a-f-]{36})\/(claim|context|model-calls|tools|usage|result)$/.exec(url.pathname);assert.ok(match);
            const handler=({'claim':ClaimPOST,'context':ContextGET,'model-calls':ModelPOST,'tools':ToolsPOST,'usage':UsagePOST,'result':ResultPOST})[match[2] as 'claim'];
            response=await handler(request,{params:Promise.resolve({jobId:match[1]})});
          }
          trace.at(-1)!.status=response.status;
          current={statusCode:response.status,headers:Object.fromEntries(response.headers),body:await response.json()};
        }catch(error){
          // A n8n HTTP Request transport error with continueRegularOutput has no provider response.
          // Never place private upstream exception text into model/callback fixtures.
          if(url.origin!=='https://api.openai.com')throw error;current={error:'synthetic_transport_failure'};
        }
      }else throw Error('Unsupported node in local contract adapter: '+node.type);
      outputs.set(name,current);
      const edges=workflow.connections[name]?.main?.[branch]??[];assert.ok(edges.length<=1,'single authorized path');name=edges[0]?.node??'';
    }
    assert.ok(ackSent,'workflow acknowledged only after claim');return {trace,outputs};
  })();
  void done.catch(rejectAck);return {ack,done};
}
