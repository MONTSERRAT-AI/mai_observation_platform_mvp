import {authorizeNativeAssistantJob} from '@/lib/nativeAssistantApi';
import {nativeAiUsageReportSchema} from '@worker/analytics/nativeAssistantCosts.js';
import {NativeUsageConflict,recordNativeAssistantAiUsage} from '@worker/db/repositories/nativeAssistantUsage.js';
export const runtime='nodejs';
const headers={'Cache-Control':'no-store'};
export async function POST(request:Request,{params}:{params:Promise<{jobId:string}>}){
  const {jobId}=await params;
  const auth=await authorizeNativeAssistantJob(request,jobId,'usage');if(!auth.ok)return auth.response;
  if(Number(request.headers.get('content-length'))>16384)return Response.json({error:'too_large'},{status:413,headers});
  let raw:string;try{raw=await request.text();}catch{return Response.json({error:'invalid_body'},{status:400,headers});}
  if(Buffer.byteLength(raw)>16384)return Response.json({error:'too_large'},{status:413,headers});
  let input:unknown;try{input=JSON.parse(raw);}catch{return Response.json({error:'invalid_body'},{status:400,headers});}
  const body=nativeAiUsageReportSchema.safeParse(input);
  if(!body.success)return Response.json({error:'invalid_usage'},{status:400,headers});
  try{
    const result=await recordNativeAssistantAiUsage(auth.identity,body.data);
    return Response.json({version:1,status:result.kind},{headers});
  }catch(e){return Response.json({error:e instanceof NativeUsageConflict?'usage_conflict':'usage_unavailable'},{status:e instanceof NativeUsageConflict?409:503,headers});}
}
