import {authorizeNativeAssistantJob} from '@/lib/nativeAssistantApi';
import {reserveNativeAssistantToolCall} from '@worker/db/repositories/nativeAssistant.js';
import {nativeAssistantToolsRequestSchema} from '@worker/nativeAssistant/engineContract.js';
import {runNativeAssistantTool} from '@worker/nativeAssistant/tools.js';
export const runtime='nodejs';
const headers={'Cache-Control':'no-store'};
export async function POST(request:Request,{params}:{params:Promise<{jobId:string}>}){
  const {jobId}=await params;
  const auth=await authorizeNativeAssistantJob(request,jobId,'tools');if(!auth.ok)return auth.response;
  if(Number(request.headers.get('content-length'))>16384)return Response.json({error:'too_large'},{status:413,headers});
  let raw:string;try{raw=await request.text();}catch{return Response.json({error:'invalid_body'},{status:400,headers});}
  if(Buffer.byteLength(raw)>16384)return Response.json({error:'too_large'},{status:413,headers});
  let input:unknown;try{input=JSON.parse(raw);}catch{return Response.json({error:'invalid_body'},{status:400,headers});}
  const body=nativeAssistantToolsRequestSchema.safeParse(input);
  if(!body.success)return Response.json({error:'invalid_tool_call'},{status:400,headers});
  if(body.data.executionId!==auth.job.execution_id)return Response.json({error:'not_found'},{status:404,headers});
  const results=[];
  try{
    for(const call of body.data.calls){
      if(!await reserveNativeAssistantToolCall(auth.identity))return Response.json({error:'tool_limit'},{status:429,headers});
      results.push({toolCallId:call.id,result:await runNativeAssistantTool(auth.identity,call)});
    }
    return Response.json({version:1,results},{headers});
  }catch{return Response.json({error:'tool_unavailable'},{status:503,headers});}
}
