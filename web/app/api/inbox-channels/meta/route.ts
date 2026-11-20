import { readMetaConfiguration } from '@worker/inboxChannels/meta.js';
import { parseMetaWebhookEvents,verifyMetaWebhookSignature } from '@worker/inboxChannels/webhook.js';
import { ingestMetaEvent } from '@worker/inboxChannels/ingress.js';
import { parseMetaCoexistenceEvents } from '@worker/inboxChannels/coexistenceWebhook.js';
import { ingestMetaCoexistenceEvent } from '@worker/inboxChannels/coexistenceIngress.js';

export const runtime='nodejs';
const headers={'Cache-Control':'no-store'};
/** Meta's challenge proves endpoint control; it never authorizes a business/account. */
export async function GET(req:Request){
  const config=readMetaConfiguration();
  if(!config)return new Response('Not configured',{status:503,headers});
  const params=new URL(req.url).searchParams;
  if(params.get('hub.mode')!=='subscribe'||params.get('hub.verify_token')!==config.webhookVerifyToken)return new Response('Forbidden',{status:403,headers});
  const challenge=params.get('hub.challenge');
  return challenge&&/^\d{1,100}$/.test(challenge)?new Response(challenge,{headers}):new Response('Bad challenge',{status:400,headers});
}
export async function POST(req:Request){
  const config=readMetaConfiguration();
  if(!config)return new Response('Not configured',{status:503,headers});
  const max=16*1_048_576; // History chunks can contain thousands of messages; bound before JSON parsing.
  if(Number(req.headers.get('content-length'))>max)return new Response('Too large',{status:413,headers});
  const reader=req.body?.getReader(),chunks:Uint8Array[]=[];let length=0;
  if(reader)for(;;){const part=await reader.read();if(part.done)break;length+=part.value.byteLength;if(length>max){await reader.cancel();return new Response('Too large',{status:413,headers});}chunks.push(part.value);}
  const body=Buffer.concat(chunks,length);
  if(!verifyMetaWebhookSignature(body,req.headers.get('x-hub-signature-256'),config.appSecret))return new Response('Forbidden',{status:403,headers});
  let payload:unknown;
  try{payload=JSON.parse(body.toString('utf8'));}catch{return new Response('Bad JSON',{status:400,headers});}
  try{
    // A lifecycle revocation or cellular human reply blocks automation before live dispatch.
    for(const event of parseMetaCoexistenceEvents(payload))await ingestMetaCoexistenceEvent(event);
    for(const event of parseMetaWebhookEvents(payload))await ingestMetaEvent(event);
    return Response.json({received:true},{headers});
  }catch{
    // A transient failure is retried by Meta; the transaction + event key make that retry safe.
    return new Response('Try again',{status:503,headers});
  }
}
