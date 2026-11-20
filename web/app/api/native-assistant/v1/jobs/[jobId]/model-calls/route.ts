import {z} from 'zod';
import {authorizeNativeAssistantJob,readNativeAssistantJson} from '@/lib/nativeAssistantApi';
import {reserveNativeAssistantModelCall} from '@worker/db/repositories/nativeAssistant.js';
export const runtime='nodejs';
const schema=z.object({executionId:z.string().min(1).max(200),callIndex:z.number().int().min(1).max(2)}).strict();
export async function POST(request:Request,{params}:{params:Promise<{jobId:string}>}){
  const auth=await authorizeNativeAssistantJob(request,(await params).jobId,'model-calls');if(!auth.ok)return auth.response;
  let input:unknown;try{input=await readNativeAssistantJson(request);}catch{return Response.json({error:'invalid_body'},{status:400});}
  const body=schema.safeParse(input);if(!body.success||body.data.executionId!==auth.job.execution_id)return Response.json({error:'invalid_call'},{status:400});
  const shouldCall=await reserveNativeAssistantModelCall(auth.identity,body.data.callIndex,body.data.executionId);
  return Response.json({version:1,shouldCall},{headers:{'Cache-Control':'no-store'}});
}
