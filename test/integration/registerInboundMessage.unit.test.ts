import { strict as assert } from 'node:assert';
import { resolve as resolvePath } from 'node:path';
import { pathToFileURL } from 'node:url';
import { beforeEach, mock, test } from 'node:test';

/**
 * saas-2.3 — UNIT tests of registerInboundMessage (src/messaging/register.ts) with every collaborator
 * replaced, so the function's own logic is tested in isolation: the order of the effects, when the
 * CRM block runs, what each failure skips, and the typed result. No database, no HTTP.
 *
 * Lives under test/integration only because module mocks need --experimental-test-module-mocks,
 * which the integration runner passes. The DB-backed counterpart is registerInboundMessage.test.ts.
 */

type Behavior = 'ok' | 'throw';
const calls: string[] = [];
const logged: Array<{ context: Record<string, unknown>; err?: unknown }> = [];
let behavior: Record<string, Behavior> = {};
let conversationContactId: string | null = null;
let deduped = false;
let crmEnabled = true;
const args: Record<string, unknown[]> = {};

const step = (name: string, result: unknown) => async (...a: unknown[]) => {
  calls.push(name);
  args[name] = a;
  if (behavior[name] === 'throw') throw new Error(`forced ${name} failure`);
  return typeof result === 'function' ? (result as () => unknown)() : result;
};
const url = (p: string) => pathToFileURL(resolvePath(process.cwd(), p)).href;

mock.module(url('src/db/repositories/handoff.ts'), {
  namedExports: {
    getOrCreateConversation: step('getOrCreateConversation', () => ({ id: 'conv-1', tenant_id: 't', mode: 'bot', assigned_agent_user_id: null, contact_id: conversationContactId })),
    insertMessage: step('insertMessage', () => ({ message: { id: 'msg-1' }, deduped })),
  },
});
mock.module(url('src/db/repositories/clientModules.ts'), {
  namedExports: { isClientModuleEnabled: step('isClientModuleEnabled', () => crmEnabled) },
});
mock.module(url('src/db/repositories/contactIdentities.ts'), {
  namedExports: { ensureContactForInboundMessage: step('ensureContact', { contactId: 'contact-1', created: true }) },
});
mock.module(url('src/db/repositories/contacts.ts'), {
  namedExports: { setContactWhatsappUsername: step('setUsername', { changed: true }) },
});
mock.module(url('src/attribution/ingest.ts'), {
  namedExports: {
    parseReferral: (metadata: Record<string, unknown> | null) => {
      calls.push('parseReferral');
      if (!metadata || !('referral_source_id' in metadata)) return { present: false };
      return metadata.referral_source_id === 'bad'
        ? { present: true, ok: false, reason: 'referral_source_id must be all digits' }
        : { present: true, ok: true, value: { sourceType: 'ad', sourceId: String(metadata.referral_source_id) } };
    },
    ingestLiveReferral: step('ingestLiveReferral', { touched: true }),
    ensureInboundOrigin: step('ensureInboundOrigin', { set: true }),
    recordAttributionFailure: (context: Record<string, unknown>, err?: unknown) => { logged.push({ context, err }); },
  },
});
mock.module(url('src/pipeline/hooks.ts'), {
  namedExports: { pipelineOnInboundMessage: step('pipeline', undefined) },
});

const { registerInboundMessage, checkRegistrationIdentifiers } = await import('../../src/messaging/register.js');

const input = (over: Record<string, unknown> = {}) => ({
  tenantId: 't', clientId: 'client-1', threadNamespace: 'wf-1', conversationRef: '573001234567', sender: 'user' as const,
  text: 'hola', contentType: 'text', contentDetail: null, externalMessageId: 'wamid.1',
  occurredAt: new Date(Date.UTC(2025, 2, 10, 15)), metadata: null, ...over,
});

beforeEach(() => {
  calls.length = 0; logged.length = 0; behavior = {}; conversationContactId = null; deduped = false; crmEnabled = true;
  for (const k of Object.keys(args)) delete args[k];
});

