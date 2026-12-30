import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { META_BSUID_UNSUPPORTED, metaRecipient, recipientFields } from '../../src/inboxChannels/recipient.js';
import { metaTextBody, readMetaTextResponse } from '../../src/inboxChannels/sendText.js';
import { deriveMetaSender, parseMetaWebhookEvents } from '../../src/inboxChannels/webhook.js';
import { normalizeTemplate, templateMessagePayload } from '../../src/inboxTemplates/model.js';
import { whatsappRecipient } from '../../src/outbound/whatsapp.js';

/**
 * saas-B — customers known only by a business-scoped user id (BSUID). One addressing rule for every
 * send of MAI (src/inboxChannels/recipient.ts): phone → `to`; BSUID → `recipient`, `to` omitted
 * (Meta: «set the recipient property to the user's BSUID … and omit to»; with both, `to` wins).
 * Payloads are recorded SHAPES of Meta's documented webhooks with synthetic ids.
 */

const BSUID = 'CO.2405000000000002';

/** Gallery's n8n «Send message GALLERY» addressing, copied from the live bot (numeric wa_id → to, else recipient). */
function n8nAddress(contact: { wa_id?: string; user_id?: string }): Record<string, string> {
  return /^\d+$/.test(String(contact.wa_id || '')) ? { to: contact.wa_id as string } : { recipient: (contact.user_id || contact.wa_id) as string };
}

test('recipient rule: phone digits → to, BSUID → recipient (exactly as received), anything else → none', () => {
  assert.deepEqual(metaRecipient('573001112233'), { field: 'to', value: '573001112233' });
  assert.deepEqual(metaRecipient('+573001112233'), { field: 'to', value: '573001112233' });
  assert.deepEqual(metaRecipient(BSUID), { field: 'recipient', value: BSUID });
  assert.deepEqual(metaRecipient('US.ENT.11815799212886844830'), { field: 'recipient', value: 'US.ENT.11815799212886844830' }, 'a parent BSUID too');
  for (const bad of ['', '   ', 'laura.prueba', '@laura', '0300123', 'undefined', null, undefined]) assert.equal(metaRecipient(bad as string), null, String(bad));
  assert.deepEqual(recipientFields({ field: 'to', value: '57300' }), { to: '57300' });
  assert.deepEqual(recipientFields({ field: 'recipient', value: BSUID }), { recipient: BSUID });
});

test('the thread address the native entry stores leads to the same field n8n uses today, for every sender shape', () => {
  const shapes = [
    { contact: { wa_id: '573001112233' }, message: { from: '573001112233' } },
    { contact: { wa_id: '573001112233', user_id: BSUID }, message: { from: '573001112233', from_user_id: BSUID } },
    { contact: { user_id: BSUID }, message: { from_user_id: BSUID } },
    { contact: { wa_id: 'CO.2405000000000003' }, message: { from: 'CO.2405000000000003' } },
  ];
  for (const s of shapes) {
    const ref = deriveMetaSender(s.message, [s.contact])!.conversationRef;
    assert.deepEqual(recipientFields(metaRecipient(ref)!), n8nAddress(s.contact), JSON.stringify(s.contact));
  }
});

test('the text body carries `to` OR `recipient`, never both', () => {
  const phone = JSON.parse(metaTextBody('573001112233', 'Hola', 'm-1'));
  assert.deepEqual(phone, { messaging_product: 'whatsapp', recipient_type: 'individual', to: '573001112233', type: 'text', text: { body: 'Hola' }, biz_opaque_callback_data: 'm-1' });
  const bsuid = JSON.parse(metaTextBody(BSUID, 'Hola', 'm-2'));
  assert.equal(bsuid.recipient, BSUID);
  assert.equal('to' in bsuid, false);
  assert.throws(() => metaTextBody('laura.prueba', 'Hola', 'm-3'), /neither a phone nor a BSUID/);
});

