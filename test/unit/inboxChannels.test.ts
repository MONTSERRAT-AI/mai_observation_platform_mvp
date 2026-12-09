import {strict as assert} from 'node:assert';
import {createHmac} from 'node:crypto';
import {test} from 'node:test';
import {channelSendPolicy} from '../../src/inboxChannels/policy.js';
import {validateOnboardingProgress} from '../../src/inboxChannels/lifecycle.js';
import {channelAvailability,readMetaConfiguration,exchangeMetaCode,verifyMetaPhone,verifyMetaToken,type MetaConfiguration} from '../../src/inboxChannels/meta.js';
import {parseMetaWebhookEvents,verifyMetaWebhookSignature} from '../../src/inboxChannels/webhook.js';
import {AGENCY_PERMISSIONS,BUSINESS_GRANTABLE_KEYS,SYSTEM_ROLE_PERMISSIONS,sanitizeBusinessPermissions,systemRoleEffectivePermissions} from '../../web/lib/permissions/catalog.js';
import type {ConversationChannel} from '../../src/inboxChannels/types.js';

const now=new Date('2020-11-19T15:00:00.000Z');
const channel:ConversationChannel={accountId:'test',kind:'whatsapp',label:'Negocio de prueba',address:'+573005550142',state:'connected',transport:'meta'};
test('WhatsApp text needs a real recent inbound; templates never open the service window',()=>{
  for(const at of [null,'bad','2020-11-18T15:00:00Z','2020-11-19T15:01:00Z'])assert.equal(channelSendPolicy({channel,lastCustomerMessageAt:at,now}).allowed,false);
  assert.equal(channelSendPolicy({channel,lastCustomerMessageAt:'2020-11-18T15:00:01Z',now}).allowed,true);
  assert.equal(channelSendPolicy({channel,messageKind:'template',now}).allowed,true);
  assert.equal(channelSendPolicy({channel,now}).code,'window_closed','sending a template did not mutate/open anything');
  assert.equal(channelSendPolicy({channel:null,now}).allowed,true,'legacy unassociated automation keeps its existing contract');
});
test('disconnected and attention accounts retain read access but cannot send text or templates',()=>{
  for(const state of ['disconnected','attention','configuring','never_connected','verification_pending'] as const){
    for(const messageKind of ['text','template'] as const)assert.equal(channelSendPolicy({channel:{...channel,state},messageKind,now}).code,'channel_unavailable');
  }
  assert.equal(channelSendPolicy({channel:{...channel,kind:'instagram'},now}).allowed,false);
});
test('wizard preserves preparation; browser progress cannot forge verification or skip steps',()=>{
  const initial={step:1 as const,status:'in_progress' as const,situation:null,readinessConfirmed:false};
  assert.equal(validateOnboardingProgress(initial,{step:3,situation:'new_number',readinessConfirmed:true}).ok,false);
  assert.equal(validateOnboardingProgress(initial,{step:2}).ok,false);
  const prepared={...initial,step:2 as const,situation:'business_app' as const};
  assert.equal(validateOnboardingProgress(prepared,{step:3}).ok,false);
  assert.equal(validateOnboardingProgress(prepared,{step:3,readinessConfirmed:true}).ok,true);
  assert.equal(validateOnboardingProgress(prepared,{step:4,readinessConfirmed:true}).ok,false);
  assert.deepEqual(validateOnboardingProgress({...prepared,readinessConfirmed:true},{step:2,situation:'other_platform'}),{ok:true,step:2,situation:'other_platform',readinessConfirmed:false});
});
test('view/reply do not grant account administration; only owner tier and agency manage channels',()=>{
  const key='inbox.channels.manage';
  assert.ok(AGENCY_PERMISSIONS.has(key));
  assert.ok(systemRoleEffectivePermissions('owner',new Set()).has(key));
  assert.ok(!BUSINESS_GRANTABLE_KEYS.includes(key));
  assert.ok(!sanitizeBusinessPermissions(['inbox.view','inbox.reply',key]).has(key));
  for(const role of ['setter','staff'] as const)assert.ok(!systemRoleEffectivePermissions(role,SYSTEM_ROLE_PERMISSIONS[role]).has(key));
});
test('no external config means honest unavailable authorization; IG/Messenger are never simulated',()=>{
  assert.equal(readMetaConfiguration({}),null);
  assert.ok(channelAvailability({}).every(c=>!c.enabled&&c.reason));
  assert.equal(readMetaConfiguration({META_CHANNELS_ENABLED:'true',META_APP_ID:'123'}),null);
});
test('official signature covers raw bytes, not reserialized JSON',()=>{
  const body='{"object": "whatsapp_business_account"}',secret='test-app-secret';
  const sig=`sha256=${createHmac('sha256',secret).update(body).digest('hex')}`;
  assert.ok(verifyMetaWebhookSignature(body,sig,secret));
  assert.ok(!verifyMetaWebhookSignature(JSON.stringify(JSON.parse(body)),sig,secret));
  assert.ok(!verifyMetaWebhookSignature(body,'sha256=bad',secret));
  assert.ok(!verifyMetaWebhookSignature(body,sig,'different'));
});
test('live inbound parsing excludes echoes and history, and rejects malformed senders and future timestamps explicitly',()=>{
  const value={messaging_product:'whatsapp',metadata:{phone_number_id:'123'},messages:[{id:'wamid.test',from:'573005550142',type:'text',text:{body:'Hola'},timestamp:String(now.getTime()/1000)}]};
  const payload=(field:string,v= value)=>({object:'whatsapp_business_account',entry:[{id:'456',changes:[{field,value:v}]}]});
  assert.equal(parseMetaWebhookEvents(payload('messages'),now).length,1);
  for(const field of ['history','smb_message_echoes','smb_app_state_sync'])assert.deepEqual(parseMetaWebhookEvents(payload(field),now),[]);
  // saas-2.5: malformed senders and future timestamps are explicit rejected items (counted by the entry), not silence.
  assert.deepEqual(parseMetaWebhookEvents(payload('messages',{...value,messages:[{...value.messages[0],from:'not a sender'}]}),now),[{phoneNumberId:'123',wabaId:'456',kind:'rejected',item:'message',reason:'no_sender'}]);
  assert.deepEqual(parseMetaWebhookEvents(payload('messages',{...value,messages:[{...value.messages[0],timestamp:String(now.getTime()/1000+120)}]}),now),[{phoneNumberId:'123',wabaId:'456',kind:'rejected',item:'message',reason:'bad_timestamp'}]);
  const status=parseMetaWebhookEvents(payload('messages',{...value,messages:[],statuses:[{id:'wamid.sent',status:'sent',timestamp:String(now.getTime()/1000)}]} as typeof value),now)[0];
  assert.equal(status.kind,'status');
});
const config:MetaConfiguration={appId:'123',appSecret:'fake-secret',configId:'789',graphVersion:'v99.0',webhookVerifyToken:'fake-verify'};
test('official authorization exchanges ephemeral code server-side and verifies account membership',async()=>{
  const requests:{url:string;init:RequestInit|undefined}[]=[];
  const fetcher=(async(url:URL|RequestInfo,init?:RequestInit)=>{
    requests.push({url:String(url),init});
    if(String(url).endsWith('/oauth/access_token'))return Response.json({access_token:'private-test-token'});
    if(String(url).includes('/debug_token'))return Response.json({data:{is_valid:true,app_id:'123',scopes:['whatsapp_business_management','whatsapp_business_messaging']}});
    if(String(url).includes('/456/phone_numbers'))return Response.json({data:[{id:'321'}]});
    return Response.json({id:'321',display_phone_number:'+57 300 555 0142',verified_name:'Prueba',code_verification_status:'VERIFIED',platform_type:'CLOUD_API'});
  }) as typeof fetch;
  const token=await exchangeMetaCode(config,'ephemeral-code',fetcher);
  assert.equal(token,'private-test-token');
  assert.equal(requests[0].init?.method,'POST');
  assert.ok(!requests[0].url.includes('private-test-token'));
  await verifyMetaToken(config,token,fetcher);
  assert.deepEqual(await verifyMetaPhone(config,{token,wabaId:'456',phoneNumberId:'321'},fetcher),{label:'Prueba',address:'+573005550142',registered:true});
  await assert.rejects(verifyMetaPhone(config,{token,wabaId:'456',phoneNumberId:'999'},fetcher),/pertenezca/);
});
