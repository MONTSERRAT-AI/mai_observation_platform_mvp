import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { dom } from './support/dom.js';
import type { MaiFeed } from '../../src/db/repositories/maiTasks.js';

const { h, render, cleanup, click, getButton, flush, stubFetch, calls, act } = await dom();
const { MaiAssistant } = await import('../../web/components/inbox/MaiAssistant.js');
afterEach(cleanup);

const clientId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const taskId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const feed = (): MaiFeed => ({
  conversations: [{ id: taskId, kind: 'conversation', title: 'Test client', detail: 'Necesita una persona', href: `/clients/${clientId}/inbox?c=${taskId}&tab=pending`, snoozedUntil: null }],
  sendProblems: [{ id: 'send', kind: 'send_problem', title: 'Test client', detail: 'Puede haber llegado. Revísalo antes de volver a escribir para no duplicarlo.', href: `/clients/${clientId}/inbox?c=${taskId}&message=send`, snoozedUntil: null, sendState: 'unknown' }],
  appointments: [], total: 2, pendingConversations: 1, asOf: new Date().toISOString(),
});

test('MAI navigation and snooze preserve the total; uncertain sends have no resend or snooze action', async () => {
  let current = feed();
  stubFetch(({ method }) => {
    if (method === 'POST') current = { ...current, conversations: current.conversations.map((t) => ({ ...t, snoozedUntil: new Date(Date.now() + 3_600_000).toISOString() })) };
    return { body: current };
  });
  const followed: string[] = [];
  const host = await render(h(MaiAssistant, { clientId, onNavigate: (href: string) => followed.push(href) }));
  await flush();
  const trigger = getButton('MAI. 2 pendientes', host);
  await click(trigger);
  assert.equal(document.activeElement, getButton('Cerrar MAI', host));
  assert.ok(host.querySelector('[role="dialog"]'));
  assert.match(host.textContent ?? '', /No pudimos confirmar el envío/);
  assert.equal(host.querySelectorAll('.mai-snooze').length, 1);
  assert.ok(!Array.from(host.querySelectorAll('button')).some((b) => /reenviar|resolver/i.test(b.textContent ?? '')));
  await click(getButton('Posponer 1 h', host));
  assert.equal(trigger.getAttribute('aria-label'), 'MAI. 2 pendientes. Cerrar bandeja');
  assert.match(host.textContent ?? '', /Pospuesto 1 h · sigue en el contador/);
  assert.deepEqual(calls.filter((c) => c.method === 'POST').map((c) => c.body), [{ kind: 'conversation', taskId }]);
  await click(getButton('Revisar mensaje', host));
  assert.deepEqual(followed, [current.sendProblems[0].href]);
  assert.equal(host.querySelector('[role="dialog"]'), null);
  assert.match(trigger.getAttribute('aria-label') ?? '', /2 pendientes/);
});

test('MAI separates loading/error/empty, retains stale counts, and recovers on retry', async () => {
  let failure = true;
  let current = feed();
  stubFetch(() => failure ? { status: 503 } : { body: current });
  const host = await render(h(MaiAssistant, { clientId }));
  await flush();
  await click(getButton('MAI.', host));
  assert.match(host.textContent ?? '', /No podemos saber si hay pendientes/);
  assert.doesNotMatch(host.textContent ?? '', /Sin pendientes/);
  failure = false;
  await click(getButton('Reintentar', host));
  assert.match(getButton('MAI.', host).getAttribute('aria-label') ?? '', /2 pendientes/);
  failure = true;
  await act(async () => window.dispatchEvent(new Event('online')));
  await flush();
  assert.match(host.textContent ?? '', /Sigues viendo los últimos datos/);
  assert.match(getButton('MAI.', host).getAttribute('aria-label') ?? '', /2 pendientes, últimos datos disponibles/);
  failure = false;
  current = { conversations: [], sendProblems: [], appointments: [], total: 0, pendingConversations: 0, asOf: new Date().toISOString() };
  await click(getButton('Reintentar', host));
  assert.match(host.textContent ?? '', /Sin pendientes/);
  assert.doesNotMatch(host.textContent ?? '', /No pudimos actualizar/);
});