test('Meta answering a BSUID send: the documented success shape is «sent»; 131062 is a definite «not sent» (recipient_unsupported)', async () => {
  const ok = await readMetaTextResponse(new Response(JSON.stringify({ messaging_product: 'whatsapp', contacts: [{ input: BSUID, user_id: BSUID }], messages: [{ id: 'wamid.X' }] })));
  assert.deepEqual(ok, { kind: 'sent', externalId: 'wamid.X' });
  const refused = await readMetaTextResponse(new Response(JSON.stringify({ error: { code: META_BSUID_UNSUPPORTED, message: 'Business-scoped User ID (BSUID) recipients are not supported for this message.' } }), { status: 400 }));
  assert.equal(refused.kind, 'rejected');
  assert.equal(refused.kind === 'rejected' && refused.code, 'recipient_unsupported');
});

test('Inbox template to a BSUID-only customer: `recipient`, no `to`; reminders (outbound builder) follow the same rule', () => {
  const template = normalizeTemplate({ id: '1', name: 'recordatorio', language: 'es', category: 'UTILITY', status: 'APPROVED', components: [{ type: 'BODY', text: 'Hola' }] }, '2020-01-01T00:00:00.000Z')!;
  const p = templateMessagePayload(template, {}, BSUID);
  assert.equal(p.recipient, BSUID);
  assert.equal('to' in p, false);
  assert.equal(templateMessagePayload(template, {}, '573001112233').to, '573001112233');
  assert.throws(() => templateMessagePayload(template, {}, 'laura.prueba'));
  assert.deepEqual(whatsappRecipient({ 'contact.whatsapp_id': BSUID }), { field: 'recipient', value: BSUID });
  assert.deepEqual(whatsappRecipient({ 'contact.phone': '+573001112233', 'contact.whatsapp_id': BSUID }), { field: 'to', value: '573001112233' }, 'a known phone wins (Meta recommends phones)');
});

const sysPayload = (system: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  object: 'whatsapp_business_account',
  entry: [{ id: '100', changes: [{ field: 'messages', value: { messaging_product: 'whatsapp', metadata: { phone_number_id: '200' },
    messages: [{ id: 'wamid.SYS', timestamp: String(Math.floor(Date.now() / 1000) - 5), type: 'system', system: { body: 'User changed', ...system }, ...extra }] } }] }],
});

test("Meta's BSUID-change system messages become identity changes (ids inside `system`, usually no `from`, no contacts)", () => {
  const [a] = parseMetaWebhookEvents(sysPayload({ type: 'user_changed_user_id', user_id: 'CO.2405000000000009', previous_user_id: BSUID }));
  assert.equal(a.kind, 'identity_change');
  assert.ok(a.kind === 'identity_change');
  assert.deepEqual({ change: a.change, previous: a.previousUserId, now: a.userId, phone: a.phone }, { change: 'user_changed_user_id', previous: BSUID, now: 'CO.2405000000000009', phone: null });
  const [b] = parseMetaWebhookEvents(sysPayload({ type: 'user_changed_number', wa_id: '573009998877', user_id: 'CO.2405000000000009', previous_user_id: BSUID }, { from: '573001112233' }));
  assert.ok(b.kind === 'identity_change' && b.phone === '573009998877');
  for (const bad of [{ type: 'user_changed_user_id', user_id: 'CO.1' }, { type: 'user_changed_user_id', user_id: BSUID, previous_user_id: BSUID }, { type: 'user_changed_user_id', user_id: 'not a bsuid', previous_user_id: BSUID }]) {
    const [r] = parseMetaWebhookEvents(sysPayload(bad));
    assert.deepEqual(r.kind === 'rejected' && r.reason, 'invalid_identity_change', JSON.stringify(bad));
  }
  // Any other system message keeps its old path (no sender → rejected, never a customer message).
  const [other] = parseMetaWebhookEvents(sysPayload({ type: 'customer_identity_changed' }));
  assert.deepEqual(other.kind === 'rejected' && other.reason, 'no_sender');
});
