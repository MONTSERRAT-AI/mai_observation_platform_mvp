import {readFile,writeFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {transform} from 'esbuild';
import vm from 'node:vm';

// The schemas/prompt come from MAI's actual allow-list, rather than a second handwritten contract.
const root=new URL('../',import.meta.url);
const contract=await readFile(new URL('src/nativeAssistant/engineContract.ts',root),'utf8');
const js=(await transform(contract.replace(/^import .*;\n/gm,''),{loader:'ts',format:'cjs',target:'es2022'})).code;
// The zod declarations are irrelevant to exported prompt/tool constants. Supply a chainable schema stub.
const chain=new Proxy(()=>chain,{get:()=>chain,apply:()=>chain});
const sandbox={exports:{},module:{exports:{}},z:chain,isLocalDate:()=>true};sandbox.exports=sandbox.module.exports;
vm.runInNewContext(js,sandbox);
const {NATIVE_ASSISTANT_OPENAI_TOOLS:tools,NATIVE_ASSISTANT_SYSTEM_PROMPT:prompt}=sandbox.module.exports;
const helper=await readFile(new URL('n8n/src/nativeAssistantEngine.js',root),'utf8');
const nodes=[],connections={};
function node(name,type,parameters,extras={}){const h=createHash('sha256').update('mai-native-v1:'+name).digest('hex');const id=`${h.slice(0,8)}-${h.slice(8,12)}-4${h.slice(13,16)}-8${h.slice(17,20)}-${h.slice(20,32)}`;const n={id,name,type:'n8n-nodes-base.'+type,typeVersion:{webhook:2,code:2,httpRequest:4.2,if:2.2,respondToWebhook:1.1,stickyNote:1}[type],position:[nodes.length*220,0],parameters,...extras};nodes.push(n);return name;}
function code(name,source){return node(name,'code',{mode:'runOnceForAllItems',jsCode:helper+'\n'+source});}
function link(from,to,index=0){connections[from]??={main:[]};while(connections[from].main.length<=index)connections[from].main.push([]);connections[from].main[index].push({node:to,type:'main',index:0});}
function branch(name,expr){return node(name,'if',{conditions:{options:{caseSensitive:true,leftValue:'',typeValidation:'strict',version:2},conditions:[{id:name,leftValue:expr,rightValue:true,operator:{type:'boolean',operation:'true',singleValue:true}}],combinator:'and'},options:{}});}
function http(name,suffix,{source,body,method='POST',ai=false}={}){
  return node(name,'httpRequest',{method,url:ai?'https://api.openai.com/v1/chat/completions':`={{ $('${source}').first().json.jobUrl + '${suffix}' }}`,
    ...(ai?{authentication:'predefinedCredentialType',nodeCredentialType:'openAiApi'}:{}),sendHeaders:!ai,...(!ai?{headerParameters:{parameters:[{name:'Authorization',value:`={{ 'Bearer ' + $('${source}').first().json.token }}`}]}}:{}),
    ...(method==='GET'?{sendQuery:true,queryParameters:{parameters:[{name:'executionId',value:`={{ $('${source}').first().json.executionId }}`}]}}:{sendBody:true,specifyBody:'json',jsonBody:body}),
    options:{response:{response:{fullResponse:true,neverError:true,responseFormat:'json'}},timeout:ai?25000:10000,redirect:{redirect:{followRedirects:false}}}},
    {retryOnFail:false,onError:'continueRegularOutput',...(ai?{notes:'Selecciona una credencial OpenAI del proyecto piloto. Sin credenciales no genera. Nunca reintentar este nodo.',notesInFlow:true}:{})});
}
node('MAI job webhook','webhook',{httpMethod:'POST',path:'mai-native-assistant-v1',authentication:'headerAuth',responseMode:'responseNode',options:{}},{webhookId:'mai-native-assistant-v1',notes:'Selecciona Header Auth X-MAI-Engine-Key, con el mismo secreto que NATIVE_ASSISTANT_N8N_AUTH_TOKEN en MAI. No exportar secretos.',notesInFlow:true});
code('Configure and validate',`const MAI_ORIGIN='https://configure-mai-origin.invalid';\nreturn [{json:normalizeDispatch($input.first().json,MAI_ORIGIN,String($execution.id))}];`);
http('Claim once','/claim',{source:'Configure and validate',body:"={{ {executionId: $('Configure and validate').first().json.executionId} }}"});
code('Claim decision',"return [{json:claimDecision($('Configure and validate').first().json,$input.first().json)}];");
branch('New generation?',"={{ $json.claimed }}");
node('Acknowledge accepted','respondToWebhook',{respondWith:'json',responseBody:'={{ {accepted:true} }}',options:{responseCode:202}});
node('Acknowledge duplicate or failure','respondToWebhook',{respondWith:'json',responseBody:'={{ $json.ack }}',options:{responseCode:'={{ $json.ackStatus }}'}});
http('Read scoped context','/context',{source:'Claim decision',method:'GET'});
code('Prepare model 1',`return [{json:prepareFirst($('Claim decision').first().json,$input.first().json,${JSON.stringify(tools)},${JSON.stringify(prompt)})}];`);
branch('Input 1 within limits?',"={{ $json.ready }}");
http('Reserve model 1','/model-calls',{source:'Prepare model 1',body:"={{ {executionId: $('Prepare model 1').first().json.executionId,callIndex:1} }}"});
code('Check reservation 1',"return [{json:afterReservation($('Prepare model 1').first().json,$input.first().json)}];");
branch('Model 1 reserved?',"={{ $json.ready }}");
http('OpenAI model 1','',{ai:true,body:"={{ $('Check reservation 1').first().json.request }}"});
code('Parse model 1 and usage',"return [{json:parseModel($('Check reservation 1').first().json,$input.first().json,new Date().toISOString())}];");
http('Record usage 1','/usage',{source:'Parse model 1 and usage',body:"={{ $('Parse model 1 and usage').first().json.usage }}"});
code('Require usage 1 receipt',"return [{json:afterUsage($('Parse model 1 and usage').first().json,$input.first().json)}];");
branch('Read MAI tools?',"={{ $json.mode === 'tools' }}");
http('MAI authorized tools','/tools',{source:'Require usage 1 receipt',body:"={{ {version:1,executionId: $('Require usage 1 receipt').first().json.executionId,calls:$('Require usage 1 receipt').first().json.calls} }}"});
code('Prepare model 2',`return [{json:prepareSecond($('Require usage 1 receipt').first().json,$input.first().json,${JSON.stringify(prompt)})}];`);
branch('Input 2 within limits?',"={{ $json.ready }}");
http('Reserve model 2','/model-calls',{source:'Prepare model 2',body:"={{ {executionId: $('Prepare model 2').first().json.executionId,callIndex:2} }}"});
code('Check reservation 2',"return [{json:afterReservation($('Prepare model 2').first().json,$input.first().json)}];");
branch('Model 2 reserved?',"={{ $json.ready }}");
http('OpenAI model 2','',{ai:true,body:"={{ $('Check reservation 2').first().json.request }}"});
code('Parse model 2 and usage',"return [{json:parseModel($('Check reservation 2').first().json,$input.first().json,new Date().toISOString())}];");
http('Record usage 2','/usage',{source:'Parse model 2 and usage',body:"={{ $('Parse model 2 and usage').first().json.usage }}"});
code('Require usage 2 receipt',"return [{json:afterUsage($('Parse model 2 and usage').first().json,$input.first().json)}];");
code('Finalize proposal',"const state=$input.first().json; return [{json:{...state,result:resultBody(state)}}];");
http('Submit MAI result','/result',{source:'Finalize proposal',body:"={{ $('Finalize proposal').first().json.result }}"});
node('Operator notes','stickyNote',{content:'## Motor compartido MAI, v1\n1. Configura el origen HTTPS de MAI en Configure and validate.\n2. Asigna Header Auth al webhook y OpenAI a ambos nodos de modelo.\n3. Importado NO significa publicado ni probado con proveedores.\n4. No contiene un envío WhatsApp. MAI valida y envía.\n5. No reintentes nodos IA ni ejecuciones parciales. Claim/reservas impiden regenerar el mismo intento.\n6. Datos de ejecuciones desactivados: no habilitar guardado de tokens/contexto.',height:360,width:440},{position:[0,-440]});
link('MAI job webhook','Configure and validate');link('Configure and validate','Claim once');link('Claim once','Claim decision');link('Claim decision','New generation?');link('New generation?','Acknowledge accepted');link('New generation?','Acknowledge duplicate or failure',1);link('Acknowledge accepted','Read scoped context');link('Read scoped context','Prepare model 1');link('Prepare model 1','Input 1 within limits?');link('Input 1 within limits?','Reserve model 1');link('Input 1 within limits?','Finalize proposal',1);link('Reserve model 1','Check reservation 1');link('Check reservation 1','Model 1 reserved?');link('Model 1 reserved?','OpenAI model 1');link('Model 1 reserved?','Finalize proposal',1);link('OpenAI model 1','Parse model 1 and usage');link('Parse model 1 and usage','Record usage 1');link('Record usage 1','Require usage 1 receipt');link('Require usage 1 receipt','Read MAI tools?');link('Read MAI tools?','MAI authorized tools');link('Read MAI tools?','Finalize proposal',1);link('MAI authorized tools','Prepare model 2');link('Prepare model 2','Input 2 within limits?');link('Input 2 within limits?','Reserve model 2');link('Input 2 within limits?','Finalize proposal',1);link('Reserve model 2','Check reservation 2');link('Check reservation 2','Model 2 reserved?');link('Model 2 reserved?','OpenAI model 2');link('Model 2 reserved?','Finalize proposal',1);link('OpenAI model 2','Parse model 2 and usage');link('Parse model 2 and usage','Record usage 2');link('Record usage 2','Require usage 2 receipt');link('Require usage 2 receipt','Finalize proposal');link('Finalize proposal','Submit MAI result');
const workflow={name:'MAI · Native assistant · reusable v1',active:false,nodes,connections,settings:{executionOrder:'v1',executionTimeout:120,saveDataErrorExecution:'none',saveDataSuccessExecution:'none',saveExecutionProgress:false,saveManualExecutions:false},pinData:{},meta:{templateCredsSetupCompleted:false},tags:[]};
await writeFile(new URL('n8n/native-assistant.workflow.json',root),JSON.stringify(workflow,null,2)+'\n');
console.log('Generated n8n/native-assistant.workflow.json (inactive, no credentials)');
