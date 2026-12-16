import { strict as assert } from 'node:assert';
import { after, afterEach, test } from 'node:test';
import { dom, type FetchCall } from './support/dom.js';

/**
 * saas-4A-3 — Ajustes → Integraciones → «WhatsApp (Meta)» in happy-dom with the API stubbed:
 *  - read through the WhatsApp connection: «Conectado por la conexión de WhatsApp» + the connection's
 *    name, a link to «Conexión de WhatsApp», no token form, «Probar conexión» re-reads the catalog;
 *  - a connection on ANOTHER WABA: the token form stays and the card says why it is still used;
 *  - WA-1 alone: exactly as before (token form, no connection line, no notice).
 */
const d = await dom();
const { WhatsappMetaSettings } = await import('../../web/components/outbound/WhatsappMetaSettings.js');
after(() => d.cleanup());
afterEach(() => d.cleanup());

const BASE = '/api/outbound/c1';
const VIEW = {
  connected: true, waba_id: '102030405060', waba_name: 'Gallery', token_hint: '…cdef', graph_api_version: 'v25.0', status: 'ok',
  last_checked_at: null, last_error: null, templates_fetched_at: null, templates_error: null, templates_total: 3, templates_approved: 2,
  source: 'integration', connection_label: null, waba_mismatch: false,
};
const VIA_CONNECTION = { ...VIEW, waba_name: null, token_hint: '', graph_api_version: '', source: 'connection', connection_label: 'Gallery prueba · +57 300 000 0000' };
const is = (c: FetchCall, method: string, path: string) => c.method === method && c.url.split('?')[0] === `${BASE}${path}`;

async function mount(view: unknown) {
  const calls = d.stubFetch(
    (c) => (is(c, 'GET', '/whatsapp/connection') ? { body: view } : undefined),
    (c) => (is(c, 'POST', '/whatsapp/connection/check') ? { body: view } : undefined),
  );
  await d.render(d.h(WhatsappMetaSettings, { clientId: 'c1', timeZone: 'America/Bogota' }));
  await d.flush();
  return calls;
}
const text = () => d.textOf(document.body);
const tokenInput = () => document.querySelector('input[type="password"]');

test('read through the WhatsApp connection: the connection line, a link to it, no token form; «Probar conexión» re-reads', async () => {
  const calls = await mount(VIA_CONNECTION);
  assert.match(text(), /Conectado por la conexión de WhatsApp · Gallery prueba · \+57 300 000 0000/);
  assert.match(text(), /2 plantillas aprobadas/);
  const link = d.getButton('Ver la conexión de WhatsApp') as unknown as HTMLAnchorElement;
  assert.equal(link.getAttribute('href'), '/clients/c1/whatsapp');
  assert.equal(tokenInput(), null, 'no token to paste');
  assert.equal(d.findButton('Guardar y probar'), null);
  assert.equal(d.findButton('Desconectar'), null);
  assert.doesNotMatch(text(), /Cómo crear el token/);
  await d.click(d.getButton('Probar conexión'));
  await d.flush();
  assert.ok(calls.some((c) => is(c, 'POST', '/whatsapp/connection/check')));
});

test('a connection on ANOTHER WABA: the token form stays and the card says why', async () => {
  await mount({ ...VIEW, waba_mismatch: true });
  assert.match(text(), /Tu conexión de WhatsApp está en otra cuenta de WhatsApp Business/);
  assert.ok(tokenInput());
  assert.doesNotMatch(text(), /Conectado por la conexión de WhatsApp/);
});

test('WA-1 alone: as before', async () => {
  await mount(VIEW);
  assert.ok(tokenInput());
  assert.ok(d.findButton('Guardar y probar'));
  assert.ok(d.findButton('Desconectar'));
  assert.doesNotMatch(text(), /Conectado por la conexión de WhatsApp|otra cuenta de WhatsApp Business/);
});
