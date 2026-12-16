import {strict as assert} from 'node:assert';
import {randomUUID} from 'node:crypto';
import {after,test} from 'node:test';
import {query,withTransaction} from '../../src/db/client.js';
import {startChannelOnboarding,saveChannelOnboarding,prepareChannelAuthorization,claimChannelAuthorization,persistVerifiedMetaAuthorization,listChannelAccounts,
  getConversationChannel,getConversationRecipient,listConversationChannels,disconnectChannelAccount,associateChannelConversation} from '../../src/db/repositories/inboxChannels.js';
import {reservePendingMetaIdentity,getChannelAccount} from '../../src/db/repositories/inboxChannels.js';
import {setClientModuleEnabled} from '../../src/db/repositories/clientModules.js';
import {ingestMetaEvent} from '../../src/inboxChannels/ingress.js';
import {seedScenario,seedMember,cleanupTenant,closeDb} from './fixtures.js';

const tenants:string[]=[];
after(async()=>{for(const tenant of tenants)await cleanupTenant(tenant);await closeDb();});
const officialId=()=>BigInt(`0x${randomUUID().replaceAll('-','').slice(0,15)}`).toString();
async function setup(){
  const scenario=await seedScenario();tenants.push(scenario.tenantId);
  const actor=await seedMember(scenario.tenantId);
  await setClientModuleEnabled({tenantId:scenario.tenantId,clientId:scenario.clientId,moduleKey:'inbox',enabled:true});
  return {...scenario,actor};
}
async function prepare(s:Awaited<ReturnType<typeof setup>>){
  const input={tenantId:s.tenantId,clientId:s.clientId,actorUserId:s.actor,kind:'whatsapp' as const,situation:'new_number' as const};
  const account=(await startChannelOnboarding(input))!;
  const onboardingId=account.onboarding!.id;
  assert.equal((await saveChannelOnboarding({...input,onboardingId,step:2})).ok,true);
  assert.equal((await saveChannelOnboarding({...input,onboardingId,step:3,readinessConfirmed:true})).ok,true);
  const prepared=(await prepareChannelAuthorization({...input,onboardingId}))!;
  return {account,onboardingId,input,prepared};
}
test('wizard resumes saved steps, scopes claims and consumes OAuth state once',async()=>{
  const s=await setup(),p=await prepare(s);
  const resumed=(await startChannelOnboarding(p.input))!;
  assert.equal(resumed.id,p.account.id);
  assert.equal(resumed.onboarding!.step,3);
  const claim={...p.input,onboardingId:p.onboardingId,state:p.prepared.state};
  assert.equal(await claimChannelAuthorization({...claim,clientId:s.otherClientId}),null);
  assert.equal(await claimChannelAuthorization({...claim,tenantId:randomUUID()}),null);
  assert.equal(await claimChannelAuthorization({...claim,actorUserId:randomUUID()}),null);
  assert.ok(await claimChannelAuthorization(claim));
  assert.equal(await claimChannelAuthorization(claim),null);
  assert.equal(await prepareChannelAuthorization({...p.input,onboardingId:p.onboardingId}),null,'a running claimed authorization cannot be replaced by a second browser attempt');
  assert.equal(await reservePendingMetaIdentity({...p.input,onboardingId:p.onboardingId,phoneNumberId:officialId(),wabaId:officialId(),tokenEncrypted:'ciphertext-token',pinEncrypted:'ciphertext-pin'}),true);
  assert.equal((await getChannelAccount(s.tenantId,s.clientId,p.account.id))!.registration_pin_encrypted,'ciphertext-pin','PIN survives a later unknown network result without making the account operational');
  assert.equal((await listChannelAccounts(s.tenantId,s.clientId))[0].state,'configuring');
  assert.equal((await saveChannelOnboarding({...p.input,onboardingId:p.onboardingId,step:5})).ok,false,'browser cannot forge connected');
  assert.deepEqual(await listChannelAccounts(s.tenantId,s.otherClientId),[]);
});
test('official ingress is atomic/idempotent, preserves account identity and keeps histories after disconnect',async()=>{
  const s=await setup(),p=await prepare(s),phoneId=officialId(),waba=officialId();
  await claimChannelAuthorization({...p.input,onboardingId:p.onboardingId,state:p.prepared.state});
  const account=await persistVerifiedMetaAuthorization({...p.input,onboardingId:p.onboardingId,phoneNumberId:phoneId,wabaId:waba,label:'Cuenta de prueba',address:'+573005550142',tokenEncrypted:'encrypted-fixture-not-a-token'});
  assert.equal(account!.state,'verification_pending');
  assert.ok(!JSON.stringify(account).includes('encrypted-fixture'));
  // saas-ES: «Conectada» needs the confirmed test send AND a real person's message (connectedRule.ts).
  await query(`UPDATE inbox_channel_accounts SET last_verified_at=now()-interval '1 minute',send_verified_at=now() WHERE id=$1`,[account!.id]);
  const event={kind:'message' as const,phoneNumberId:phoneId,wabaId:waba,externalId:`wamid.${randomUUID()}`,sender:{conversationRef:'573005550142',identities:[{kind:'phone' as const,value:'573005550142'}],name:'Miguel de prueba',username:null},type:'text',text:'Necesito ayuda',occurredAt:new Date(),referral:null,details:{},contextMessageId:null};
  const results=await Promise.all([ingestMetaEvent(event),ingestMetaEvent(event)]);
  assert.deepEqual(results.sort(),['duplicate','processed']);
  const link=(await query<{conversation_id:string}>(`SELECT conversation_id FROM inbox_channel_conversations WHERE account_id=$1`,[account!.id])).rows[0];
  const channel=await getConversationChannel(s.tenantId,s.clientId,link.conversation_id);
  assert.equal(channel!.state,'connected');
  assert.equal(await getConversationRecipient(s.tenantId,s.clientId,link.conversation_id,account!.id),'573005550142');
  assert.equal(await getConversationChannel(s.tenantId,s.otherClientId,link.conversation_id),null);
  assert.equal((await listConversationChannels(randomUUID(),s.clientId,[link.conversation_id])).size,0);
  assert.equal((await query(`SELECT id FROM handoff_messages WHERE conversation_id=$1`,[link.conversation_id])).rowCount,1);
  // saas-2.2: the native ingress stamps the owner columns at creation (client + its channel account).
  const owner=(await query<{client_id:string|null;channel_account_id:string|null;site_id:string|null}>(`SELECT client_id,channel_account_id,site_id FROM conversations WHERE id=$1`,[link.conversation_id])).rows[0];
  assert.deepEqual(owner,{client_id:s.clientId,channel_account_id:account!.id,site_id:null});
  const latest=(await listChannelAccounts(s.tenantId,s.clientId))[0];
  assert.equal(latest.onboarding!.step,5);
  const snapshot=JSON.stringify(latest);
  for(const forbidden of ['access_token','registration_pin','oauth_state','waba_id'])assert.ok(!snapshot.includes(forbidden));
  // An early receipt correlates by opaque message id, never by a contact name or phone guess.
  const outbound=(await query<{id:string}>(`INSERT INTO handoff_messages(tenant_id,conversation_id,sender,text,status,occurred_at) VALUES($1,$2,'human_agent','Prueba sin enviar','sending',now()) RETURNING id`,[s.tenantId,link.conversation_id])).rows[0];
  const before=(await query<{at:Date}>(`SELECT last_user_message_at AS at FROM conversations WHERE id=$1`,[link.conversation_id])).rows[0].at;
  const receipt={kind:'status' as const,phoneNumberId:phoneId,wabaId:waba,externalId:'wamid.outbound-test',status:'sent' as const,occurredAt:new Date(),callbackMessageId:outbound.id,errorCode:null};
  assert.equal(await ingestMetaEvent(receipt),'processed');
  assert.equal((await query<{status:string}>('SELECT status FROM handoff_messages WHERE id=$1',[outbound.id])).rows[0].status,'sent');
  assert.equal((await query<{at:Date}>(`SELECT last_user_message_at AS at FROM conversations WHERE id=$1`,[link.conversation_id])).rows[0].at.getTime(),before.getTime());
  const wrong=await withTransaction(db=>associateChannelConversation(db,{tenantId:s.tenantId,clientId:s.otherClientId,accountId:account!.id,conversationId:link.conversation_id,recipientAddress:event.sender.conversationRef}));
  assert.equal(wrong,false);
  assert.ok(await disconnectChannelAccount(s.tenantId,s.clientId,account!.id));
  assert.equal((await getConversationChannel(s.tenantId,s.clientId,link.conversation_id))!.state,'disconnected');
  assert.equal(await ingestMetaEvent({...event,externalId:'wamid.after-disconnect'}),'ignored');
  assert.equal((await query('SELECT id FROM handoff_messages WHERE conversation_id=$1',[link.conversation_id])).rowCount,2,'history remains intact');
});
