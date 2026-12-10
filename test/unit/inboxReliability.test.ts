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

test('native return control requires explicit capability, keeps draft and explains next-message behavior',async()=>{
  const initial={...thread,header:{...thread.header,id:`native-pilot-${seq++}`,mode:'human',assignedAgentUserId:'reception',channelAccount:{...thread.header.channelAccount,transport:'meta',assistantAvailable:false}}};
  globals.fetch=async()=>new Response(JSON.stringify(initial));
  let host=await d.render(d.h(ui.InboxThread,{clientId:'test',initial,viewerUserId:'reception',viewerName:'Recepción',viewerIsFullAccess:false}));
  assert.equal(d.findButton('Devolver al asistente',host),null);assert.equal(d.findButton('Devolver al bot',host),null);
  await d.cleanup();initial.header.channelAccount.assistantAvailable=true;
  host=await d.render(d.h(ui.InboxThread,{clientId:'test',initial,viewerUserId:'reception',viewerName:'Recepción',viewerIsFullAccess:false}));
  // ux-3: your own return goes straight through; the toast names the assistant, the live region
  // says it answers the next message, and the draft stays in the store for the next take.
  globals.__inboxQA={return:async()=>{initial.header.mode='bot';initial.header.assignedAgentUserId=null;return{ok:true,header:{...initial.header}};}};
  await d.type(editor(host),'Borrador conservado');await d.click(d.getButton('Devolver al asistente',host));await d.flush();
  assert.equal(document.querySelector('[role="alertdialog"]'),null);
  assert.match(d.textOf(host.querySelector('[data-ib-return-toast]')),/El asistente volvió a atender/);
  assert.match(d.textOf(host.querySelector('[aria-live="polite"]')),/próximo mensaje/);
  initial.header.mode='human';initial.header.assignedAgentUserId='reception';
  await d.cleanup();initial.header.mode='bot';initial.header.channelAccount.assistantAvailable=false;
  host=await d.render(d.h(ui.InboxThread,{clientId:'test',initial,viewerUserId:'reception',viewerName:'Recepción',viewerIsFullAccess:false}));
  assert.match(d.textOf(host),/Asistente no disponible/);assert.ok(d.getButton('Tomar conversación',host));
});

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
test('Miguel from Escaladas shows matches elsewhere; all-results keeps search and workflow scope', async () => {
  const host = await workspace();
  await d.type(host.querySelector('input[type="search"]'), 'Miguel');
  assert.match(d.textOf(host), /Sin coincidencias en Escaladas/);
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
  await d.click(d.getButton('Con persona', host));
  assert.match(d.textOf(host), /Nada en esta pestaña/);
});
test('restored visual filters keep accessible names, counts and selection; search names its scope', async () => {
  const host = await workspace();
  const segments = host.querySelector('[role="group"][aria-label="Filtrar conversaciones"]')!;
  for (const [name, word] of [['Escaladas', 'Escaladas'], ['Con persona', 'Persona'], ['Con bot', 'Bot'], ['Todas', 'Todas']]) {
    const button = d.getButton(name, segments);
    // ux-1 B: words, not bare icons — the visible text names the segment (ux-1b: the short word;
    // the accessible name keeps the full one).
    // Todas carries no number (it would only count the whole history).
    assert.match(d.textOf(button), name === 'Todas' ? /^Todas$/ : new RegExp(`^${word}\\s*\\d`));
    assert.equal(button.querySelector('svg'), null, 'no bare icon stands in for the word');
    if (name === 'Todas') assert.equal(button.getAttribute('aria-label'), 'Todas');
    else assert.match(button.getAttribute('aria-label')!, new RegExp(`^${name}, \\d`));
    assert.match(button.className, /focus-visible:outline-focus-neutral/, 'keyboard-only neutral focus');
    assert.equal(button.getAttribute('aria-pressed'), name === 'Escaladas' ? 'true' : 'false');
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
  function ConnectedThread(){
    const [inboxStale,setInboxStale]=d.React.useState(true);
    return d.h(ui.InboxThread,{clientId:'test',initial:thread,viewerUserId:'reception',viewerName:'Recepción',viewerIsFullAccess:false,inboxStale,onRetryInbox:()=>setInboxStale(fails)});
  }
  try { host = await d.render(d.h(ConnectedThread)); }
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
  assert.match(d.textOf(host), /bandeja ni la conversación/);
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
  const pending = d.getButton('Escaladas', host);
  assert.equal(pending.getAttribute('aria-label'), 'Escaladas, 1234');
  assert.match(d.textOf(pending), /Escaladas\s*99\+/);
  for (const label of ['Con persona', 'Con bot', 'Todas', 'Escaladas']) {
    const button = d.getButton(label, host);
    await d.click(button);
    assert.equal(button.getAttribute('aria-pressed'), 'true');
    assert.equal(host.querySelectorAll('[aria-pressed="true"]').length, 1);
  }
});

test('quick reply inserts at the caret without losing current text or unresolved attempts; replacement cancel preserves draft', async () => {
  const id=`quick-${seq++}`, key=ui.draftKey('test-client',id);
  globals.__inboxQA={quickReplies:async()=>({ok:true,replies:[{id:'hello',title:'Saludo del equipo',body:'buen día'}],canManage:false})};
  const host=await composer(async()=>({kind:'saved'}),id);
  await d.type(editor(host),'Hola cliente');
  editor(host).setSelectionRange(4,4);
  await d.click(d.getButton(/^Respuestas rápidas$/,host));
  await d.click(d.getButton(/^Insertar$/,host));
  assert.equal(editor(host).value,'Hola buen día cliente');
  await d.click(d.getButton(/^Respuestas rápidas$/,host));
  await d.click(d.getButton('Reemplazar borrador',host));
  await d.click(d.getButton(/^Cancelar$/,host));
  assert.equal(editor(host).value,'Hola buen día cliente');
  const attempt=ui.beginReply(key);
  ui.finishReply(key,attempt.id,{kind:'unknown'});
  ui.updateReplyDraft(key,'Texto posterior');
  ui.insertQuickReply(key,'insertado',5);
  assert.equal(ui.readReplyDraft(key).text,'Texto insertado posterior');
  assert.equal(ui.readReplyDraft(key).replies[0].state,'unknown');
});

test('sent official template keeps WhatsApp closed and draft editable; cancelling template selector keeps the draft', async () => {
  const old=new Date(Date.now()-2*86400000).toISOString();
  const initial={...thread,header:{...thread.header,id:`window-${seq++}`,lastUserMessageAt:old},messages:[{...thread.messages[0],id:'official-sent',sender:'human_agent',status:'sent',officialTemplate:{id:'t',name:'recordatorio',language:'es',accountId:'test-wa-account'}}]};
  globals.fetch=async()=>new Response(JSON.stringify(initial));
  const host=await d.render(d.h(ui.InboxThread,{clientId:'test',initial,viewerUserId:'reception',viewerName:'Recepción',viewerIsFullAccess:false}));
  assert.match(d.textOf(host),/Plantilla enviada · esperando respuesta/);
  await d.type(editor(host),'Borrador mientras espero');
  assert.equal(d.getButton('Enviar mensaje',host).disabled,true);
  // Waiting for the reply, the pill offers «Otra plantilla» (the handoff copy) — same selector.
  await d.click(d.getButton(/^Otra plantilla$/,host));
  await d.click(d.getButton('Cerrar plantillas',host));
  assert.equal(editor(host).value,'Borrador mientras espero');
  assert.equal(d.getButton('Enviar mensaje',host).disabled,true);
});

test('a valid WhatsApp inbound opens free text while a disconnected account keeps history and blocks sending', async () => {
  const make=(state:string)=>({...thread,header:{...thread.header,id:`state-${seq++}`,channelAccount:{...thread.header.channelAccount,state}}});
  let initial=make('connected');
  globals.fetch=async()=>new Response(JSON.stringify(initial));
  let host=await d.render(d.h(ui.InboxThread,{clientId:'test',initial,viewerUserId:'reception',viewerName:null,viewerIsFullAccess:false}));
  await d.type(editor(host),'Puedo responder');
  assert.equal(d.getButton('Enviar mensaje',host).disabled,false);
  await d.cleanup();initial=make('disconnected');
  host=await d.render(d.h(ui.InboxThread,{clientId:'test',initial,viewerUserId:'reception',viewerName:null,viewerIsFullAccess:false}));
  assert.match(d.textOf(host),/Hola, ¿puedo consultar un horario/);
  await d.type(editor(host),'No perder este borrador');
  assert.equal(d.getButton('Enviar mensaje',host).disabled,true);
  assert.match(d.textOf(host),/no está conectada/);
});

test('Instagram does not inherit WhatsApp window and uncertain native/template sends have no retry button', async () => {
  const initial={...thread,header:{...thread.header,id:`ig-${seq++}`,lastUserMessageAt:null,channelAccount:{...thread.header.channelAccount,kind:'instagram',transport:'automation'}},messages:[{...thread.messages[0],sender:'human_agent',status:'failed',failureCode:'TEMPLATE_DELIVERY_UNKNOWN',officialTemplate:{id:'t',name:'aviso',language:'es',accountId:'test-wa-account'}}]};
  globals.fetch=async()=>new Response(JSON.stringify(initial));
  const host=await d.render(d.h(ui.InboxThread,{clientId:'test',initial,viewerUserId:'reception',viewerName:null,viewerIsFullAccess:false}));
  await d.type(editor(host),'Consulta de Instagram');
  assert.equal(d.getButton('Enviar mensaje',host).disabled,false);
  assert.equal(d.findButton('Reintentar',host),null);
  assert.doesNotMatch(d.textOf(host),/Ventana vencida/);
  assert.match(d.textOf(host),/No pudimos confirmar el envío/);
});

test('taking a native thread preserves authenticated account/window when an action returns a legacy-shaped header', async () => {
  const initial={...thread,header:{...thread.header,id:`take-window-${seq++}`,mode:'pending',lastUserMessageAt:new Date(Date.now()-2*86400000).toISOString()}};
  globals.fetch=()=>new Promise(()=>{});
  globals.__inboxQA={take:async()=>({ok:true,header:{...initial.header,mode:'human',channelAccount:undefined}})};
  const host=await d.render(d.h(ui.InboxThread,{clientId:'test',initial,viewerUserId:'reception',viewerName:null,viewerIsFullAccess:true}));
  await d.click(d.getButton('Tomar conversación',host));
  await d.click(d.getButton('Tomar conversación',document.querySelector('[role="alertdialog"]')!));
  await d.type(editor(host),'Mi borrador sigue bloqueado');
  assert.equal(d.getButton('Enviar mensaje',host).disabled,true);
  assert.match(d.textOf(host),/24 horas/);
  assert.equal(d.findButton('Devolver al bot',host),null,'there is no bot behind the native account');
});

test('view-only thread exposes reading/templates without take, return, retry or send mutations', async () => {
  const initial={...thread,header:{...thread.header,id:`readonly-${seq++}`,mode:'pending'},messages:[{...thread.messages[0],sender:'human_agent',status:'failed'}]};
  const host=await d.render(d.h(ui.InboxThread,{clientId:'test',initial,canReply:false,viewerUserId:'reception',viewerName:null,viewerIsFullAccess:false}));
  assert.equal(d.findButton('Tomar conversación',host),null);
  assert.equal(d.findButton('Devolver al bot',host),null);
  assert.equal(d.findButton('Reintentar',host),null);
  assert.equal(d.getButton('Enviar mensaje',host).disabled,true);
  assert.equal(editor(host).readOnly,true);
  assert.ok(d.getButton('Usar plantilla',host));
  assert.match(d.textOf(host),/permiso de consulta/);
});

test('closed WhatsApp window: centered pill offers a template, the bar hides its template icon, the draft stays', async () => {
  const initial={...thread,header:{...thread.header,id:`pill-${seq++}`,mode:'human',lastUserMessageAt:new Date(new Date(thread.asOf).getTime()-2*86400000).toISOString()}};
  globals.fetch=async()=>new Response(JSON.stringify(initial));
  const host=await d.render(d.h(ui.InboxThread,{clientId:'test',initial,viewerUserId:'reception',viewerName:null,viewerIsFullAccess:false}));
  const pill=host.querySelector('[data-ib-window-pill]')!;
  assert.match(d.textOf(pill),/Ventana de 24 h cerrada · retómala con una plantilla/);
  assert.match(d.textOf(pill),/24 horas/,'the policy reason stays readable');
  assert.equal(host.querySelectorAll('button[aria-label="Usar plantilla"]').length,0,'no template icon while closed');
  assert.ok(d.getButton(/^Usar plantilla$/,pill));
  assert.equal(editor(host).placeholder,'Escribe un borrador; se guarda');
  await d.type(editor(host),'Lo dejo listo');
  assert.equal(d.getButton('Enviar mensaje',host).disabled,true);
  assert.match(d.textOf(host.querySelector('[data-ib-thread-head]')),/Ventana de 24 h cerrada/);
});

test('open WhatsApp window: one bar with channel, quick replies and template icon; Instagram has no template', async () => {
  // The thread measures the window from its payload's asOf, not from the test clock.
  const initial={...thread,header:{...thread.header,id:`bar-${seq++}`,mode:'human',lastUserMessageAt:new Date(new Date(thread.asOf).getTime()-3600000).toISOString()}};
  globals.fetch=async()=>new Response(JSON.stringify(initial));
  let host=await d.render(d.h(ui.InboxThread,{clientId:'test',initial,viewerUserId:'reception',viewerName:null,viewerIsFullAccess:false}));
  assert.equal(!!host.querySelector('[data-ib-window-pill]'),false);
  assert.equal(editor(host).placeholder,'Responder por WhatsApp');
  assert.ok(host.querySelector('[data-ib-field] button[aria-label="Respuestas rápidas"]'));
  assert.ok(host.querySelector('[data-ib-field] button[aria-label="Usar plantilla"]'));
  assert.match(d.textOf(host.querySelector('[data-ib-channel-name]')),/^WhatsApp$/);
  await d.cleanup();
  const ig={...initial,header:{...initial.header,id:`bar-ig-${seq++}`,channelAccount:{...initial.header.channelAccount,kind:'instagram',transport:'automation'}}};
  globals.fetch=async()=>new Response(JSON.stringify(ig));
  host=await d.render(d.h(ui.InboxThread,{clientId:'test',initial:ig,viewerUserId:'reception',viewerName:null,viewerIsFullAccess:false}));
  assert.equal(editor(host).placeholder,'Responder por Instagram');
  assert.equal(d.findButton(/Usar plantilla/,host),null);
});

test('channel row: «Todos» plus one mark per channel; choosing one narrows the list and names it', async () => {
  const ig={...conversations[1],channelAccount:{...conversations[1].channelAccount!,accountId:'test-ig-account',kind:'instagram' as const,address:'@prueba'}};
  const data={...grid,conversations:[conversations[0],ig,conversations[2]]};
  globals.fetch=async()=>new Response(JSON.stringify(data));
  const host=await workspace(data);
  const head=host.querySelector('[data-ib-list-head]')!;
  const groups=[...head.querySelectorAll('[role="group"]')].map(g=>g.getAttribute('aria-label'));
  assert.ok(groups.includes('Filtrar por canal'),'the channel row is back');
  assert.equal(head.querySelector('select[aria-label="Filtrar por cuenta"]'),null);
  await d.click(d.getButton('Todas',head));
  assert.equal(host.querySelectorAll('[data-ib-row]').length,3);
  assert.ok([...host.querySelectorAll('[data-ib-row-channel]')].some(n=>/Instagram · @prueba/.test(d.textOf(n))));
  await d.click(head.querySelector<HTMLElement>('[data-ib-channels] button[aria-label^="Instagram"]')!);
  assert.equal(host.querySelectorAll('[data-ib-row]').length,1);
});
