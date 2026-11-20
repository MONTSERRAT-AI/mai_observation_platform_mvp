import {authorizeNativeAssistantJob} from '@/lib/nativeAssistantApi';
import {readNativeAssistantContext} from '@worker/nativeAssistant/tools.js';
export const runtime='nodejs';
const headers={'Cache-Control':'no-store'};
export async function GET(request:Request,{params}:{params:Promise<{jobId:string}>}){
  const {jobId}=await params;
  const auth=await authorizeNativeAssistantJob(request,jobId,'context');if(!auth.ok)return auth.response;
  const executionId=new URL(request.url).searchParams.get('executionId');
  if(!executionId||executionId!==auth.job.execution_id)return Response.json({error:'not_found'},{status:404,headers});
  try{
    const context=await readNativeAssistantContext(auth.identity,{model:auth.job.model,maxOutputTokens:auth.job.max_output_tokens,maxModelCalls:auth.job.max_model_calls,maxToolCalls:4,maxInputBytes:auth.job.max_input_bytes,maxReplyChars:auth.job.max_reply_chars});
    return context?Response.json(context,{headers}):Response.json({error:'not_found'},{status:404,headers});
  }catch{return Response.json({error:'context_unavailable'},{status:503,headers});}
}
