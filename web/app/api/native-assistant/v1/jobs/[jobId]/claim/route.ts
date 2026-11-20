import {z} from 'zod';
import {authorizeNativeAssistantJob,readNativeAssistantJson} from '@/lib/nativeAssistantApi';
import {claimNativeAssistantGeneration} from '@worker/db/repositories/nativeAssistant.js';
export const runtime='nodejs';
const schema=z.object({executionId:z.string().regex(/^[A-Za-z0-9_.:-]{1,200}$/)}).strict();
export async function POST(request:Request,{params}:{params:Promise<{jobId:string}>}){
  const {jobId}=await params;const auth=await authorizeNativeAssistantJob(request,jobId,'claim');if(!auth.ok)return auth.response;
  let input:unknown;try{input=await readNativeAssistantJson(request);}catch{return Response.json({error:'invalid_body'},{status:400});}
  const body=schema.safeParse(input);if(!body.success)return Response.json({error:'invalid_claim'},{status:400});
  const shouldGenerate=await claimNativeAssistantGeneration(auth.identity,body.data.executionId);
  return Response.json({version:1,shouldGenerate},{headers:{'Cache-Control':'no-store'}});
}