test('MAI hides for the template selector and mobile message focus; Escape restores trigger focus', async () => {
  stubFetch(() => ({ body: feed() }));
  const composer = document.createElement('div'); composer.dataset.maiComposer = '';
  const textarea = document.createElement('textarea'); textarea.value = 'Do not erase this draft'; composer.append(textarea); document.body.append(composer);
  const host = await render(h(MaiAssistant, { clientId, conversationOpen: true }));
  await flush();
  await click(getButton('MAI.', host));
  await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
  assert.equal(host.querySelector('[role="dialog"]'), null);
  assert.equal(document.activeElement, getButton('MAI.', host));
  await act(async () => document.dispatchEvent(new CustomEvent('mai:template-selector', { detail: { open: true } })));
  assert.equal(host.querySelector<HTMLElement>('.mai-assistant')?.hidden, true);
  await act(async () => document.dispatchEvent(new CustomEvent('mai:quick-replies', { detail: { open: true } })));
  await act(async () => document.dispatchEvent(new CustomEvent('mai:quick-replies', { detail: { open: false } })));
  assert.equal(host.querySelector<HTMLElement>('.mai-assistant')?.hidden, true, 'closing quick replies never reveals MAI under an open template selector');
  await act(async () => document.dispatchEvent(new CustomEvent('mai:quick-replies', { detail: { open: true } })));
  await act(async () => document.dispatchEvent(new CustomEvent('mai:template-selector', { detail: { open: false } })));
  assert.equal(host.querySelector<HTMLElement>('.mai-assistant')?.hidden, true, 'the quick reply menu independently keeps MAI hidden');
  await act(async () => document.dispatchEvent(new CustomEvent('mai:quick-replies', { detail: { open: false } })));
  assert.equal(host.querySelector<HTMLElement>('.mai-assistant')?.hidden, false);
  const previous = window.innerWidth;
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 360 });
  await act(async () => textarea.focus());
  assert.equal(host.querySelector<HTMLElement>('.mai-assistant')?.hidden, true);
  assert.equal(textarea.value, 'Do not erase this draft');
  await act(async () => textarea.blur());
  assert.equal(host.querySelector<HTMLElement>('.mai-assistant')?.hidden, false);
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: previous });
});

test('MAI does not render a false empty state while the first request is loading', async () => {
  let finish!: (response: Response) => void;
  globalThis.fetch = () => new Promise<Response>((resolve) => { finish = resolve; });
  const host = await render(h(MaiAssistant, { clientId }));
  await click(getButton('MAI.', host));
  assert.match(host.textContent ?? '', /Cargando pendientes/);
  assert.doesNotMatch(host.textContent ?? '', /Sin pendientes/);
  await act(async () => finish(Response.json(feed())));
  await flush();
});

test('MAI reserves the real thread header and composer bounds, including replacement after switching conversations', async () => {
  stubFetch(() => ({ body: feed() }));
  const rect = (top: number, bottom: number) => ({ top, bottom, left: 0, right: 800, width: 800, height: bottom - top, x: 0, y: top, toJSON() {} });
  const header = document.createElement('header'); header.dataset.ibThreadHead = '';
  header.getBoundingClientRect = () => rect(40, 150);
  const composer = document.createElement('div'); composer.dataset.maiComposer = '';
  composer.getBoundingClientRect = () => rect(window.innerHeight - 150, window.innerHeight);
  document.body.append(header, composer);
  const host = await render(h(MaiAssistant, { clientId, conversationOpen: true }));
  await flush();
  const widget = host.querySelector<HTMLElement>('.mai-assistant')!;
  assert.equal(widget.style.getPropertyValue('--mai-top'), '158px');
  assert.equal(widget.style.getPropertyValue('--mai-bottom'), '162px');
  await click(getButton('MAI.', host));
  assert.doesNotMatch(host.textContent ?? '', /sigue atendiendo las demás/);
  assert.match(host.querySelector('style')?.textContent ?? '', /max-height:calc\(100dvh - var\(--mai-bottom\) - 60px - var\(--mai-top\)\)/);
  const replacement = document.createElement('header'); replacement.dataset.ibThreadHead = '';
  replacement.getBoundingClientRect = () => rect(40, 190);
  await act(async () => header.replaceWith(replacement));
  await flush();
  assert.equal(widget.style.getPropertyValue('--mai-top'), '198px');
});
