import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

/**
 * saas-2.3 GUARD — there is ONE message registration (src/messaging/register.ts). The n8n route is
 * a thin adapter over it; the native Meta entry will call it too (piece 2.5). If the route grows
 * its own effects again, the two entries drift — exactly what this piece removed. Source-contract
 * test (the route is a Next.js module that unit tests cannot import).
 */
const read = (p: string) => readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8');
const route = read('web/app/api/handoff/v1/messages/route.ts');
const register = read('src/messaging/register.ts');

test('the n8n messages route registers through registerInboundMessage', () => {
  assert.match(route, /from "@worker\/messaging\/register\.js"/);
  assert.match(route, /\bregisterInboundMessage\(/);
});

test('the route does not call the registration effects itself', () => {
  for (const forbidden of [
    'getOrCreateConversation', 'insertMessage', 'isClientModuleEnabled', 'ensureContactForInboundMessage',
    'setContactWhatsappUsername', 'parseReferral', 'ingestLiveReferral', 'ensureInboundOrigin',
    'recordAttributionFailure', 'pipelineOnInboundMessage',
  ]) {
    assert.doesNotMatch(route, new RegExp(`\\b${forbidden}\\b`), `route must not use ${forbidden}; it belongs in src/messaging/register.ts`);
  }
});

test('the registration function knows nothing about HTTP or the web app', () => {
  assert.doesNotMatch(register, /from ['"](next\/|@\/|server-only)/);
  assert.doesNotMatch(register, /\b(Response|Request|NextResponse|status:\s*\d{3})\b/);
});

// saas-2.5 — the native Meta entry is the second caller. Same rule: no effect of its own.
const ingress = read('src/inboxChannels/ingress.ts');
const metaRoute = read('web/app/api/inbox-channels/meta/route.ts');

test('the native entry registers live messages through registerInboundMessage only', () => {
  assert.match(ingress, /from '\.\.\/messaging\/register\.js'/);
  assert.match(ingress, /\bregisterInboundMessage\(/);
  assert.match(ingress, /\bregisterMessageUpdate\(/);
  for (const forbidden of [
    'getOrCreateConversation', 'insertMessage', 'ensureContactForInboundMessage', 'setContactWhatsappUsername',
    'ingestLiveReferral', 'ensureInboundOrigin', 'pipelineOnInboundMessage', 'stampConversationOwner',
    'associateChannelConversation', 'enqueueNativeAssistantMessage',
  ]) {
    assert.doesNotMatch(ingress, new RegExp(`\\b${forbidden}\\b`), `ingress must not use ${forbidden}`);
  }
  assert.doesNotMatch(ingress, /INSERT INTO (handoff_messages|conversations|contacts)\b/, 'no direct message/conversation/contact writes');
  assert.doesNotMatch(ingress, /UPDATE conversations\b/, 'ownership is owner.ts and register.ts');
});

test('the native route only verifies and hands the payload over (no DB, no registration of its own)', () => {
  assert.match(metaRoute, /\bverifyMetaWebhookSignature\(body,/, 'the signature is checked over the raw bytes');
  assert.ok(metaRoute.indexOf('verifyMetaWebhookSignature(') < metaRoute.indexOf('JSON.parse('), 'signature before parsing');
  assert.match(metaRoute, /\bingestMetaPayload\(/);
  assert.doesNotMatch(metaRoute, /@worker\/db\/|registerInboundMessage|query\(/);
});
