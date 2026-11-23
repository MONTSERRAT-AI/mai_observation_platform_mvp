import { strict as assert } from 'node:assert';
import { test, after, afterEach } from 'node:test';
import { dom } from './support/dom.js';
import type { InboxMessageView } from '../../web/lib/inboxView.js';

/**
 * wa-2 — the WhatsApp template bubble in happy-dom: the component's variants (header / no header,
 * buttons / no buttons, media, long body, compact), and the Inbox transcript drawing a reminder with
 * it while plain messages stay exactly as before (time, «Recordatorio automático», status lines).
 */
const d = await dom();
const { WhatsAppTemplateBubble } = await import('../../web/components/whatsapp/WhatsAppTemplateBubble.js');
const { MessageTranscript } = await import('../../web/components/MessageTranscript.js');
after(() => d.cleanup());
afterEach(() => d.cleanup());

const q = (sel: string, root: ParentNode = document) => root.querySelector<HTMLElement>(sel);

test('bubble: header, body, footer and buttons (spans, in order, not clickable)', async () => {
  await d.render(d.h(WhatsAppTemplateBubble, { header: 'Recordatorio de tu cita', body: 'Hola María', footer: 'Gallery', buttons: ['Confirmo', 'Necesito cambiarla'] }));
  assert.equal(d.textOf(q('[data-testid="wa-preview-header"]')), 'Recordatorio de tu cita');
  assert.equal(d.textOf(q('[data-testid="wa-preview-text"]')), 'Hola María');
  assert.equal(d.textOf(q('[data-testid="wa-preview-footer"]')), 'Gallery');
  const buttons = Array.from(q('[data-testid="wa-preview-buttons"]')!.children).map((b) => [b.tagName, d.textOf(b)]);
  assert.deepEqual(buttons, [['SPAN', 'Confirmo'], ['SPAN', 'Necesito cambiarla']]);
  assert.equal(d.all('button').length, 0, 'visual only');
});

test('bubble: no header, no buttons → neither is drawn; a media header is a placeholder', async () => {
  await d.render(d.h(WhatsAppTemplateBubble, { body: 'Solo cuerpo' }));
  assert.equal(q('[data-testid="wa-preview-header"]'), null);
  assert.equal(q('[data-testid="wa-preview-buttons"]'), null);
  assert.equal(q('[data-testid="wa-preview-footer"]'), null);
  await d.cleanup();
  await d.render(d.h(WhatsAppTemplateBubble, { media: 'IMAGE', body: 'Mira' }));
  assert.equal(d.textOf(q('[data-testid="wa-preview-media"]')), 'Imagen');
});

test('bubble: a long body wraps (pre-wrap + break anywhere), never scrolls sideways; {{n}} filled from examples', async () => {
  const long = `${'palabra '.repeat(200)}https://example.com/${'x'.repeat(300)}`;
  await d.render(d.h(WhatsAppTemplateBubble, { body: long, buttons: ['Ok'] }));
  const p = q('[data-testid="wa-preview-text"]')!;
  assert.match(p.className, /whitespace-pre-wrap/);
  assert.match(p.className, /overflow-wrap:anywhere/);
  assert.ok(!/overflow-x-(auto|scroll)/.test(document.body.innerHTML), 'no horizontal scroller');
  assert.match(q('[data-testid="wa-bubble"]')!.className, /min-w-0/);
  await d.cleanup();
  await d.render(d.h(WhatsAppTemplateBubble, { header: 'Hola {{1}}', body: 'Cita a las {{2}}', examples: { 1: 'Juan', 2: '3:30 p.m.' } }));
  assert.equal(d.textOf(q('[data-testid="wa-preview-header"]')), 'Hola Juan');
  assert.equal(d.textOf(q('[data-testid="wa-preview-text"]')), 'Cita a las 3:30 p.m.');
});

test('bubble: compact (grid card) is smaller and clamps a long body; both themes share the same classes', async () => {
  await d.render(d.h(WhatsAppTemplateBubble, { compact: true, body: 'x', buttons: ['A'] }));
  assert.match(q('[data-testid="wa-preview-text"]')!.className, /line-clamp-6/);
  const light = document.body.innerHTML;
  await d.cleanup();
  document.documentElement.setAttribute('data-theme', 'dark');
  await d.render(d.h(WhatsAppTemplateBubble, { compact: true, body: 'x', buttons: ['A'] }));
  assert.equal(document.body.innerHTML, light, 'theme comes from the tokens, not from the markup');
  document.documentElement.removeAttribute('data-theme');
});

// ── Inbox transcript ─────────────────────────────────────────────────────────

