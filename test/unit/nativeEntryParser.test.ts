import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { deriveMetaSender, flattenReferral, parseMetaWebhookEvents, MAX_ITEMS_PER_PAYLOAD } from '../../src/inboxChannels/webhook.js';

/**
 * saas-2.5 — the native parser derives the conversation ref and identities with EXACTLY the rule of
 * the n8n helper (docs/handoff-contract-v1.md B.1a), so a number moved from n8n to the native entry
 * keeps its threads and contacts. The helper is copied verbatim below and both run over the shapes
 * Meta really sends (phone, phone+BSUID, BSUID-only, BSUID in wa_id, username, managed portfolio).
 *
 * The one documented difference: with SEVERAL contacts in one payload the native parser picks the
 * contact matching the message's sender (wa_id / user_id); n8n takes contacts[0]. With the single
 * contact Meta sends per message they are identical.
 */
function n8nHelper(json: { contacts?: any[]; messages?: any[] }) {
  const c = json.contacts?.[0] ?? {};
  const m = json.messages?.[0] ?? {};
  const ref = c.wa_id || c.user_id || m.from_user_id || m.from;
  if (!ref) return null;
  const isPhone = /^\+?[1-9][0-9]{6,14}$/.test(String(ref));
  const bsuid = [c.user_id, m.from_user_id].find((v) => v && /^[A-Za-z]{2}(\.[A-Za-z0-9]+)+$/.test(String(v)));
  const identities = [
    ...(isPhone ? [{ kind: 'phone', value: String(ref) }] : []),
    ...(bsuid ? [{ kind: 'external', value: String(bsuid), label: 'whatsapp_bsuid' }] : []),
  ];
  return { ref, identities };
}

const SHAPES: Array<{ name: string; contacts: any[]; message: any }> = [
  { name: 'phone only', contacts: [{ wa_id: '573001112233', profile: { name: 'A' } }], message: { from: '573001112233' } },
  { name: 'phone + BSUID', contacts: [{ wa_id: '573001112233', user_id: 'CO.2405000000000001', profile: { name: 'A' } }], message: { from: '573001112233', from_user_id: 'CO.2405000000000001' } },
  { name: 'BSUID only (username user)', contacts: [{ user_id: 'CO.2405000000000002', profile: { name: 'B', username: 'bee' } }], message: { from_user_id: 'CO.2405000000000002' } },
  { name: 'BSUID in wa_id', contacts: [{ wa_id: 'CO.2405000000000003' }], message: { from: 'CO.2405000000000003' } },
  { name: 'managed portfolio BSUID', contacts: [{ user_id: 'US.ENT.11815799212886844830' }], message: { from_user_id: 'US.ENT.11815799212886844830' } },
  { name: 'no contacts block', contacts: [], message: { from: '573001112233' } },
  { name: 'no contacts, BSUID sender', contacts: [], message: { from_user_id: 'CO.2405000000000004' } },
  { name: '+ prefixed phone', contacts: [{ wa_id: '+573001112233' }], message: { from: '+573001112233' } },
];

test('conversation ref and identities equal the n8n helper for every sender shape', () => {
  for (const s of SHAPES) {
    const expected = n8nHelper({ contacts: s.contacts, messages: [s.message] });
    const got = deriveMetaSender(s.message, s.contacts);
    assert.ok(expected && got, s.name);
    assert.equal(got!.conversationRef, expected!.ref, s.name);
    assert.deepEqual(got!.identities, expected!.identities, s.name);
  }
});

test('the native parser refuses what the n8n helper would send as a bad ref (it never invents one)', () => {
  assert.equal(deriveMetaSender({}, []), null);
  assert.equal(n8nHelper({ contacts: [], messages: [{}] }), null);
  assert.equal(deriveMetaSender({ from: 'undefined' }, []), null, 'the platform refuses a sentinel ref anyway (422 in the n8n route)');
});

test('the username and profile name come from the matching contact', () => {
  const got = deriveMetaSender({ from_user_id: 'CO.2405000000000002' }, [{ wa_id: '573009999999', profile: { name: 'Otra' } }, { user_id: 'CO.2405000000000002', profile: { name: 'Bee', username: 'bee' } }]);
  assert.equal(got!.conversationRef, 'CO.2405000000000002');
  assert.equal(got!.name, 'Bee');
  assert.equal(got!.username, 'bee');
});

test('the referral is flattened to the n8n route keys (parseReferral reads them)', () => {
  assert.deepEqual(flattenReferral({ source_url: 'https://fb.me/x', source_id: '120', source_type: 'ad', headline: 'H', body: 'B', media_type: 'image', image_url: 'https://i', ctwa_clid: 'c' }), {
    referral_source_url: 'https://fb.me/x', referral_source_id: '120', referral_source_type: 'ad', referral_headline: 'H', referral_body: 'B',
    referral_media_type: 'image', referral_image_url: 'https://i', referral_ctwa_clid: 'c',
  });
  assert.equal(flattenReferral(undefined), null);
});

test('one payload can never make the entry do unbounded work', () => {
  const messages = Array.from({ length: MAX_ITEMS_PER_PAYLOAD + 50 }, (_, i) => ({ id: `wamid.${i}`, from: '573001112233', type: 'text', text: { body: 'x' }, timestamp: '1700000000' }));
  const payload = { object: 'whatsapp_business_account', entry: [{ id: '456', changes: [{ field: 'messages', value: { messaging_product: 'whatsapp', metadata: { phone_number_id: '123' }, messages } }] }] };
  assert.equal(parseMetaWebhookEvents(payload, new Date(1700000100_000)).length, MAX_ITEMS_PER_PAYLOAD);
});

test('echoes, non-WhatsApp objects and malformed ids are never live messages', () => {
  const now = new Date(1700000100_000);
  const value = { messaging_product: 'whatsapp', metadata: { phone_number_id: '123' }, messages: [{ id: 'w', from: '573001112233', type: 'text', text: { body: 'x' }, timestamp: '1700000000' }] };
  assert.deepEqual(parseMetaWebhookEvents({ object: 'page', entry: [{ id: '456', changes: [{ field: 'messages', value }] }] }, now), []);
  assert.deepEqual(parseMetaWebhookEvents({ object: 'whatsapp_business_account', entry: [{ id: 'not-digits', changes: [{ field: 'messages', value }] }] }, now), []);
  assert.deepEqual(parseMetaWebhookEvents({ object: 'whatsapp_business_account', entry: [{ id: '456', changes: [{ field: 'smb_message_echoes', value }] }] }, now), []);
  assert.deepEqual(parseMetaWebhookEvents({ object: 'whatsapp_business_account', entry: [{ id: '456', changes: [{ field: 'messages', value: { ...value, metadata: { phone_number_id: 'x' } } }] }] }, now), []);
});
