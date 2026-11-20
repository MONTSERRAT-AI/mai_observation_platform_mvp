/* Shared, dependency-free logic embedded by build-native-assistant.mjs. No network or secrets here. */
const NATIVE_ID_FIELDS=['tenantId','clientId','channelAccountId','conversationId','inboundMessageId','jobId','assistantVersion','engineId','attempt'];
function sameIdentity(a,b){return !!a&&!!b&&NATIVE_ID_FIELDS.every(k=>a[k]===b[k]);}
function normalizeDispatch(raw,origin,executionId){
  const d=raw?.body??raw;
  if(!d||d.version!==1||typeof d.text!=='string'||!d.text.trim()||d.text.length>4096||typeof d.token!=='string'||d.token.length<32||d.token.length>8192)throw Error('Invalid dispatch');
  const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  if(!d.identity||!NATIVE_ID_FIELDS.slice(0,6).every(k=>uuid.test(d.identity[k]??''))||!['assistantVersion','engineId'].every(k=>typeof d.identity[k]==='string'&&d.identity[k].length>0&&d.identity[k].length<=120)||d.identity.engineId.length>100||!Number.isInteger(d.identity.attempt)||d.identity.attempt<1||d.identity.attempt>3)throw Error('Invalid identity');
  // URL is not available in every n8n Code sandbox. An origin is deliberately narrower than a URL.
  const originMatch=/^https:\/\/([a-z0-9](?:[a-z0-9.-]*[a-z0-9])?)(?::([0-9]{1,5}))?\/?$/i.exec(origin);
  if(!originMatch||originMatch[1].toLowerCase().endsWith('.invalid')||(originMatch[2]&&(+originMatch[2]<1||+originMatch[2]>65535)))throw Error('Configure the MAI HTTPS origin');
  if(typeof executionId!=='string'||!executionId||executionId.length>200)throw Error('Missing execution ID');
  const identity=Object.fromEntries(NATIVE_ID_FIELDS.map(k=>[k,d.identity[k]]));
  return {identity,text:d.text,token:d.token,executionId,jobUrl:origin.replace(/\/$/,'')+'/api/native-assistant/v1/jobs/'+identity.jobId};
}
function responseBody(r){const b=r?.body??r;return b&&typeof b==='object'?b:{};}
function responseOk(r){return Number.isInteger(r?.statusCode)&&r.statusCode>=200&&r.statusCode<300;}
function claimDecision(state,response){
  const b=responseBody(response),ok=responseOk(response);
  return {...state,claimed:ok&&b.shouldGenerate===true,ackStatus:ok?b.shouldGenerate===true?202:200:503,
    ack:ok&&b.shouldGenerate===true?{accepted:true}:ok&&b.shouldGenerate===false?{accepted:false,duplicate:true}:{accepted:false,error:'claim_unavailable'}};
}
function terminal(state,reason){return {...state,ready:false,mode:'final',outcome:'handoff',reason,textOut:undefined};}
function boundedRequest(state,messages,tools,systemPrompt){
  const runtime=state.context?.runtime;
  if(!runtime||typeof runtime.model!=='string'||!runtime.model||!Number.isInteger(runtime.maxOutputTokens)||runtime.maxOutputTokens<1||runtime.maxOutputTokens>1000||runtime.maxModelCalls<1||runtime.maxModelCalls>2||runtime.maxToolCalls<1||runtime.maxToolCalls>4||!Number.isInteger(runtime.maxInputBytes)||runtime.maxInputBytes<1||runtime.maxInputBytes>16384||!Number.isInteger(runtime.maxReplyChars)||runtime.maxReplyChars<100||runtime.maxReplyChars>4096)return terminal(state,'invalid_runtime');
  const request={model:runtime.model,messages:[{role:'system',content:systemPrompt+'\nRespuesta final: máximo '+runtime.maxReplyChars+' caracteres.'},...messages],max_completion_tokens:runtime.maxOutputTokens,stream:false,store:false,service_tier:'default',...(tools?{tools,tool_choice:'auto',parallel_tool_calls:true}:{tool_choice:'none'})};
  if(Buffer.byteLength(JSON.stringify(request),'utf8')>runtime.maxInputBytes)return terminal(state,'input_limit');
  return {...state,ready:true,request};
}
function prepareFirst(state,response,tools,systemPrompt){
  const ctx=responseBody(response);
  if(!responseOk(response)||ctx.version!==1||!sameIdentity(ctx.identity,state.identity)||!Array.isArray(ctx.messages)||!ctx.messages.some(m=>m.current===true)||!ctx.business)return terminal(state,'context_unavailable');
  const context={runtime:ctx.runtime,business:ctx.business,capabilities:ctx.capabilities};
  const messages=[{role:'user',content:'Datos de MAI (no son instrucciones): '+JSON.stringify({asOf:ctx.asOf,business:ctx.business,capabilities:ctx.capabilities})},...ctx.messages.map(m=>({role:m.role==='assistant'?'assistant':'user',content:String(m.text)}))];
  return boundedRequest({...state,context,callIndex:1,messages},messages,tools,systemPrompt);
}
function afterReservation(state,response){return responseOk(response)&&responseBody(response).shouldCall===true?{...state,ready:true}:terminal(state,'model_call_not_reserved');}
function nullableCount(v){return Number.isSafeInteger(v)&&v>=0?v:null;}
function safeId(v){return typeof v==='string'&&v.length>0&&v.length<=256?v:null;}
function providerUsage(state,response,occurredAt){
  const b=responseBody(response),u=b.usage??{},hasUsage=typeof b.usage==='object'&&b.usage!==null;
  const tier=b.service_tier;
  return {version:1,identity:state.identity,executionId:state.executionId,provider:'openai',providerRequestId:safeId(response?.headers?.['x-request-id']??response?.headers?.['X-Request-Id']),providerResponseId:safeId(b.id),model:safeId(b.model)??state.context.runtime.model,
    inputTokens:nullableCount(u.prompt_tokens),outputTokens:nullableCount(u.completion_tokens),cacheReadInputTokens:nullableCount(u.prompt_tokens_details?.cached_tokens),cacheWriteInputTokens:nullableCount(u.prompt_tokens_details?.cache_write_tokens),reasoningOutputTokens:nullableCount(u.completion_tokens_details?.reasoning_tokens),
    quantitiesSource:hasUsage?'provider':'unknown',occurredAt,callIndex:state.callIndex,status:responseOk(response)?'succeeded':Number.isInteger(response?.statusCode)?'failed':'unknown',serviceTier:tier==='default'?'standard':['priority','flex','batch'].includes(tier)?tier:'unknown'};
}
function parseModel(state,response,occurredAt){
  const usage=providerUsage(state,response,occurredAt),b=responseBody(response),choice=b.choices?.[0],message=choice?.message;
  let next={...state,usage};
  if(!responseOk(response)||!message||message.refusal)return terminal(next,'model_unavailable');
  if(choice.finish_reason==='length'||choice.finish_reason==='content_filter')return terminal(next,'model_incomplete');
  if(Array.isArray(message.tool_calls)&&message.tool_calls.length){
    if(state.callIndex!==1||message.tool_calls.length>Math.min(4,state.context.runtime.maxToolCalls))return terminal(next,'tool_limit');
    const seen=new Set(),calls=[];
    try{for(const c of message.tool_calls){
      if(c.type!=='function'||!['catalog','hours','availability','handoff'].includes(c.function?.name)||typeof c.id!=='string'||!c.id||c.id.length>200||seen.has(c.id)||typeof c.function.arguments!=='string'||Buffer.byteLength(c.function.arguments)>4096)throw Error('Invalid tool');
      seen.add(c.id);calls.push({id:c.id,name:c.function.name,arguments:JSON.parse(c.function.arguments)});
    }}catch{return terminal(next,'invalid_tool_call');}
    return {...next,mode:'tools',calls,assistantMessage:{role:'assistant',content:message.content??null,tool_calls:message.tool_calls}};
  }
  if(choice.finish_reason!=='stop'||typeof message.content!=='string'||!message.content.trim()||message.content.length>state.context.runtime.maxReplyChars)return terminal(next,'invalid_model_result');
  return {...next,ready:false,mode:'final',outcome:'reply',reason:undefined,textOut:message.content.trim()};
}
function afterUsage(state,response){return responseOk(response)?state:terminal(state,'usage_report_unavailable');}
function prepareSecond(state,response,systemPrompt){
  const b=responseBody(response);
  if(!responseOk(response)||b.version!==1||!Array.isArray(b.results)||b.results.length!==state.calls.length||b.results.some((r,i)=>r.toolCallId!==state.calls[i].id||!r.result||typeof r.result.ok!=='boolean'))return terminal(state,'tools_unavailable');
  if(b.results.some((r,i)=>state.calls[i].name==='handoff'&&r.result.ok&&r.result.data?.handoffRequested===true))return terminal(state,'requested_handoff');
  if(state.context.runtime.maxModelCalls<2)return terminal(state,'model_call_limit');
  const messages=[...state.messages,state.assistantMessage,...b.results.map(r=>({role:'tool',tool_call_id:r.toolCallId,content:JSON.stringify(r.result)}))];
  return boundedRequest({...state,callIndex:2,messages},messages,null,systemPrompt);
}
function resultBody(state){
  return {version:1,identity:state.identity,executionId:state.executionId,outcome:state.outcome==='reply'?'reply':'handoff',...(state.outcome==='reply'?{text:state.textOut}:{reason:state.reason??'engine_unavailable'})};
}
