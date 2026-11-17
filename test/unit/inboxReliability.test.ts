import { strict as assert } from 'node:assert';
import { test, afterEach, after } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { dom } from './support/dom.js';
import { bundleInbox } from '../ui/inbox/build.mjs';
import { grid, thread, conversations } from '../ui/inbox/fixtures.js';
import { replyWithDeadline } from '../../web/lib/inboxDrafts.js';

const d = await dom();
// A temporary bundle replaces only Next routing and live server actions. Production UI stays real.
const temp = await mkdtemp(join(tmpdir(), 'inbox-tests-'));
const output = join(temp, 'inbox.cjs');
await bundleInbox({ outfile: output });
// React is external to share the DOM harness's single instance.
const req = createRequire(new URL('../../web/package.json', import.meta.url));
const { readFile, writeFile } = await import('node:fs/promises');
let source = await readFile(output, 'utf8');
source = source.replace(/require\("(react(?:\/[^" ]+)?)"\)/g, (_, id) => `require(${JSON.stringify(req.resolve(id))})`);
await writeFile(output, source);
const ui = createRequire(import.meta.url)(output);
const globals = globalThis as any;
afterEach(async () => { await d.cleanup(); delete globals.__inboxQA; });
after(async () => { await d.cleanup(); await rm(temp, { recursive: true, force: true }); });
let seq = 0;
const composer = (send: (text: string) => Promise<any>, id = `conversation-${seq++}`, clientId = 'test-client') =>
  d.render(d.h(ui.Composer, { clientId, conversationId: id, mode: 'human', onSend: send }));
const editor = (host: HTMLElement) => host.querySelector('textarea')!;

test('rejected reply survives, recovery appends without overwriting later writing; one explicit send', async () => {
  let finish!: (r: unknown) => void;
  const sent: string[] = [];
  const host = await composer(text => { sent.push(text); return new Promise(r => { finish = r; }); });
  await d.type(editor(host), 'Respuesta original');
  await d.click(d.getButton('Enviar mensaje', host));
  await d.type(editor(host), 'Borrador más reciente');
  assert.equal(d.getButton('Enviar mensaje', host).disabled, true);
  await d.act(() => finish({ kind: 'rejected', error: 'Envío desactivado' }));
  await d.click(d.getButton('Añadir al borrador', host));
  assert.equal(editor(host).value, 'Borrador más reciente\n\nRespuesta original');
  assert.deepEqual(sent, ['Respuesta original']);
});

test('late rejection after switching keeps attempts and drafts isolated by conversation and client', async () => {
  let finish!: (r: unknown) => void;
  const id = `switch-${seq++}`;
  const host = await composer(() => new Promise(r => { finish = r; }), id);
  await d.type(editor(host), 'Primera conversación');
  await d.click(d.getButton('Enviar mensaje', host));
  await d.cleanup();
  const other = await composer(async () => ({ kind: 'saved' }), `${id}-other`);
  await d.type(editor(other), 'Otra conversación');
  await d.act(() => finish({ kind: 'rejected', error: 'Volvió al asistente' }));
  assert.equal(editor(other).value, 'Otra conversación');
  assert.ok(!d.textOf(other).includes('Primera conversación'));
  await d.cleanup();
  const back = await composer(async () => ({ kind: 'saved' }), id);
  await d.click(d.getButton('Recuperar texto', back));
  assert.equal(editor(back).value, 'Primera conversación');
  await d.cleanup();
  const differentClient = await composer(async () => ({ kind: 'saved' }), id, 'other-client');
  assert.equal(editor(differentClient).value, '');
});

test('unknown result remains copyable after remount, with no recovery/resend button or automatic send', async () => {
  const id = `unknown-${seq++}`;
  let calls = 0;
  const send = async () => { calls++; throw new Error('network'); };
  let host = await composer(send, id);
  await d.type(editor(host), 'No sabemos si llegó');
  await d.click(d.getButton('Enviar mensaje', host));
  await d.cleanup();
  host = await composer(send, id);
  assert.match(d.textOf(host), /No pudimos confirmar el envío/);
  assert.equal(d.findButton('Recuperar texto', host), null);
  await d.click(d.getButton('Copiar texto', host));
  assert.equal(d.copied.at(-1), 'No sabemos si llegó');
  assert.equal(calls, 1);
});

test('saved outcome clears only its attempt and keeps newer text; existing draft key still works', async () => {
  let finish!: (r: unknown) => void;
  const id = `saved-${seq++}`;
  window.sessionStorage.setItem(`inbox-draft:test-client:${id}`, 'Borrador existente');
  const host = await composer(() => new Promise(r => { finish = r; }), id);
  assert.equal(editor(host).value, 'Borrador existente');
  await d.click(d.getButton('Enviar mensaje', host));
  await d.type(editor(host), 'Texto siguiente');
  await d.act(() => finish({ kind: 'saved' }));
  assert.equal(editor(host).value, 'Texto siguiente');
  assert.equal(host.querySelector('[aria-label="Respuestas recuperables"]'), null);
});

