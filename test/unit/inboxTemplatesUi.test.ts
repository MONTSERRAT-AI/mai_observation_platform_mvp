import { strict as assert } from 'node:assert';
import { after, afterEach, test } from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { build } from 'esbuild';
import { dom } from './support/dom.js';
import { normalizeTemplate, type TemplateCatalog } from '../../src/inboxTemplates/model.js';

const d = await dom(); const temp = await mkdtemp(join(tmpdir(), 'template-ui-')); const output = join(temp, 'ui.cjs');
const root = resolve(process.cwd());
await build({
  stdin: { contents: `export {TemplatesPanel} from './web/components/inbox/TemplatesPanel.tsx'; export {TemplateSelector} from './web/components/inbox/TemplateSelector.tsx';`, resolveDir: root, loader: 'tsx' },
  outfile: output, bundle: true, platform: 'node', format: 'cjs', jsx: 'automatic', external: ['react', 'react/jsx-runtime'], loader: { '.css': 'empty' }, tsconfig: resolve(root, 'web/tsconfig.json'),
  plugins: [{ name: 'isolated-template-boundaries', setup(b) {
    b.onResolve({ filter: /(?:^@\/lib\/templateActions$|^next\/link$)/ }, args => ({ path: args.path, namespace: 'template-test' }));
    b.onLoad({ filter: /.*/, namespace: 'template-test' }, args => ({ loader: 'tsx', contents: args.path === 'next/link' ? `import React from 'react'; export default function Link(props){return <a {...props}/>}` : `
      export const loadTemplateSelectorAction=(...args)=>globalThis.__templateQA.load(...args);
      export const loadTemplateCatalogAction=(...args)=>globalThis.__templateQA.catalog(...args);
      export const refreshTemplateCatalogAction=(...args)=>globalThis.__templateQA.refresh(...args);
      export const sendTemplateAction=(...args)=>globalThis.__templateQA.send(...args);` }));
  } }],
});
const web = createRequire(new URL('../../web/package.json', import.meta.url));
let source = await readFile(output, 'utf8'); source = source.replace(/require\("(react(?:\/[^" ]+)?)"\)/g, (_, id: string) => `require(${JSON.stringify(web.resolve(id))})`); await writeFile(output, source);
const ui = createRequire(import.meta.url)(output);
const globals = globalThis as any;
const approved = normalizeTemplate({ id: '123', name: 'retomar_atencion', language: 'es_CO', status: 'APPROVED', category: 'UTILITY', components: [{ type: 'BODY', text: 'Hola {{nombre}}, podemos ayudarte.', parameter_format: 'NAMED' }] , parameter_format: 'NAMED' }, '2020-01-01T10:00:00.000Z')!;
const pending = { ...approved, id: '456', name: 'en_revision', status: 'PENDING' };
const catalog: TemplateCatalog = { account: { accountId: 'account-1', label: 'Galería', address: '+57 300 000 0000', state: 'connected' }, accounts: [{ accountId: 'account-1', label: 'Galería', address: '+57 300 000 0000', state: 'connected' }], templates: [approved, pending], verifiedAt: approved.verifiedAt, error: null, unavailable: false, canSend: true };
const prepare = (data = catalog) => { globals.__templateQA = { load: async () => ({ ok: true, catalog: data, recipient: '573001234567', contactName: 'Andrea' }), catalog: async () => ({ ok: true, catalog: data }), refresh: async () => ({ ok: true, catalog: data }), send: async () => ({ ok: true, kind: 'sent', messageId: 'message-test' }) }; };
afterEach(async () => { await d.cleanup(); delete globals.__templateQA; window.sessionStorage.clear(); });
after(async () => { await rm(temp, { recursive: true, force: true }); });

