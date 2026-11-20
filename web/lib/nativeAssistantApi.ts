import 'server-only';
import {getNativeAssistantAttempt,getNativeAssistantJob,isNativeAssistantConversationAvailable} from '@worker/db/repositories/nativeAssistant.js';
import {identityForJob,type NativeAssistantJobRow,type NativeAssistantScope} from '@worker/nativeAssistant/types.js';
import {verifyNativeAssistantToken} from '@worker/nativeAssistant/security.js';
import {readNativeAssistantConfiguration} from '@worker/nativeAssistant/config.js';
const headers={'Cache-Control':'no-store'};
/** This is a per-job grant, not the legacy workflow-owner token or a browser session. */
export async function authorizeNativeAssistantJob(request:Request,jobId:string,scope:NativeAssistantScope){
  const deny=(status=403)=>({ok:false as const,response:Response.json({error:'job_not_authorized'},{status,headers})});
  const header=request.headers.get('authorization')??'';
  const token=/^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/.exec(header)?.[1];
  if(!token||!/^[-a-f0-9]{36}$/i.test(jobId))return deny();
  const claims=verifyNativeAssistantToken(token,process.env.NATIVE_ASSISTANT_JOB_SECRET??'',{usageGrace:scope==='usage'});
  if(!claims||claims.jobId!==jobId)return deny();
  const [job,attempt]=await Promise.all([getNativeAssistantJob(jobId),getNativeAssistantAttempt(jobId,claims.attempt)]);
  if(!job||!attempt||attempt.nonce!==claims.nonce||new Date(attempt.expires_at).getTime()/1000<claims.exp)return deny();
  const identity=identityForJob(job,claims.attempt);
  for(const key of Object.keys(identity) as (keyof typeof identity)[])if(identity[key]!==claims[key])return deny();
  if(scope!=='usage'){
    if(!readNativeAssistantConfiguration()||job.attempt_no!==claims.attempt||new Date(job.expires_at).getTime()<=Date.now()||
      !await isNativeAssistantConversationAvailable(job.tenant_id,job.client_id,job.conversation_id))return deny(409);
    if(scope!=='claim'&&['queued','dispatching','dispatch_unknown','cancelled','failed','attention'].includes(job.state))return deny(409);
  }
  // Late usage belongs to the original attempt even if a deliberate recovery created another one.
  const authorizedJob:NativeAssistantJobRow=scope==='usage'?{...job,attempt_no:claims.attempt,execution_id:attempt.execution_id,generation_claimed_at:attempt.generation_claimed_at}:job;
  return {ok:true as const,identity,job:authorizedJob};
}
export async function readNativeAssistantJson(request:Request,maxBytes=16384):Promise<unknown>{
  if(Number(request.headers.get('content-length'))>maxBytes)throw new Error('too_large');
  const body=await request.text();if(Buffer.byteLength(body)>maxBytes)throw new Error('too_large');
  return JSON.parse(body) as unknown;
}