test('a stalled request is bounded; it is never restarted and late rejection is handled', async () => {
  let reject!: (reason: Error) => void;
  const promise = new Promise((_resolve, r) => { reject = r; });
  await assert.rejects(replyWithDeadline(promise, 5), /reply_result_unknown/);
  reject(new Error('late network failure'));
  await d.flush();
});

const workspace = (initial = grid) => d.render(d.h(ui.ClientInboxWorkspace, {
  clientId: 'test', initial, scope: 'test-flow', workflowHandoffActive: true,
  viewerUserId: 'reception', viewerName: 'Recepción', viewerIsFullAccess: false, workflows: null,
}));
test('Miguel from Pendientes shows matches elsewhere; all-results keeps search and workflow scope', async () => {
  const host = await workspace();
  await d.type(host.querySelector('input[type="search"]'), 'Miguel');
  assert.match(d.textOf(host), /Sin coincidencias en Pendientes/);
  assert.match(d.textOf(host), /Hay 1 resultado en otras pestañas/);
  assert.ok(!d.textOf(host).includes('Estás al día'));
  await d.click(d.getButton('Ver resultados en todas', host));
  assert.equal((host.querySelector('input') as HTMLInputElement).value, 'Miguel');
  assert.match(host.querySelector('[data-ib-row]')!.getAttribute('href')!, /workflow=test-flow/);
  assert.match(d.textOf(host.querySelector('[data-ib-row]')), /Miguel/);
});
test('empty inbox, global search miss, empty tab and actual zero pending stay distinct', async () => {
  let host = await workspace({ ...grid, conversations: [] });
  assert.match(d.textOf(host), /Todavía no hay conversaciones/);
  await d.cleanup();
  host = await workspace();
  await d.type(host.querySelector('input'), 'No existe');
  assert.match(d.textOf(host), /Sin resultados para/);
  assert.ok(!d.textOf(host).includes('Estás al día'));
  await d.cleanup();
  host = await workspace({ ...grid, conversations: [conversations[2]] });
  assert.match(d.textOf(host), /Estás al día/);
  await d.click(d.getButton('En atención', host));
  assert.match(d.textOf(host), /Nada en esta pestaña/);
});
test('restored visual filters keep accessible names, counts and selection; search names its scope', async () => {
  const host = await workspace();
  for (const label of ['Pendientes', 'En atención', 'Asistente', 'Todas']) {
    const button = d.getButton(label, host);
    if (label === 'Pendientes') assert.match(d.textOf(button), /Escalado/);
    else if (label === 'Todas') assert.match(d.textOf(button), /Todas/);
    else assert.ok(button.querySelector('svg'), 'the restored person/bot controls keep their icons');
    assert.match(button.getAttribute('aria-label')!, /, \d/);
    assert.ok(button.classList.contains('u-focus'));
    assert.equal(button.getAttribute('aria-pressed'), label === 'Pendientes' ? 'true' : 'false');
  }
  const search = host.querySelector('input')!;
  assert.equal(search.placeholder, 'Buscar contacto o último mensaje');
  assert.match(document.getElementById(search.getAttribute('aria-describedby')!)!.textContent!, /No busca en todo el historial/);
});

test('thread refresh failure keeps messages/draft, one persistent warning, retry clears warning', async () => {
  let fails = true;
  globals.__inboxQA = { send: async () => { throw new Error('network'); } };
  globals.fetch = async () => fails ? new Response('{}', { status: 503 }) : new Response(JSON.stringify(thread));
  const timers: Array<() => void> = [];
  const interval = globalThis.setInterval;
  globalThis.setInterval = ((callback: () => void) => { timers.push(callback); return 123; }) as any;
  let host!: HTMLElement;
  try { host = await d.render(d.h(ui.InboxThread, { clientId: 'test', initial: thread, viewerUserId: 'reception', viewerName: 'Recepción', viewerIsFullAccess: false })); }
  finally { globalThis.setInterval = interval; }
  await d.type(editor(host), 'Conservar borrador');
  // hidden happy-dom documents don't schedule polling; trigger visibility like a returning tab.
  if (timers.length) await d.act(() => timers[0]());
  else {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    await d.act(() => document.dispatchEvent(new Event('visibilitychange')));
  }
  await d.flush();
  assert.match(d.textOf(host), /La información puede estar desactualizada/);
  assert.equal(editor(host).value, 'Conservar borrador');
  assert.match(d.textOf(host), /Hola, ¿puedo consultar un horario/);
  await d.click(d.getButton('Reintentar', host));
  assert.equal(d.textOf(host).match(/La información puede estar desactualizada/g)?.length, 1);
  fails = false;
  await d.click(d.getButton('Reintentar', host));
  assert.ok(!d.textOf(host).includes('La información puede estar desactualizada'));
  assert.equal(editor(host).value, 'Conservar borrador');
});

