import {createHmac,timingSafeEqual} from 'node:crypto';
import type {AssistantJobIdentity} from './types.js';
export interface NativeAssistantTokenClaims extends AssistantJobIdentity {aud:'mai-native-assistant-v1';nonce:string;iat:number;exp:number;}
export function issueNativeAssistantToken(identity:AssistantJobIdentity,nonce:string,expiresAt:Date,secret:string,now=Date.now()):string {
  const claims:NativeAssistantTokenClaims={...identity,aud:'mai-native-assistant-v1',nonce,iat:Math.floor(now/1000),exp:Math.floor(expiresAt.getTime()/1000)};
  const body=Buffer.from(JSON.stringify(claims)).toString('base64url');
  return body+'.'+createHmac('sha256',secret).update(body).digest('base64url');
}
export function verifyNativeAssistantToken(token:string,secret:string,options:{now?:number;usageGrace?:boolean}={}):NativeAssistantTokenClaims|null {
  if(secret.length<32||token.length>4000)return null;
  const parts=token.split('.');if(parts.length!==2||!parts.every(p=>/^[A-Za-z0-9_-]+$/.test(p)))return null;
  const expected=createHmac('sha256',secret).update(parts[0]).digest();let actual:Buffer;
  try{actual=Buffer.from(parts[1],'base64url');}catch{return null;}
  if(actual.length!==expected.length||!timingSafeEqual(actual,expected))return null;
  try{
    const c=JSON.parse(Buffer.from(parts[0],'base64url').toString()) as NativeAssistantTokenClaims;
    const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
    if(c.aud!=='mai-native-assistant-v1'||![c.tenantId,c.clientId,c.channelAccountId,c.conversationId,c.inboundMessageId,c.jobId].every(v=>typeof v==='string'&&uuid.test(v))||
      typeof c.nonce!=='string'||c.nonce.length>100||typeof c.assistantVersion!=='string'||c.assistantVersion.length>120||typeof c.engineId!=='string'||c.engineId.length>100||
      !Number.isSafeInteger(c.attempt)||c.attempt<1||c.attempt>3||!Number.isSafeInteger(c.iat)||!Number.isSafeInteger(c.exp))return null;
    const now=Math.floor((options.now??Date.now())/1000),grace=options.usageGrace?86400:0;
    if(c.iat>now+30||c.exp<=c.iat||c.exp-c.iat>1800||c.exp+grace<=now)return null;
    return c;
  }catch{return null;}
}