const NOW = new Date(Date.UTC(2025, 10, 24, 20, 0));
const base = (o: Partial<InboxMessageView>): InboxMessageView => ({
  id: 'm', sender: 'bot', agentName: null, text: 't', contentType: 'text', status: 'sent', failureCode: null, failureDetail: null,
  occurredAt: new Date(Date.UTC(2025, 10, 24, 19, 30)).toISOString(), payload: null, ...o,
});

test('Inbox: a reminder with a recovered template renders as the bubble; author, time and status unchanged', async () => {
  const reminder = base({
    id: 'r1', authorLabel: 'Recordatorio automático', text: 'Recordatorio de tu cita\nHola María, tu cita es a las 3:30 p.m.',
    template: { header: 'Recordatorio de tu cita', media: null, body: 'Hola María, tu cita es a las 3:30 p.m.', footer: null, buttons: ['Confirmo', 'Necesito cambiarla'] },
  });
  await d.render(d.h(MessageTranscript, { messages: [reminder], now: NOW }));
  assert.match(d.textOf(document.body), /Recordatorio automático/);
  const bubble = q('[data-testid="wa-bubble"]')!;
  assert.ok(bubble, 'drawn with the template bubble');
  assert.equal(d.textOf(q('[data-testid="wa-preview-header"]', bubble)), 'Recordatorio de tu cita');
  assert.equal(d.textOf(q('[data-testid="wa-preview-text"]', bubble)), 'Hola María, tu cita es a las 3:30 p.m.');
  assert.deepEqual(Array.from(q('[data-testid="wa-preview-buttons"]', bubble)!.children).map((b) => d.textOf(b)), ['Confirmo', 'Necesito cambiarla']);
  assert.ok(q('[data-ib-time]', bubble), 'the time line stays inside the bubble');
  assert.ok(q('[data-sender="bot"][data-template]'), 'still marked as the bot side');
  assert.ok(!/Recordatorio de tu cita\s*Recordatorio de tu cita/.test(d.textOf(document.body)), 'the header is not repeated in the body');
});

test('Inbox: a reminder with no catalog match → its whole text in a body-only bubble (never hidden)', async () => {
  const text = 'Recordatorio de tu cita\nHola María';
  await d.render(d.h(MessageTranscript, { messages: [base({ id: 'r2', authorLabel: 'Recordatorio automático', text, template: { header: null, media: null, body: text, footer: null, buttons: [] } })], now: NOW }));
  const bubble = q('[data-testid="wa-bubble"]')!;
  assert.equal(q('[data-testid="wa-preview-text"]', bubble)!.textContent, text);
  assert.equal(q('[data-testid="wa-preview-header"]', bubble), null);
  assert.equal(q('[data-testid="wa-preview-buttons"]', bubble), null);
});

test('Inbox: plain messages (customer, bot, agent, an old payload without `template`) render exactly as before', async () => {
  const msgs = [
    base({ id: 'u', sender: 'user', text: 'Hola', status: 'received' }),
    base({ id: 'b', sender: 'bot', text: 'Respuesta del bot' }),
    base({ id: 'a', sender: 'human_agent', agentName: 'Laura Pérez', text: 'Te escribo yo' }),
    base({ id: 'o', sender: 'bot', text: 'Mensaje viejo sin el campo template' }),
  ];
  delete (msgs[3] as Partial<InboxMessageView>).template;
  await d.render(d.h(MessageTranscript, { messages: msgs, now: NOW }));
  assert.equal(q('[data-testid="wa-bubble"]'), null, 'no template bubble for normal messages');
  assert.equal(d.all('[data-sender]').length, 4);
  assert.match(d.textOf(document.body), /Respuesta del bot/);
  assert.match(d.textOf(document.body), /Bot/);
});

test('Inbox: a failed #88 template send keeps its status line and the «Plantilla · …» label', async () => {
  const m = base({
    id: 'f', sender: 'human_agent', agentName: 'Laura', status: 'failed', failureCode: 'TEMPLATE_DELIVERY_UNKNOWN', failureDetail: 'No se confirmó el envío.',
    officialTemplate: { id: '55', name: 'aviso_cita', language: 'es', accountId: 'acc' }, text: 'Hola',
    template: { header: null, media: null, body: 'Hola', footer: null, buttons: ['Ver cita'] },
  });
  await d.render(d.h(MessageTranscript, { messages: [m], now: NOW, onRetry: () => {} }));
  assert.match(d.textOf(document.body), /Plantilla · Aviso cita/);
  assert.match(d.textOf(document.body), /No pudimos confirmar el envío\./);
  assert.equal(d.findButton('Reintentar'), null, 'a template is never retried from the thread (as before)');
  assert.ok(q('[data-failed][data-template]'));
});
