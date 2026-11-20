import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {NextRequest} from '../../web/node_modules/next/server.js';
import {middleware} from '../../web/middleware.js';
import {readNativeAssistantConfiguration} from '../../src/nativeAssistant/config.js';
import {issueNativeAssistantToken,verifyNativeAssistantToken} from '../../src/nativeAssistant/security.js';
const secret='synthetic-job-secret-'.repeat(3);
function identity(){return {tenantId:randomUUID(),clientId:randomUUID(),channelAccountId:randomUUID(),conversationId:randomUUID(),inboundMessageId:randomUUID(),jobId:randomUUID(),assistantVersion:'pilot-v1',engineId:'test-engine',attempt:1};}
test('job grants bind immutable identity, attempt and expiry; only accounting has bounded late-report grace',()=>{
  const now=Date.now(),id=identity(),token=issueNativeAssistantToken(id,randomUUID(),new Date(now+60_000),secret,now);
  assert.equal(verifyNativeAssistantToken(token,secret,{now})?.clientId,id.clientId);
  const [body,sig]=token.split('.');const changed=Buffer.from(JSON.stringify({...JSON.parse(Buffer.from(body,'base64url').toString()),clientId:randomUUID()})).toString('base64url');
  assert.equal(verifyNativeAssistantToken(changed+'.'+sig,secret),null);
  assert.equal(verifyNativeAssistantToken(token,secret+'wrong'),null);
  assert.equal(verifyNativeAssistantToken(token,secret,{now:now+61_000}),null);
  assert.ok(verifyNativeAssistantToken(token,secret,{now:now+61_000,usageGrace:true}));
  assert.equal(verifyNativeAssistantToken(token,secret,{now:now+86_461_000,usageGrace:true}),null);
  assert.equal(verifyNativeAssistantToken(issueNativeAssistantToken({...id,attempt:4},'n',new Date(now+60_000),secret),secret),null);
});
test('native engine stays off unless all operator configuration is explicit; unsafe callback URLs are refused',()=>{
  const env={NATIVE_ASSISTANT_ENABLED:'true',NATIVE_ASSISTANT_N8N_AUTH_TOKEN:secret,NATIVE_ASSISTANT_JOB_SECRET:secret,NATIVE_ASSISTANT_ENGINE_ID:'test-engine',NATIVE_ASSISTANT_MODEL:'operator-model',NATIVE_ASSISTANT_N8N_WEBHOOK_URL:'https://n8n.example.test/webhook/native'};
  assert.ok(readNativeAssistantConfiguration(env));assert.equal(readNativeAssistantConfiguration({...env,NATIVE_ASSISTANT_ENABLED:'false'}),null);
  for(const value of ['http://n8n.example.test/x','https://user:secret@n8n.example.test/x','https://n8n.example.test/x?secret=bad','https://n8n.example.test/x#bad'])assert.equal(readNativeAssistantConfiguration({...env,NATIVE_ASSISTANT_N8N_WEBHOOK_URL:value}),null);
  assert.equal(readNativeAssistantConfiguration({...env,NATIVE_ASSISTANT_MODEL:''}),null);
});
test('machine job endpoints and signed Meta receiver reach their real auth without opening channel management',()=>{
  for(const path of ['/api/native-assistant/v1/jobs/'+randomUUID()+'/claim','/api/inbox-channels/meta'])assert.equal(middleware(new NextRequest('https://mai.example.test'+path)).headers.get('location'),null);
  for(const path of ['/api/native-assistant/v1/jobs-other','/api/inbox-channels/accounts','/api/inbox-channels/meta/other'])assert.match(middleware(new NextRequest('https://mai.example.test'+path)).headers.get('location')??'',/\/login/);
});