test('network rejection in real thread removes optimistic sending; server-persisted failures use existing message id retry', async () => {
  const sent: unknown[][] = [], retried: unknown[][] = [];
  const failed = { ...thread.messages[0], id: 'persisted-failed', sender: 'human_agent', text: 'Respuesta guardada', status: 'failed' };
  globals.__inboxQA = { send: async (...args: unknown[]) => { sent.push(args); throw new Error('offline'); }, retry: async (...args: unknown[]) => { retried.push(args); throw new Error('offline'); } };
  globals.fetch = async () => new Response(JSON.stringify({ ...thread, messages: [...thread.messages, failed] }));
  const host = await d.render(d.h(ui.InboxThread, { clientId: 'test', initial: { ...thread, messages: [...thread.messages, failed] }, viewerUserId: 'reception', viewerName: 'Recepción', viewerIsFullAccess: false }));
  await d.type(editor(host), 'No duplicar');
  await d.click(d.getButton('Enviar mensaje', host));
  assert.ok(!d.textOf(host).includes('Enviando'));
  assert.match(d.textOf(host), /No pudimos confirmar el envío/);
  assert.equal(sent.length, 1);
  await d.click(d.getButton('Reintentar', host));
  assert.equal(retried[0][2], 'persisted-failed');
  assert.ok(!d.textOf(host).includes('Enviando'));
});

test('reload with an unfinished local attempt is unknown, never automatically resent', async () => {
  const id = `reload-${seq++}`;
  window.sessionStorage.setItem(`inbox-draft:test-client:${id}:recovery`, JSON.stringify([{ id: 'old-attempt', text: 'Respuesta antes de recargar', state: 'sending' }]));
  let calls = 0;
  const host = await composer(async () => { calls++; return { kind: 'saved' }; }, id);
  assert.match(d.textOf(host), /No pudimos confirmar el envío/);
  assert.equal(d.findButton('Recuperar texto', host), null);
  assert.equal(calls, 0);
});
test('persisted sending rows cannot leave the thread saying Enviando indefinitely, even offline', async () => {
  const stranded = { ...thread.messages[0], id: 'stranded', sender: 'human_agent', status: 'sending', occurredAt: new Date(Date.now() - 30_000).toISOString() };
  globals.fetch = async () => { throw new Error('offline'); };
  const host = await d.render(d.h(ui.InboxThread, { clientId: 'test', initial: { ...thread, messages: [stranded] }, viewerUserId: 'reception', viewerName: 'Recepción', viewerIsFullAccess: false }));
  await d.flush();
  assert.ok(!d.textOf(host).includes('Enviando'));
  assert.match(d.textOf(host), /Envío sin confirmar/);
  assert.equal(d.findButton('Reintentar', host), null);
});

test('keyboard: desktop Enter sends once, Shift+Enter and touch-phone Enter do not send', async () => {
  const sent: string[] = [];
  const host = await composer(async text => { sent.push(text); return { kind: 'saved' }; });
  await d.type(editor(host), 'Respuesta por teclado');
  const original = window.matchMedia;
  try {
    window.matchMedia = (() => ({ matches: true })) as any;
    await d.act(async () => { editor(host).dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })); });
    assert.deepEqual(sent, []);
    window.matchMedia = (() => ({ matches: false })) as any;
    await d.act(async () => { editor(host).dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true, cancelable: true })); });
    assert.deepEqual(sent, []);
    await d.act(async () => { editor(host).dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })); });
    assert.deepEqual(sent, ['Respuesta por teclado']);
  } finally { window.matchMedia = original; }
});

test('original filter row switches states with one selection and capped visible counts', async () => {
  function Filters() {
    const [tab, setTab] = d.React.useState('pending');
    return d.h(ui.InboxTabs, { tab, counts: { pending: 1234, human: 456, bot: 789, all: 2479 }, onChange: setTab });
  }
  const host = await d.render(d.h(Filters));
  const pending = d.getButton('Pendientes', host);
  assert.equal(pending.getAttribute('aria-label'), 'Escalado: Pendientes, 1234');
  assert.match(d.textOf(pending), /99\+/);
  assert.equal(pending.querySelector('svg')?.getAttribute('aria-hidden'), 'true');
  for (const label of ['En atención', 'Asistente', 'Todas', 'Pendientes']) {
    const button = d.getButton(label, host);
    await d.click(button);
    assert.equal(button.getAttribute('aria-pressed'), 'true');
    assert.equal(host.querySelectorAll('[aria-pressed="true"]').length, 1);
  }
});
