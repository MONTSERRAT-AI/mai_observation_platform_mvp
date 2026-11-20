import {z} from 'zod';
import {authorizeNativeAssistantJob,readNativeAssistantJson} from '@/lib/nativeAssistantApi';
import {acceptNativeAssistantResult} from '@worker/db/repositories/nativeAssistant.js';
import {nativeAssistantIdentitySchema} from '@worker/nativeAssistant/engineContract.js';
import {recordNativeAssistantExecutionUsage} from '@worker/db/repositories/nativeAssistantUsage.js';
export const runtime='nodejs';
const schema=z.object({version:z.literal(1),identity:nativeAssistantIdentitySchema,executionId:z.string().min(1).max(200),
  outcome:z.enum(['reply','handoff','failed']),text:z.string().max(4096).optional(),reason:z.string().max(280).optional()}).strict();
export async function POST(request:Request,{params}:{params:Promise<{jobId:string}>}){
  const auth=await authorizeNativeAssistantJob(request,(await params).jobId,'result');if(!auth.ok)return auth.response;
  let input:unknown;try{input=await readNativeAssistantJson(request);}catch{return Response.json({error:'invalid_body'},{status:400});}
  const parsed=schema.safeParse(input);if(!parsed.success)return Response.json({error:'invalid_result'},{status:400});
  const body=parsed.data;
  for(const key of Object.keys(auth.identity) as (keyof typeof auth.identity)[])if(body.identity[key]!==auth.identity[key])return Response.json({error:'job_not_authorized'},{status:403});
  if(body.executionId!==auth.job.execution_id)return Response.json({error:'job_not_authorized'},{status:403});
  const status=await acceptNativeAssistantResult(auth.identity,body);
  if(status==='refused')return Response.json({error:'result_no_longer_current'},{status:409});
  if(status==='accepted')await recordNativeAssistantExecutionUsage(auth.identity,{executionId:body.executionId,kind:'callback',status:body.outcome==='failed'?'failed':'succeeded'});
  return Response.json({version:1,status},{headers:{'Cache-Control':'no-store'}});
}
