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
