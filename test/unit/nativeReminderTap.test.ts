import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { parseNativeReminderTap } from '../../src/assistant/reminderTaps.js';
import { parseMetaWebhookEvents } from '../../src/inboxChannels/webhook.js';

/**
 * saas-B PR 2 — which native `button` messages are reminder taps. The same switch as n8n's
 * «¿Botón del recordatorio?» (payload `confirm:` / `change:`), plus a UUID appointment id. Payload
 * shapes as Meta delivers a quick-reply tap on a template (`type: button`, `button: {payload, text}`).
 */
const ID = '3f0c8a52-1b7e-4a55-9d3e-2b8f6c1d0a47';
const details = (payload: unknown, text = 'Confirmar') => ({ button: { payload, text } });

test('confirm:/change: with a UUID are reminder taps; anything else is not', () => {
  assert.deepEqual(parseNativeReminderTap(details(`confirm:${ID}`)), { action: 'confirm', appointmentId: ID });
  assert.deepEqual(parseNativeReminderTap(details(`change:${ID}`, 'Reprogramar')), { action: 'change', appointmentId: ID });
  assert.deepEqual(parseNativeReminderTap(details(`confirm: ${ID} `)), { action: 'confirm', appointmentId: ID }, 'cut and trimmed like n8n');
  for (const p of ['Sin acción', 'Confirmar', `cancel:${ID}`, 'confirm:', 'confirm:not-a-uuid', `CONFIRM:${ID}`, 12, null]) {
    assert.equal(parseNativeReminderTap(details(p)), null, String(p));
  }
  assert.equal(parseNativeReminderTap({}), null);
  assert.equal(parseNativeReminderTap(null), null);
});

test('the parsed webhook keeps what the tap needs: the button payload in details, the label as text', () => {
  const [e] = parseMetaWebhookEvents({ object: 'whatsapp_business_account', entry: [{ id: '100', changes: [{ field: 'messages', value: {
    messaging_product: 'whatsapp', metadata: { phone_number_id: '200' }, contacts: [{ wa_id: '573001112233' }],
    messages: [{ id: 'wamid.T', from: '573001112233', timestamp: String(Math.floor(Date.now() / 1000) - 5), type: 'button', button: { payload: `change:${ID}`, text: 'Reprogramar' } }] } }] }] });
  assert.ok(e.kind === 'message');
  assert.equal(e.text, 'Reprogramar');
  assert.deepEqual(parseNativeReminderTap(e.details), { action: 'change', appointmentId: ID });
});
