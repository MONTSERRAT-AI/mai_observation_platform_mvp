import {strict as assert} from 'node:assert';
import {randomUUID} from 'node:crypto';
import {after,test} from 'node:test';
import {query} from '../../src/db/client.js';
import {encrypt,decrypt} from '../../src/crypto.js';
import {setClientModuleEnabled} from '../../src/db/repositories/clientModules.js';
import {getChannelAccount,listChannelAccounts} from '../../src/db/repositories/inboxChannels.js';
import {getChannelCredentials,getChannelCatalogCredentials} from '../../src/inboxChannels/credentials.js';
import {parseMetaCoexistenceEvents} from '../../src/inboxChannels/coexistenceWebhook.js';
import {ingestMetaCoexistenceEvent,processPendingCoexistenceEvents} from '../../src/inboxChannels/coexistenceIngress.js';
import {requestCoexistenceSync} from '../../src/inboxChannels/coexistence.js';
import {ingestMetaPayload} from '../../src/inboxChannels/ingress.js';
import {seedScenario,cleanupTenant,closeDb} from './fixtures.js';
const tenants:string[]=[];
after(async()=>{for(const t of tenants)await cleanupTenant(t);await closeDb();});
const officialId=()=>BigInt(`0x${randomUUID().replaceAll('-','').slice(0,15)}`).toString();
async function setup(){
  const s=await seedScenario();tenants.push(s.tenantId);
  await setClientModuleEnabled({tenantId:s.tenantId,clientId:s.clientId,moduleKey:'inbox',enabled:true});
  const phone=officialId(),waba=officialId();
  const a=(await query<{id:string}>(`INSERT INTO inbox_channel_accounts(tenant_id,client_id,kind,label,address,state,external_account_id,waba_id,
    access_token_encrypted,last_verified_at,catalog_authorized_at) VALUES($1,$2,'whatsapp','Coexistencia de prueba','+573005550100','verification_pending',$3,$4,$5,now()-interval '1 minute',now()) RETURNING id`,
    [s.tenantId,s.clientId,phone,waba,encrypt('test-only-token')])).rows[0];
  await query(`INSERT INTO inbox_channel_coexistence(account_id,tenant_id,client_id) VALUES($1,$2,$3)`,[a.id,s.tenantId,s.clientId]);
  return {...s,accountId:a.id,phone,waba};
}
function event(s:Awaited<ReturnType<typeof setup>>,field:string,value:Record<string,unknown>){
  const payload={object:'whatsapp_business_account',entry:[{id:s.waba,time:Math.floor(Date.now()/1000),changes:[{field,value:{messaging_product:'whatsapp',metadata:{phone_number_id:s.phone},...value}}]}]};
  return parseMetaCoexistenceEvents(payload)[0];
}
const sender='573005550142';
test('durable history imports deduplicate concurrent delivery and isolate accounts without opening the reply window',async()=>{
  const a=await setup(),b=await setup(),id=`wamid.${randomUUID()}`,at=String(Math.floor(Date.now()/1000)-3600);
  const value={history:[{metadata:{phase:2,chunk_order:1,progress:100},threads:[{id:sender,messages:[{id,from:sender,type:'text',text:{body:'Historia privada de prueba'},timestamp:at}]}]}]};
  const ea=event(a,'history',value),eb=event(b,'history',value);
  assert.deepEqual((await Promise.all([ingestMetaCoexistenceEvent(ea),ingestMetaCoexistenceEvent(ea)])).sort(),['duplicate','processed']);
  await ingestMetaCoexistenceEvent(eb);
  const encrypted=(await query<{payload_encrypted:string}>(`SELECT payload_encrypted FROM inbox_channel_sync_events WHERE account_id=$1`,[a.accountId])).rows[0].payload_encrypted;
  assert.ok(encrypted&&!encrypted.includes('Historia privada'));
  await processPendingCoexistenceEvents(100);
  const rows=(await query(`SELECT c.id,c.tenant_id,c.last_user_message_at,c.mode,m.text,m.metadata FROM conversations c JOIN handoff_messages m ON m.conversation_id=c.id
    WHERE c.tenant_id=ANY($1::uuid[]) AND m.external_message_id=$2`,[[a.tenantId,b.tenantId],id])).rows;
  assert.equal(rows.length,2);assert.notEqual(rows[0].id,rows[1].id);
  for(const row of rows){assert.equal(row.last_user_message_at,null);assert.equal(row.mode,'pending');assert.equal(row.metadata.source,'history');}
  assert.equal((await getChannelAccount(a.tenantId,a.clientId,a.accountId))!.state,'verification_pending');
  assert.equal((await listChannelAccounts(a.tenantId,a.clientId))[0].coexistence!.historyState,'complete');
  assert.deepEqual(await listChannelAccounts(a.tenantId,b.clientId),[]);
  await ingestMetaCoexistenceEvent(event(a,'history',{history:[{errors:[{code:2593109}]}]}));await processPendingCoexistenceEvents(100);
  assert.equal((await listChannelAccounts(a.tenantId,a.clientId))[0].coexistence!.historyState,'not_authorized');
});
test('app echo takes human control before async import; replay cannot take control again and BSUID stays opaque',async()=>{
  const s=await setup(),address='CO.ENT.11815799212886844830',id=`wamid.${randomUUID()}`;
  const echo=event(s,'smb_message_echoes',{message_echoes:[{id,to_user_id:address,from:'573005550100',type:'text',text:{body:'Respuesta desde el celular'},timestamp:String(Math.floor(Date.now()/1000))}]});
  assert.equal(await ingestMetaCoexistenceEvent(echo),'processed');
  const c=(await query(`SELECT * FROM conversations WHERE tenant_id=$1 AND n8n_workflow_id=$2`,[s.tenantId,`inbox-channel:${s.accountId}`])).rows[0];
  assert.equal(c.mode,'human');assert.equal(c.last_user_message_at,null);assert.equal(c.conversation_ref,address);
  // saas-2.2: the coexistence ingress stamps the owner columns at creation.
  assert.equal(c.client_id,s.clientId);assert.equal(c.channel_account_id,s.accountId);assert.equal(c.site_id,null);
  await processPendingCoexistenceEvents(100);
  const messages=(await query(`SELECT * FROM handoff_messages WHERE conversation_id=$1`,[c.id])).rows;
  assert.equal(messages.length,1);assert.equal(messages[0].sender,'human_agent');assert.equal(messages[0].metadata.source,'app_echo');
  const phone=(await query(`SELECT phone_e164 FROM contacts WHERE id=$1`,[c.contact_id])).rows[0].phone_e164;
  assert.equal(phone,null,'opaque BSUID must not become an invented phone');
  await query(`UPDATE conversations SET mode='bot' WHERE id=$1`,[c.id]);
  assert.equal(await ingestMetaCoexistenceEvent({...echo,value:{...echo.value,contacts:[{profile:{name:'Updated'}}]}}),'duplicate');
  assert.equal((await query(`SELECT mode FROM conversations WHERE id=$1`,[c.id])).rows[0].mode,'bot');
});
test('contacts accept ordered add/remove without erasing contact history; denied consent and unsupported chunks are explicit',async()=>{
  const s=await setup(),timestamp=String(Math.floor(Date.now()/1000));
  const contact={phone_number:sender,full_name:'Contacto importado de prueba'};
  await ingestMetaCoexistenceEvent(event(s,'smb_app_state_sync',{state_sync:[{type:'contact',action:'add',contact,metadata:{timestamp}}]}));await processPendingCoexistenceEvents(100);
  await ingestMetaCoexistenceEvent(event(s,'smb_app_state_sync',{state_sync:[{type:'contact',action:'remove',contact,metadata:{timestamp:String(Number(timestamp)+1)}}]}));await processPendingCoexistenceEvents(100);
  assert.equal((await query(`SELECT active FROM inbox_channel_app_contacts WHERE account_id=$1`,[s.accountId])).rows[0].active,false);
  assert.equal(Number((await query(`SELECT count(*) FROM contacts WHERE tenant_id=$1 AND client_id=$2 AND name=$3`,[s.tenantId,s.clientId,contact.full_name])).rows[0].count),1);
  await ingestMetaCoexistenceEvent(event(s,'history',{history:[{threads:[{context:{user_id:'unsupported@@'},messages:[{id:'unsupported'}]}]}]}));await processPendingCoexistenceEvents(100);
  assert.match((await listChannelAccounts(s.tenantId,s.clientId))[0].coexistence!.issue!,/identidades/);
});
test('sync requests are one-shot under concurrency and unknown acceptance never triggers another provider call',async()=>{
  const s=await setup(),paths:string[]=[];
  const config={appId:'123',appSecret:'test-only',configId:'789',graphVersion:'v99.0',webhookVerifyToken:'test-only'};
  const input={tenantId:s.tenantId,clientId:s.clientId,accountId:s.accountId,phoneNumberId:s.phone,token:'test-only',config};
  const fetcher=(async(_url:URL|RequestInfo,init?:RequestInit)=>{paths.push(JSON.parse(String(init?.body)).sync_type);return Response.json({request_id:`request-${paths.length}`});}) as typeof fetch;
  await Promise.all([requestCoexistenceSync(input,fetcher),requestCoexistenceSync(input,fetcher)]);
  assert.equal(paths.filter(p=>p==='smb_app_state_sync').length,1);assert.equal(paths.filter(p=>p==='history').length,1);
  const unknown=await setup();let calls=0;
  const timeout=(async()=>{calls++;throw new Error('simulated lost acceptance');}) as typeof fetch;
  const other={...input,tenantId:unknown.tenantId,clientId:unknown.clientId,accountId:unknown.accountId,phoneNumberId:unknown.phone};
  await requestCoexistenceSync(other,timeout);await requestCoexistenceSync(other,timeout);
  assert.equal(calls,1);
  assert.equal((await listChannelAccounts(unknown.tenantId,unknown.clientId))[0].coexistence!.contactsState,'unknown');
  await query(`UPDATE inbox_channel_coexistence SET contacts_state='requesting',updated_at=now()-interval '3 minutes' WHERE account_id=$1`,[unknown.accountId]);
  await processPendingCoexistenceEvents(0);
  assert.equal((await listChannelAccounts(unknown.tenantId,unknown.clientId))[0].coexistence!.contactsState,'unknown','restart reconciles a stale request without calling Meta again');
  assert.equal(calls,1);
});
test('catalog authorization is independent of live reception; revocation immediately stops sending and catalog reads',async()=>{
  const s=await setup();
  Object.assign(process.env,{META_CHANNELS_ENABLED:'true',META_APP_ID:'123',META_APP_SECRET:'test-only',META_SIGNUP_CONFIG_ID:'789',META_GRAPH_VERSION:'v99.0',META_WEBHOOK_VERIFY_TOKEN:'test-only',BETTER_AUTH_URL:'https://mai.example.test'});
  assert.ok(await getChannelCatalogCredentials(s.tenantId,s.clientId,s.accountId));
  assert.equal(await getChannelCredentials(s.tenantId,s.clientId,s.accountId),null);
  assert.equal(await getChannelCatalogCredentials(s.tenantId,s.otherClientId,s.accountId),null);
  // PARTNER_REMOVED is addressed to the partner; the revoked WABA is exclusively waba_info.
  const removal=parseMetaCoexistenceEvents({object:'whatsapp_business_account',entry:[{id:'111',time:Math.floor(Date.now()/1000),changes:[{field:'account_update',value:{event:'PARTNER_REMOVED',waba_info:{waba_id:s.waba}}}]}]})[0];
  await ingestMetaCoexistenceEvent(removal);
  assert.equal((await getChannelAccount(s.tenantId,s.clientId,s.accountId))!.state,'disconnected');
  assert.equal(await getChannelCatalogCredentials(s.tenantId,s.clientId,s.accountId),null);
  assert.equal((await getChannelAccount(s.tenantId,s.clientId,s.accountId))!.access_token_encrypted,null);
});
// saas-2.5: live `messages` never go through the coexistence queue any more. Edits, deletions and
// no-phone (BSUID) senders are registered by the single entry: an edit/deletion is recorded on the
// original (its text is kept), and a BSUID sender gets its own thread like any other customer.
test('edit/revoke and no-phone live text go to the single entry, not the manual coexistence queue',async()=>{
  const s=await setup(),original=`wamid.${randomUUID()}`,timestamp=String(Math.floor(Date.now()/1000));
  const value=(body:Record<string,unknown>,contacts:unknown[]=[{wa_id:sender,profile:{name:'Prueba'}}])=>({messaging_product:'whatsapp',metadata:{phone_number_id:s.phone},contacts,messages:[{timestamp,...body}]});
  const payload=(v:Record<string,unknown>)=>({object:'whatsapp_business_account',entry:[{id:s.waba,time:Math.floor(Date.now()/1000),changes:[{field:'messages',value:v}]}]});
  const edit=payload(value({id:`edit.${randomUUID()}`,from:sender,type:'edit',edit:{original_message_id:original,message:{type:'text',text:{body:'Texto corregido de prueba'}}}}));
  assert.deepEqual(parseMetaCoexistenceEvents(edit),[],'the coexistence parser no longer queues live messages');
  assert.equal((await ingestMetaPayload(payload(value({id:original,from:sender,type:'text',text:{body:'Texto original de prueba'}})))).retry,false);
  assert.equal((await ingestMetaPayload(edit)).retry,false);
  assert.equal((await ingestMetaPayload(payload(value({id:`revoke.${randomUUID()}`,from:sender,type:'revoke',revoke:{original_message_id:original}})))).retry,false);
  const row=(await query(`SELECT text,content_type,metadata FROM handoff_messages WHERE tenant_id=$1 AND external_message_id=$2`,[s.tenantId,original])).rows[0];
  assert.equal(row.text,'Texto original de prueba','the original text is kept');
  assert.equal(row.metadata.whatsapp_update.edits.length,1);
  assert.equal(row.metadata.whatsapp_update.edits[0].text,'Texto corregido de prueba');
  assert.ok(row.metadata.whatsapp_update.revoked_at);
  const bsuid='CO.ENT.11815799212886844830';
  await ingestMetaPayload(payload(value({id:`bsuid.${randomUUID()}`,from_user_id:bsuid,type:'text',text:{body:'Mensaje sin teléfono'}},[{user_id:bsuid,profile:{name:'Prueba'}}])));
  const conversations=(await query(`SELECT conversation_ref,last_user_message_at FROM conversations WHERE tenant_id=$1 AND n8n_workflow_id=$2`,[s.tenantId,`inbox-channel:${s.accountId}`])).rows;
  assert.equal(conversations.length,2);assert.ok(conversations.some(c=>c.conversation_ref===bsuid));
  for(const c of conversations)assert.ok(c.last_user_message_at,'live messages open the reply window');
  assert.equal(Number((await query(`SELECT count(*) FROM inbox_channel_sync_events WHERE account_id=$1`,[s.accountId])).rows[0].count),0);
});
test('large history commits 100-message checkpoints and safely resumes an expired lease after restart',async()=>{
  const s=await setup(),messages=Array.from({length:101},(_,i)=>({id:`wamid.batch.${randomUUID()}`,from:sender,type:'text',text:{body:`Historia ${i}`},timestamp:String(Math.floor(Date.now()/1000)-3600)}));
  const e=event(s,'history',{history:[{metadata:{phase:2,chunk_order:1,progress:100},threads:[{id:sender,messages}]}]});
  await ingestMetaCoexistenceEvent(e);assert.equal(await processPendingCoexistenceEvents(1),1);
  const checkpoint=(await query(`SELECT * FROM inbox_channel_sync_events WHERE account_id=$1`,[s.accountId])).rows[0];
  assert.equal(checkpoint.state,'pending');assert.equal(JSON.parse(decrypt(checkpoint.payload_encrypted)).processed,100);
  assert.equal(Number((await query(`SELECT count(*) FROM handoff_messages WHERE tenant_id=$1`,[s.tenantId])).rows[0].count),100);
  assert.notEqual((await listChannelAccounts(s.tenantId,s.clientId))[0].coexistence!.historyState,'complete');
  // Simulate a process dying immediately after claiming the next block. Only that remainder resumes.
  await query(`UPDATE inbox_channel_sync_events SET state='processing',attempts=1,lease_until=now()-interval '1 minute' WHERE id=$1`,[checkpoint.id]);
  assert.equal(await ingestMetaCoexistenceEvent(e),'duplicate');assert.equal(await processPendingCoexistenceEvents(1),1);
  assert.equal(Number((await query(`SELECT count(*) FROM handoff_messages WHERE tenant_id=$1`,[s.tenantId])).rows[0].count),101);
  const completed=(await query(`SELECT state,payload_encrypted FROM inbox_channel_sync_events WHERE id=$1`,[checkpoint.id])).rows[0];
  assert.equal(completed.state,'done');assert.equal(completed.payload_encrypted,null);
  assert.equal((await listChannelAccounts(s.tenantId,s.clientId))[0].coexistence!.historyState,'complete');
});
