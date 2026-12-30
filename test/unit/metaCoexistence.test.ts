import {strict as assert} from 'node:assert';
import {test} from 'node:test';
import {embeddedSignupExtras,parseEmbeddedSignupAssets} from '../../src/inboxChannels/signup.js';
import {coexistenceFieldsMissing,COEXISTENCE_APP_FIELDS} from '../../src/inboxChannels/coexistence.js';
import {parseMetaCoexistenceEvents} from '../../src/inboxChannels/coexistenceWebhook.js';
import {verifyMetaPhone,verifyMetaToken,type MetaConfiguration} from '../../src/inboxChannels/meta.js';
import {parseMetaWebhookEvents} from '../../src/inboxChannels/webhook.js';
import {takeCoexistenceBatch} from '../../src/inboxChannels/coexistenceBatch.js';
const config:MetaConfiguration={appId:'123',appSecret:'test-secret',configId:'789',graphVersion:'v99.0',webhookVerifyToken:'test-only'};
const now=new Date('2020-11-19T15:00:00Z');
test('supported official signup versions explicitly enable coexistence; v5 session assets stay unambiguous',()=>{
  assert.equal(embeddedSignupExtras('v4',true).featureType,'whatsapp_business_app_onboarding');
  assert.equal(embeddedSignupExtras('v4',true).version,'v4');
  assert.deepEqual(embeddedSignupExtras('v5',true),{version:'v5'});
  assert.ok(embeddedSignupExtras('v5',false).features);
  const payload={type:'WA_EMBEDDED_SIGNUP',event:'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING',data:{phone_number_id:'321',messaging_account_ids:['456'],is_on_biz_app:true}};
  assert.deepEqual(parseEmbeddedSignupAssets(payload),{wabaId:'456',phoneNumberId:'321',businessApp:true});
  assert.equal(parseEmbeddedSignupAssets({...payload,data:{...payload.data,messaging_account_ids:['456','999']}}),null);
  assert.equal(parseEmbeddedSignupAssets({...payload,event:'CANCEL'}),null);
  assert.equal(parseEmbeddedSignupAssets({...payload,type:'UNTRUSTED'}),null);
});
// saas-ES PR 3a: the app's general callback URL is NEVER a requirement (it is Gallery's n8n and is
// never changed); only the three fields matter, and the account override takes the events to MAI.
test('coexistence readiness reads only the three app fields, never the callback URL',()=>{
  const subscription={object:'whatsapp_business_account',active:true,callback_url:'https://n8n.example.test/webhook',fields:['messages',...COEXISTENCE_APP_FIELDS].map(name=>({name}))};
  assert.deepEqual(coexistenceFieldsMissing({data:[subscription]}),[]);
  assert.deepEqual(coexistenceFieldsMissing({data:[{...subscription,fields:['messages','history','smb_message_echoes','smb_app_state_sync']}]}),[],'plain strings too');
  assert.deepEqual(coexistenceFieldsMissing({data:[{...subscription,fields:[{name:'messages'}]}]}),[...COEXISTENCE_APP_FIELDS],'n8n rewrote them to messages only');
  assert.deepEqual(coexistenceFieldsMissing({data:[{...subscription,active:false}]}),[...COEXISTENCE_APP_FIELDS]);
  assert.deepEqual(coexistenceFieldsMissing({data:[]}),[...COEXISTENCE_APP_FIELDS]);
  assert.ok(!(COEXISTENCE_APP_FIELDS as readonly string[]).includes('account_update'),'account_update is never required (it ignores overrides and would land in n8n)');
});
test('signup token must grant the selected asset, not only global scopes or a readable number',async()=>{
  const data={is_valid:true,app_id:'123',scopes:['whatsapp_business_management','whatsapp_business_messaging'],granular_scopes:[
    {scope:'whatsapp_business_management',target_ids:['456']},{scope:'whatsapp_business_messaging',target_ids:['456']} ]};
  const fetcher=(async()=>Response.json({data})) as typeof fetch;
  await verifyMetaToken(config,'test-token',fetcher,'456');
  await assert.rejects(verifyMetaToken(config,'test-token',fetcher,'999'),/no incluye/);
  await assert.rejects(verifyMetaToken(config,'test-token',(async()=>Response.json({data:{...data,granular_scopes:[]}})) as typeof fetch,'456'),/no incluye/);
  await assert.rejects(verifyMetaToken(config,'test-token',(async()=>Response.json({data:{...data,data_access_expires_at:1}})) as typeof fetch,'456'),/vigentes/);
  const managementOnly=(async()=>Response.json({data:{...data,scopes:['whatsapp_business_management'],granular_scopes:[data.granular_scopes[0]]}})) as typeof fetch;
  await assert.rejects(verifyMetaToken(config,'test-token',managementOnly,'456'),/vigentes/);
  assert.deepEqual(await verifyMetaToken(config,'test-token',managementOnly,'456',true),{canReadCatalog:true,canSendMessages:false});
});
test('a business-app number must explicitly be on the app and Cloud API; it is never registered by verification',async()=>{
  let isOnApp=false;const paths:string[]=[];
  const fetcher=(async(url:URL|RequestInfo)=>{const path=new URL(String(url)).pathname;paths.push(path);
    return Response.json(path.endsWith('/phone_numbers')?{data:[{id:'321'}]}:{id:'321',display_phone_number:'+57 300 555 0142',code_verification_status:'VERIFIED',platform_type:'CLOUD_API',is_on_biz_app:isOnApp});}) as typeof fetch;
  await assert.rejects(verifyMetaPhone(config,{token:'test',wabaId:'456',phoneNumberId:'321',businessApp:true},fetcher),/coexistencia/);
  isOnApp=true;assert.equal((await verifyMetaPhone(config,{token:'test',wabaId:'456',phoneNumberId:'321',businessApp:true},fetcher)).registered,true);
  assert.ok(paths.every(p=>!p.endsWith('/register')));
});
test('history, contacts and app echoes cannot be mistaken for live customer events; removal uses waba_info',()=>{
  const entry=(field:string,value:unknown)=>({object:'whatsapp_business_account',entry:[{id:'456',changes:[{field,value}]}]});
  for(const field of ['history','smb_app_state_sync','smb_message_echoes']){
    const message={id:'fake',from:'573005550142',to:'573005550143',type:'text',text:{body:'Imported'},timestamp:String(now.getTime()/1000)};
    const payload=entry(field,{messaging_product:'whatsapp',metadata:{phone_number_id:'321'},messages:[message],message_echoes:[message]});
    assert.deepEqual(parseMetaWebhookEvents(payload,now),[]);
    const events=parseMetaCoexistenceEvents(payload,now);
    assert.equal(events.length,1);assert.equal(events[0].phoneNumberId,'321');
    assert.equal(events[0].key,parseMetaCoexistenceEvents(payload,now)[0].key,'replay is stable');
  }
  const removal=entry('account_update',{event:'PARTNER_REMOVED',waba_info:{waba_id:'999'}});
  assert.equal(parseMetaCoexistenceEvents(removal,now)[0].wabaId,'999');
});
// saas-2.5: edits, deletions and no-phone (BSUID) senders are parsed by the single entry; the
// coexistence parser no longer queues any live `messages` item for manual review.
test('edits, revokes and no-phone identities belong to the single entry, not the coexistence contract',()=>{
  const bsuid='CO.ENT.11815799212886844830';
  for(const message of [
    {id:'edit-event',from:'573005550142',type:'edit',edit:{original_message_id:'original',message:{type:'text',text:{body:'Correction'}}}},
    {id:'revoke-event',from:'573005550142',type:'revoke',revoke:{original_message_id:'original'}},
    {id:'bsuid-event',from_user_id:bsuid,type:'text',text:{body:'Private'}}]){
    const payload={object:'whatsapp_business_account',entry:[{id:'456',changes:[{field:'messages',value:{messaging_product:'whatsapp',metadata:{phone_number_id:'321'},messages:[{...message,timestamp:String(now.getTime()/1000)}]}}]}]};
    assert.deepEqual(parseMetaCoexistenceEvents(payload,now),[]);
    const [event]=parseMetaWebhookEvents(payload,now);
    if(message.type==='text'){
      assert.equal(event.kind,'message');
      if(event.kind==='message')assert.deepEqual(event.sender.identities,[{kind:'external',value:bsuid,label:'whatsapp_bsuid'}]);
    }else{
      assert.equal(event.kind,'update');
      if(event.kind==='update'){assert.equal(event.action,message.type);assert.equal(event.originalMessageId,'original');assert.equal(event.text,message.type==='edit'?'Correction':null);}
    }
  }
});
test('pricing is provider evidence only; unknown categories and recipient market do not become invented charges',()=>{
  const payload=(pricing:unknown)=>({object:'whatsapp_business_account',entry:[{id:'456',changes:[{field:'messages',value:{messaging_product:'whatsapp',metadata:{phone_number_id:'321'},statuses:[{id:'test',status:'delivered',timestamp:String(now.getTime()/1000),pricing}]}}]}]});
  const known=parseMetaWebhookEvents(payload({category:'utility',billable:true,pricing_model:'PMP'}),now)[0];
  assert.equal(known.kind,'status');if(known.kind==='status')assert.deepEqual(known.pricing,{category:'utility',billable:true,pricingModel:'PMP',recipientMarket:null});
  const unknown=parseMetaWebhookEvents(payload({category:'unknown-category',billable:'yes'}),now)[0];
  if(unknown.kind==='status'){assert.equal(unknown.pricing!.category,null);assert.equal(unknown.pricing!.billable,null);}
});
test('contact and history checkpoints cap each transaction at 100 items and retain unprocessed content',()=>{
  const contacts=Array.from({length:101},(_,i)=>({type:'contact',contact:{phone_number:String(573005550000+i)}}));
  const a=takeCoexistenceBatch('smb_app_state_sync',{state_sync:contacts});
  assert.equal(a.count,100);assert.equal((a.batch.state_sync as unknown[]).length,100);assert.equal((a.remaining!.state_sync as unknown[]).length,1);
  const messages=Array.from({length:101},(_,i)=>({id:`message-${i}`,type:'text',text:{body:String(i)}}));
  const b=takeCoexistenceBatch('history',{history:[{metadata:{phase:2,chunk_order:1,progress:100},threads:[{id:'573005550142',messages}]}]});
  assert.equal(b.count,100);assert.equal(((b.batch.history as any[])[0].threads[0].messages as unknown[]).length,100);
  assert.equal((b.batch.history as any[])[0].metadata.progress,0);assert.equal((b.remaining!.history as any[])[0].metadata.progress,100);
  const c=takeCoexistenceBatch('history',b.remaining!);assert.equal(c.count,1);assert.equal(c.remaining,null);
});
