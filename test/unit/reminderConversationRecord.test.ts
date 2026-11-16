import { strict as assert } from 'node:assert';
import { test, after, afterEach } from 'node:test';
import { dom } from './support/dom.js';
import { renderSentTemplate, sentAddress, AUTOMATED_AUTHOR_LABEL } from '../../src/outbound/conversationRecord.js';
import { buildWhatsappMessage, parseWhatsappTemplate } from '../../src/outbound/whatsapp.js';

/**
 * rem-2 §2a — what MAI writes into the conversation when a WhatsApp reminder is sent: the approved
 * text with EXACTLY the params that went to Meta, the address it went to, and the Inbox author
 * «Recordatorio automático» (a separate bubble group from the bot's own replies).
 */
const d = await dom();
const { parseAutomatedAuthor } = await import('../../web/lib/inboxView.js');
const { MessageTranscript } = await import('../../web/components/MessageTranscript.js');
after(() => d.cleanup());
afterEach(() => d.cleanup());

const TEMPLATE = {
  name: 'recordatorio_cita',
  language: 'es_CO',
  body_text: 'Hola {{1}}, te recordamos tu cita de {{2}} hoy a las {{3}} con {{4}}.',
  header_text: null,
  body_params: [
    { index: 1, field: 'contact.first_name', fallback: 'cliente' },
    { index: 2, field: 'service.name', fallback: 'tu servicio' },
    { index: 3, field: 'appointment.starts_at_local_time', fallback: null },
    { index: 4, field: 'staff.name', fallback: 'nuestro equipo' },
  ],
  quick_reply_payloads: ['confirm:{appointment.id}', 'change:{appointment.id}'],
};
const SNAPSHOT = {
  'contact.first_name': 'María',
  'contact.phone': '+573001234567',
  'service.name': 'Corte',
  'appointment.starts_at_local_time': '3:00 p. m.',
  'staff.name': '',
  'appointment.id': '11111111-2222-3333-4444-555555555555',
};

function built() {
  const parsed = parseWhatsappTemplate(TEMPLATE, 'appointment.reminder');
  assert.ok(parsed.ok);
  const b = buildWhatsappMessage(parsed.value, SNAPSHOT, 'appointment.reminder');
  assert.ok(b.ok);
  return b.value;
}

test('the recorded text is the approved body with the params that were SENT (fallbacks included)', () => {
  assert.equal(renderSentTemplate(TEMPLATE, built().message), 'Hola María, te recordamos tu cita de Corte hoy a las 3:00 p. m. con nuestro equipo.');
});

test('a header is the first line; a missing/invalid template or message → null', () => {
  assert.equal(renderSentTemplate({ ...TEMPLATE, header_text: 'Gallery' }, built().message)?.split('\n')[0], 'Gallery');
  assert.equal(renderSentTemplate(null, built().message), null);
  assert.equal(renderSentTemplate({ body_text: '' }, built().message), null);
  assert.equal(renderSentTemplate(TEMPLATE, null), null);
  // A template without variables renders as is.
  assert.equal(renderSentTemplate({ body_text: 'Te esperamos.' }, { template: { name: 'x' } }), 'Te esperamos.');
});

test('the address is `to` (wa_id digits) or the BSUID `recipient`; a placeholder is refused', () => {
  assert.equal(sentAddress(built().message), '573001234567');
  assert.equal(sentAddress({ recipient: 'CO.1234567890123' }), 'CO.1234567890123');
  assert.equal(sentAddress({ to: 'undefined' }), null);
  assert.equal(sentAddress({}), null);
  assert.equal(sentAddress(null), null);
});

test('the Inbox reads the author only from an automated BOT message', () => {
  const meta = { kind: 'automated_message', author_label: AUTOMATED_AUTHOR_LABEL };
  assert.equal(parseAutomatedAuthor('bot', meta), 'Recordatorio automático');
  assert.equal(parseAutomatedAuthor('user', meta), null, 'never relabels the customer');
  assert.equal(parseAutomatedAuthor('human_agent', meta), null);
  assert.equal(parseAutomatedAuthor('bot', { kind: 'offered_slots', author_label: 'x' }), null);
  assert.equal(parseAutomatedAuthor('bot', { kind: 'automated_message', author_label: '   ' }), null);
  assert.equal(parseAutomatedAuthor('bot', null), null);
  assert.equal(parseAutomatedAuthor('bot', ['x']), null);
});

test('transcript: the reminder is its own group labelled «Recordatorio automático», the bot reply after it says «Bot»', async () => {
  const at = (m: number) => new Date(Date.UTC(2026, 10, 16, 15, m)).toISOString();
  const msg = (id: string, sender: 'user' | 'bot', text: string, m: number, authorLabel: string | null = null) => ({
    id, sender, text, authorLabel, agentName: null, contentType: 'text', status: sender === 'bot' ? 'sent' : 'received',
    failureCode: null, failureDetail: null, occurredAt: at(m), payload: null,
  });
  const host = await d.render(
    MessageTranscript({
      now: new Date(Date.UTC(2026, 10, 16, 16, 0)),
      messages: [
        msg('m1', 'bot', 'Hola María, te recordamos tu cita de Corte hoy a las 3:00 p. m.', 0, 'Recordatorio automático'),
        msg('m2', 'bot', '¡Gracias, María! Te esperamos a las 3:00 p. m.', 1),
      ],
    }),
  );
  const text = host.textContent ?? '';
  assert.ok(text.includes('Recordatorio automático'), text);
  assert.ok(text.indexOf('Recordatorio automático') < text.indexOf('Hola María'));
  assert.ok(text.indexOf('Bot') > text.indexOf('Hola María'), 'the bot reply (1 min later) is a separate group with its own author');
});