const ALL = ['getOrCreateConversation', 'insertMessage', 'parseReferral', 'isClientModuleEnabled', 'ensureContact', 'ingestLiveReferral', 'setUsername', 'ensureInboundOrigin', 'pipeline'];

test('full path: effects run in the route\'s order and the typed result says what happened', async () => {
  const r = await registerInboundMessage(input({ metadata: { referral_source_id: '123' }, whatsappUsername: 'ana' }));
  assert.deepStrictEqual(calls, ALL);
  assert.ok(r.ok);
  assert.equal(r.message.id, 'msg-1'); assert.equal(r.conversation.id, 'conv-1'); assert.equal(r.deduped, false);
  assert.deepStrictEqual(r.effects, {
    crmSkipped: null, contact: 'done', contactId: 'contact-1', attribution: 'done', username: 'done', origin: 'done', pipeline: 'done', failures: [],
  });
  assert.deepStrictEqual(logged, []);
});

test('the message is inserted with status received and exactly the given fields', async () => {
  await registerInboundMessage(input({ text: null, contentType: 'image', contentDetail: 'image/jpeg', externalMessageId: null, metadata: { a: 1 } }));
  assert.deepStrictEqual(args.insertMessage[0], {
    tenantId: 't', conversationId: 'conv-1', sender: 'user', text: null, contentType: 'image', contentDetail: 'image/jpeg',
    externalMessageId: null, status: 'received', occurredAt: new Date(Date.UTC(2025, 2, 10, 15)), metadata: { a: 1 },
  });
  assert.deepStrictEqual(args.getOrCreateConversation, ['t', 'wf-1', '573001234567']);
});

test('identity label defaults to "conversation"; identities pass through', async () => {
  await registerInboundMessage(input());
  assert.deepStrictEqual(args.ensureContact, ['t', 'client-1', 'conv-1', '573001234567', 'conversation', undefined]);
  const ids = [{ kind: 'phone' as const, value: '+573001234567' }];
  await registerInboundMessage(input({ identityLabel: 'whatsapp', identities: ids }));
  assert.deepStrictEqual(args.ensureContact, ['t', 'client-1', 'conv-1', '573001234567', 'whatsapp', ids]);
});

test('bot message: no CRM block at all (referral is not even parsed)', async () => {
  const r = await registerInboundMessage(input({ sender: 'bot', metadata: { referral_source_id: '1' }, identities: [{ kind: 'phone', value: '+57300' }], whatsappUsername: 'x' }));
  assert.deepStrictEqual(calls, ['getOrCreateConversation', 'insertMessage']);
  assert.ok(r.ok); assert.equal(r.effects.crmSkipped, 'not_customer_message');
});

test('linked conversation, no identities, no referral: CRM block skipped (no CRM lookup); username ignored', async () => {
  conversationContactId = 'contact-0';
  const r = await registerInboundMessage(input({ whatsappUsername: 'ana' }));
  assert.deepStrictEqual(calls, ['getOrCreateConversation', 'insertMessage', 'parseReferral']);
  assert.ok(r.ok);
  assert.deepStrictEqual(r.effects, {
    crmSkipped: 'nothing_to_do', contact: 'skipped', contactId: 'contact-0', attribution: 'skipped', username: 'skipped', origin: 'skipped', pipeline: 'skipped', failures: [],
  });
});

test('linked conversation + referral: the linked contact is used as-is (no resolve), the rest runs', async () => {
  conversationContactId = 'contact-0';
  const r = await registerInboundMessage(input({ metadata: { referral_source_id: '9' } }));
  assert.deepStrictEqual(calls, ['getOrCreateConversation', 'insertMessage', 'parseReferral', 'isClientModuleEnabled', 'ingestLiveReferral', 'ensureInboundOrigin', 'pipeline']);
  assert.ok(r.ok); assert.equal(r.effects.contact, 'existing'); assert.equal(r.effects.contactId, 'contact-0');
  assert.equal((args.pipeline[0] as { contactId: string }).contactId, 'contact-0');
});

