import { readMetaConfiguration } from '@worker/inboxChannels/meta.js';
import { parseMetaWebhookEvents,verifyMetaWebhookSignature } from '@worker/inboxChannels/webhook.js';
import { ingestMetaEvent } from '@worker/inboxChannels/ingress.js';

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
  if(Number(req.headers.get('content-length'))>1_048_576)return new Response('Too large',{status:413,headers});
  const body=await req.text();
  if(Buffer.byteLength(body)>1_048_576)return new Response('Too large',{status:413,headers});
  if(!verifyMetaWebhookSignature(body,req.headers.get('x-hub-signature-256'),config.appSecret))return new Response('Forbidden',{status:403,headers});
  let payload:unknown;
  try{payload=JSON.parse(body);}catch{return new Response('Bad JSON',{status:400,headers});}
  try{
    for(const event of parseMetaWebhookEvents(payload))await ingestMetaEvent(event);
    return Response.json({received:true},{headers});
  }catch{
    // A transient failure is retried by Meta; the transaction + event key make that retry safe.
    return new Response('Try again',{status:503,headers});
  }
}