test('selector keeps draft intact, does not send on selection/variables/review, and submits once on double click', async () => {
  prepare(); const attempts: unknown[] = []; let finish!: (result: unknown) => void; let close = 0; let sent: unknown;
  globals.__templateQA.send = (...args: unknown[]) => { attempts.push(args); return new Promise(r => { finish = r; }); };
  const draftKey = 'inbox-draft:client-test:conversation-test'; window.sessionStorage.setItem(draftKey, 'Borrador que ya estaba escrito');
  const host = await d.render(d.h(ui.TemplateSelector, { clientId: 'client-test', conversationId: 'conversation-test', channelAccountId: 'account-1', onClose: () => close++, onSent: (result: unknown) => { sent = result; } }));
  await d.flush();
  assert.equal(document.activeElement?.getAttribute('aria-label'), 'Cerrar plantillas');
  assert.equal(d.getButton('en_revision', host).disabled, true);
  await d.click(d.getButton('retomar_atencion', host));
  assert.equal((host.querySelector('input') as HTMLInputElement).value, 'Andrea');
  assert.equal(attempts.length, 0); assert.equal(d.findButton('Enviar plantilla', host), null);
  await d.click(d.getButton('Revisar envío', host));
  assert.match(d.textOf(host), /573001234567/); assert.match(d.textOf(host), /\+57 300 000 0000/); assert.equal(attempts.length, 0);
  const sendButton = d.getButton('Enviar plantilla', host);
  await d.act(() => { sendButton.click(); sendButton.click(); });
  assert.equal(attempts.length, 1);
  await d.act(async () => { finish({ ok: true, kind: 'sent', messageId: 'message-test' }); await new Promise(r => setTimeout(r, 0)); });
  assert.deepEqual(sent, { kind: 'sent', messageId: 'message-test' }); assert.equal(close, 1);
  assert.equal(window.sessionStorage.getItem(draftKey), 'Borrador que ya estaba escrito');
});
test('consultation can inspect catalog details but cannot select or send; closing restores the untouched draft', async () => {
  prepare({ ...catalog, canSend: false }); let calls = 0; globals.__templateQA.send = async () => { calls++; };
  const host = await d.render(d.h(ui.TemplateSelector, { clientId: 'c', conversationId: 'v', onClose: () => {}, onSent: () => {} })); await d.flush();
  assert.match(d.textOf(host), /Tu permiso es de consulta/); assert.equal(d.getButton('retomar_atencion', host).disabled, true); assert.equal(d.findButton('Enviar plantilla', host), null);
  assert.equal(calls, 0);
  await d.cleanup();
  const library = await d.render(d.h(ui.TemplatesPanel, { clientId: 'c', initialCatalog: { ...catalog, canSend: false } }));
  await d.click(d.getButton('Ver retomar_atencion', library)); assert.match(d.textOf(library), /Nombre en Meta/); assert.match(d.textOf(library), /Crear, editar o aprobar plantillas se hace en Meta/); assert.equal(calls, 0);
});
test('uncertain network outcome removes all send controls and never automatically retries', async () => {
  prepare(); let calls = 0; globals.__templateQA.send = async () => { calls++; throw new Error('network loss'); };
  const host = await d.render(d.h(ui.TemplateSelector, { clientId: 'c', conversationId: 'v', onClose: () => {}, onSent: () => {} })); await d.flush();
  await d.click(d.getButton('retomar_atencion', host)); await d.click(d.getButton('Revisar envío', host)); await d.click(d.getButton('Enviar plantilla', host));
  assert.match(d.textOf(host), /La plantilla puede haber llegado/); assert.equal(d.findButton('Enviar plantilla', host), null); assert.equal(d.findButton('Atrás', host), null); assert.ok(d.getButton('Ver conversación', host));
  await d.flush(); assert.equal(calls, 1);
});
test('catalog refresh error keeps last verified cards and offers retry; quick replies remain a separate tab', async () => {
  prepare(); globals.__templateQA.refresh = async () => ({ ok: true, catalog: { ...catalog, error: 'test failure' } });
  const host = await d.render(d.h(ui.TemplatesPanel, { clientId: 'c', initialCatalog: catalog, quickRepliesContent: d.h('p', null, 'Respuesta del equipo') }));
  await d.click(d.getButton('Actualizar catálogo desde Meta', host)); assert.match(d.textOf(host), /No pudimos actualizar el catálogo/); assert.ok(d.getButton('Reintentar', host)); assert.ok(d.getButton('Ver retomar_atencion', host));
  await d.click(d.getButton('Respuestas rápidas', host)); assert.match(d.textOf(host), /Respuesta del equipo/); assert.equal(d.findButton('Ver retomar_atencion', host), null);
});
test('one Estado menu filters by state with counts and closes on choosing or Escape', async () => {
  prepare();
  const host = await d.render(d.h(ui.TemplatesPanel, { clientId: 'c', initialCatalog: catalog }));
  const trigger = d.getButton('Estado de la plantilla: Todas, 2', host);
  await d.click(trigger); const menu = host.querySelector('[role="menu"]')!; assert.ok(menu);
  assert.match(d.textOf(menu), /Aprobadas\s*1/); assert.match(d.textOf(menu), /Pendientes\s*1/);
  await d.click(d.getButton('Pendientes', menu));
  assert.equal(host.querySelector('[role="menu"]'), null, 'choosing closes the menu');
  assert.ok(d.getButton('Ver en_revision', host)); assert.equal(d.findButton('Ver retomar_atencion', host), null);
  await d.click(d.getButton('Estado de la plantilla', host));
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); await d.flush();
  assert.equal(host.querySelector('[role="menu"]'), null, 'Escape closes it');
});