test('linked conversation + identities: the contact is resolved again (enrichment)', async () => {
  conversationContactId = 'contact-0';
  await registerInboundMessage(input({ identities: [{ kind: 'external', value: 'CO.123' }] }));
  assert.ok(calls.includes('ensureContact'));
});

test('CRM disabled: nothing after the module check', async () => {
  crmEnabled = false;
  const r = await registerInboundMessage(input({ metadata: { referral_source_id: '1' }, whatsappUsername: 'ana' }));
  assert.deepStrictEqual(calls, ['getOrCreateConversation', 'insertMessage', 'parseReferral', 'isClientModuleEnabled']);
  assert.ok(r.ok); assert.equal(r.effects.crmSkipped, 'crm_disabled'); assert.equal(r.effects.contact, 'skipped');
});

test('invalid referral: counted with its reason, no touch, the rest continues', async () => {
  const r = await registerInboundMessage(input({ metadata: { referral_source_id: 'bad' } }));
  assert.ok(!calls.includes('ingestLiveReferral'));
  assert.ok(calls.includes('ensureInboundOrigin') && calls.includes('pipeline'));
  assert.deepStrictEqual(logged, [{ context: { messageId: 'msg-1', clientId: 'client-1', reason: 'referral_source_id must be all digits' }, err: undefined }]);
  assert.ok(r.ok); assert.equal(r.effects.attribution, 'invalid');
});

test('duplicate message id (saas-2.5, changed on purpose): deduped, and NOTHING after the insert runs', async () => {
  deduped = true;
  const r = await registerInboundMessage(input({ whatsappUsername: 'ana', metadata: { referral_source_id: '123' }, identities: [{ kind: 'phone', value: '+573001234567' }] }));
  assert.deepStrictEqual(calls, ['getOrCreateConversation', 'insertMessage']);
  assert.ok(r.ok); assert.equal(r.deduped, true); assert.equal(r.message.id, 'msg-1');
  assert.equal(r.effects.crmSkipped, 'duplicate');
  for (const e of ['contact', 'attribution', 'username', 'origin', 'pipeline'] as const) assert.equal(r.effects[e], 'skipped', e);
  assert.deepStrictEqual(logged, []);
});

test('no username sent: the username write is not attempted', async () => {
  const r = await registerInboundMessage(input());
  assert.ok(!calls.includes('setUsername'));
  assert.ok(r.ok); assert.equal(r.effects.username, 'skipped'); assert.equal(r.effects.attribution, 'none');
});

// ── each effect failing ──────────────────────────────────────────────────────────────────────

// saas-2.5 (changed on purpose): each effect fails ON ITS OWN — it is recorded with its name and the
// effects after it still run. Only a missing contact (first message) or an unknown CRM switch stops them.
const BEFORE_CRM = ['getOrCreateConversation', 'insertMessage', 'parseReferral', 'isClientModuleEnabled'];
for (const [failing, field, ran, done] of [
  ['isClientModuleEnabled', 'crm_check', BEFORE_CRM, []],
  ['ensureContact', 'contact', [...BEFORE_CRM, 'ensureContact'], []],
  ['ingestLiveReferral', 'attribution', ALL, ['username', 'origin', 'pipeline']],
  ['setUsername', 'username', ALL, ['attribution', 'origin', 'pipeline']],
  ['ensureInboundOrigin', 'origin', ALL, ['attribution', 'username', 'pipeline']],
  ['pipeline', 'pipeline', ALL, ['attribution', 'username', 'origin']],
] as const) {
  test(`${failing} throws → registration succeeds, the failure is recorded as «${field}», the other effects still run`, async () => {
    behavior[failing] = 'throw';
    const r = await registerInboundMessage(input({ metadata: { referral_source_id: '123' }, whatsappUsername: 'ana' }));
    assert.deepStrictEqual(calls, ran);
    assert.ok(r.ok);
    assert.equal(r.message.id, 'msg-1');
    assert.equal(r.effects.failures.length, 1);
    assert.equal(r.effects.failures[0].effect, field);
    assert.match(r.effects.failures[0].error, new RegExp(`forced ${failing} failure`));
    if (field !== 'crm_check') assert.equal(r.effects[field], 'failed');
    for (const e of done) assert.equal(r.effects[e], 'done', `${e} still done`);
    assert.equal(logged.length, 1);
    assert.deepStrictEqual(logged[0].context, { conversationId: 'conv-1', clientId: 'client-1', messageId: 'msg-1', effect: field });
    assert.match(String(logged[0].err), new RegExp(`forced ${failing} failure`));
  });
}

test('contact enrichment fails on an already-LINKED conversation → the other effects run on the linked contact', async () => {
  conversationContactId = 'contact-linked';
  behavior.ensureContact = 'throw';
  const r = await registerInboundMessage(input({ identities: [{ kind: 'phone', value: '+573001234567' }], whatsappUsername: 'ana' }));
  assert.deepStrictEqual(calls, ['getOrCreateConversation', 'insertMessage', 'parseReferral', 'isClientModuleEnabled', 'ensureContact', 'setUsername', 'ensureInboundOrigin', 'pipeline']);
  assert.ok(r.ok);
  assert.equal(r.effects.contact, 'failed');
  assert.equal(r.effects.contactId, 'contact-linked');
  assert.equal((args.setUsername as unknown[])[2], 'contact-linked');
  assert.deepStrictEqual([r.effects.username, r.effects.origin, r.effects.pipeline], ['done', 'done', 'done']);
});

test('two effects failing are both recorded, in order', async () => {
  behavior.ingestLiveReferral = 'throw'; behavior.ensureInboundOrigin = 'throw';
  const r = await registerInboundMessage(input({ metadata: { referral_source_id: '123' }, whatsappUsername: 'ana' }));
  assert.ok(r.ok);
  assert.deepStrictEqual(r.effects.failures.map((f) => f.effect), ['attribution', 'origin']);
  assert.deepStrictEqual([r.effects.username, r.effects.pipeline], ['done', 'done']);
});

test('the conversation get-or-create throws → the call rejects; nothing else runs', async () => {
  behavior.getOrCreateConversation = 'throw';
  await assert.rejects(registerInboundMessage(input()), /forced getOrCreateConversation failure/);
  assert.deepStrictEqual(calls, ['getOrCreateConversation']);
});

test('the message insert throws → the call rejects; no CRM work', async () => {
  behavior.insertMessage = 'throw';
  await assert.rejects(registerInboundMessage(input()), /forced insertMessage failure/);
  assert.deepStrictEqual(calls, ['getOrCreateConversation', 'insertMessage']);
});

// ── refusals ─────────────────────────────────────────────────────────────────────────────────

test('placeholder or quarantined refs and placeholder identities are refused before any write', async () => {
  for (const ref of ['undefined', '', '  ', '{{ $json.wa_id }}', '=$json.id', 'quarantined:x']) {
    const r = await registerInboundMessage(input({ conversationRef: ref }));
    assert.deepStrictEqual(r, { ok: false, refusal: 'invalid_conversation_ref' }, ref);
  }
  const r = await registerInboundMessage(input({ identities: [{ kind: 'phone', value: '+573001234567' }, { kind: 'external', value: 'null' }] }));
  assert.deepStrictEqual(r, { ok: false, refusal: 'invalid_identity' });
  assert.deepStrictEqual(calls, []);
});

test('checkRegistrationIdentifiers: the ref is checked before the identities', () => {
  assert.equal(checkRegistrationIdentifiers({ conversationRef: 'undefined', identities: [{ value: 'undefined' }] }), 'invalid_conversation_ref');
  assert.equal(checkRegistrationIdentifiers({ conversationRef: '573001234567', identities: [{ value: '{{x}}' }] }), 'invalid_identity');
  assert.equal(checkRegistrationIdentifiers({ conversationRef: 'CO.123456', identities: [] }), null);
  assert.equal(checkRegistrationIdentifiers({ conversationRef: '573001234567' }), null);
});
