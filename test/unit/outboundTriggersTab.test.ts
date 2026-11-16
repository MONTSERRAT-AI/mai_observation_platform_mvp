import { strict as assert } from 'node:assert';
import { test, after, afterEach } from 'node:test';
import { dom, type FetchRoute } from './support/dom.js';

/**
 * hooks-2 — the «Disparadores» tab: each automation reads as a sentence with its destination, last
 * delivery and 7-day rate; red only for what needs action (auto-paused destination, failures in
 * 24 h); the empty state leads to «Nueva automatización»; the switch POSTs enable/disable.
 */
const d = await dom();
const { OutboundDataProvider } = await import('../../web/components/outbound/OutboundData.js');
const { TriggersTab } = await import('../../web/components/outbound/TriggersTab.js');
after(() => d.cleanup());
afterEach(() => d.cleanup());

const BASE = '/api/outbound/c1';
/** "Red" = the danger text token, or an error StatusChip (which uses the darker AA ink). */
const RED = '.text-danger, [data-tone="error"]';
const catalog = { services: [], staff: [], sites: [] };
const now = Date.now();
const minsAgo = (m: number) => new Date(now - m * 60_000).toISOString();

const dest = (id: string, name: string, status: 'active' | 'paused' | 'auto_paused' = 'active') => ({
  id,
  name,
  url: `https://hooks.example.com/${id}`,
  status,
  consecutive_failures: 0,
  failing_since: null,
  auto_paused_at: status === 'auto_paused' ? minsAgo(30) : null,
  auto_paused_reason: status === 'auto_paused' ? 'Falló muchas veces seguidas.' : null,
  previous_secret_expires_at: null,
  created_at: minsAgo(9000),
  updated_at: minsAgo(30),
});

const trig = (id: string, name: string, destination_id: string, extra: Record<string, unknown> = {}) => ({
  id,
  name,
  enabled: true,
  kind: 'event',
  event_type: 'appointment.created',
  filters: {},
  fields: [],
  destination_id,
  template_key: null,
  created_at: minsAgo(9000),
  updated_at: minsAgo(9000),
  ...extra,
});

const sum = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  last_delivery_at: minsAgo(12),
  last_status: 'succeeded',
  total_7d: 14,
  succeeded_7d: 13,
  failed_7d: 1,
  failed_24h: 0,
  success_rate_7d: 13 / 14,
  ...extra,
});

function data(triggers: unknown[], destinations: unknown[], summaryTriggers: unknown[]): FetchRoute {
  return ({ method, url }) => {
    if (method !== 'GET') return undefined;
    if (url === `${BASE}/registry`) return { body: { api_version: '1', events: [], booking_channels: [], limits: { destinations: 10, triggers: 50 } } };
    if (url === `${BASE}/triggers`) return { body: { triggers } };
    if (url === `${BASE}/destinations`) return { body: { destinations } };
    if (url === `${BASE}/summary`) return { body: { triggers: summaryTriggers, destinations: [] } };
    return undefined;
  };
}

async function mount(props: Partial<{ onNewTrigger: () => void; onEditTrigger: (id: string) => void; onOpenDeliveries: (f: object) => void }> = {}) {
  const host = await d.render(
    d.h(
      OutboundDataProvider,
      { clientId: 'c1', clientName: 'Barbería', timeZone: 'America/Bogota', catalog },
      d.h(TriggersTab, { onNewTrigger: () => {}, onEditTrigger: () => {}, onOpenDeliveries: () => {}, ...props }),
    ),
  );
  await d.flush();
  return host;
}

test('rows: name, plain sentence, destination, «hace … · OK» and the 7-day rate', async () => {
  d.stubFetch(
    data(
      [trig('t1', 'Cita creada → n8n', 'd1', { filters: { booking_channel: ['whatsapp'] } })],
      [dest('d1', 'n8n')],
      [sum('t1')],
    ),
  );
  const host = await mount();
  const text = d.textOf(host.querySelector('table'));
  assert.match(text, /Cita creada → n8n/);
  assert.match(text, /Cuando se crea una cita · solo WhatsApp/);
  assert.match(text, /n8n/);
  assert.match(text, /hace 12 min · OK/);
  assert.match(text, /93 %/);
  assert.doesNotMatch(d.textOf(host), /fallos? en 24 h|pausado automáticamente/);
  assert.equal(host.querySelector(RED), null, 'nothing red when all is fine');
});

test('red flag for an auto-paused destination (with Reanudar) and for failures in 24 h', async () => {
  const opened: object[] = [];
  const calls = d.stubFetch(
    ({ method, url }) => (method === 'POST' && url === `${BASE}/destinations/d1/resume` ? { body: dest('d1', 'n8n') } : undefined),
    data(
      [trig('t1', 'Cita creada → n8n', 'd1'), trig('t2', 'Cobro → Make', 'd2', { event_type: 'payment.recorded' }), trig('t3', 'Sin destino', 'gone')],
      [dest('d1', 'n8n', 'auto_paused'), dest('d2', 'Make')],
      [sum('t1'), sum('t2', { failed_24h: 3, last_status: 'failed' })],
    ),
  );
  const host = await mount({ onOpenDeliveries: (f) => void opened.push(f) });
  const table = host.querySelector('table')!;
  const text = d.textOf(table);
  assert.match(text, /Destino pausado automáticamente/);
  assert.match(text, /3 fallos en 24 h/);
  assert.match(text, /Destino eliminado/);
  assert.match(text, /hace 12 min · Falló/);
  const reds = d.all(RED, table).map((el) => d.textOf(el));
  assert.ok(reds.some((t) => /pausado automáticamente/.test(t)));
  assert.ok(reds.some((t) => /3 fallos en 24 h/.test(t)));

  await d.click(d.getButton('3 fallos en 24 h', table));
  assert.deepEqual(opened, [{ trigger_id: 't2' }]);

  await d.click(d.getButton('Reanudar', table));
  await d.flush();
  assert.ok(calls.some((c) => c.method === 'POST' && c.url === `${BASE}/destinations/d1/resume`));
  assert.doesNotMatch(d.textOf(host.querySelector('table')), /pausado automáticamente/);
});

test('a disabled trigger reads muted, not red; a merely paused destination is a muted note', async () => {
  d.stubFetch(
    data(
      [trig('t1', 'Apagada', 'd1', { enabled: false }), trig('t2', 'En pausa', 'd2')],
      [dest('d1', 'n8n', 'auto_paused'), dest('d2', 'Make', 'paused')],
      [sum('t1', { failed_24h: 2 })],
    ),
  );
  const host = await mount();
  const table = host.querySelector('table')!;
  assert.equal(d.all(RED, table).length, 0);
  assert.match(d.textOf(table), /Destino pausado/);
  assert.match(d.textOf(table), /Sin entregas aún/);
});

test('empty state: the sentence and «Nueva automatización» → onNewTrigger', async () => {
  let created = 0;
  d.stubFetch(data([], [], []));
  const host = await mount({ onNewTrigger: () => void created++ });
  assert.match(d.textOf(host), /Aún no hay automatizaciones/);
  assert.match(d.textOf(host), /Cuando algo pase en MAI, avisamos a tu automatización/);
  await d.click(d.getButton('Nueva automatización', host));
  assert.equal(created, 1);
});

test('the switch POSTs /triggers/{id}/disable and reverts with the server message on error', async () => {
  const calls = d.stubFetch(
    ({ method, url }) =>
      method === 'POST' && url === `${BASE}/triggers/t1/disable` ? { body: trig('t1', 'Cita creada → n8n', 'd1', { enabled: false }) } : undefined,
    data([trig('t1', 'Cita creada → n8n', 'd1')], [dest('d1', 'n8n')], [sum('t1')]),
  );
  const host = await mount();
  const sw = () => host.querySelector<HTMLInputElement>('table input[role="switch"]')!;
  assert.equal(sw().checked, true);
  await d.click(sw());
  await d.flush();
  assert.ok(calls.some((c) => c.method === 'POST' && c.url === `${BASE}/triggers/t1/disable`));
  assert.equal(sw().checked, false);
  assert.match(d.textOf(host.querySelector('table')), /Apagada/);

  // Error path: the server refuses → the switch reverts and its message shows verbatim.
  await d.cleanup();
  d.stubFetch(
    ({ method, url }) => (method === 'POST' && url === `${BASE}/triggers/t1/disable` ? { status: 409, body: { error: 'No se pudo apagar ahora.' } } : undefined),
    data([trig('t1', 'Cita creada → n8n', 'd1')], [dest('d1', 'n8n')], [sum('t1')]),
  );
  const host2 = await mount();
  const sw2 = host2.querySelector<HTMLInputElement>('table input[role="switch"]')!;
  await d.click(sw2);
  await d.flush();
  assert.equal(host2.querySelector<HTMLInputElement>('table input[role="switch"]')!.checked, true, 'reverted');
  assert.match(d.textOf(host2), /No se pudo apagar ahora\./);
});

test('row menu: Editar, Ver entregas and Eliminar (confirm → DELETE → row gone)', async () => {
  const edited: string[] = [];
  const opened: object[] = [];
  const calls = d.stubFetch(
    ({ method, url }) => (method === 'DELETE' && url === `${BASE}/triggers/t1` ? { body: { id: 't1' } } : undefined),
    data([trig('t1', 'Cita creada → n8n', 'd1')], [dest('d1', 'n8n')], [sum('t1')]),
  );
  const host = await mount({ onEditTrigger: (id) => void edited.push(id), onOpenDeliveries: (f) => void opened.push(f) });
  const table = host.querySelector('table')!;
  const openMenu = () => d.click(d.getButton('Acciones de Cita creada → n8n', table));
  const item = (label: string) => d.all<HTMLButtonElement>('[role="menuitem"]').find((b) => d.textOf(b) === label)!;

  await openMenu();
  await d.click(item('Editar'));
  assert.deepEqual(edited, ['t1']);

  await openMenu();
  await d.click(item('Ver entregas'));
  assert.deepEqual(opened, [{ trigger_id: 't1' }]);

  await openMenu();
  await d.click(item('Eliminar'));
  assert.match(d.textOf(document.body), /¿Eliminar esta automatización\?/);
  const dialog = document.querySelector('[role="alertdialog"]')!;
  await d.click(d.getButton('Eliminar', dialog));
  await d.flush();
  assert.ok(calls.some((c) => c.method === 'DELETE' && c.url === `${BASE}/triggers/t1`));
  assert.match(d.textOf(host), /Aún no hay automatizaciones/);
});

test('Eliminar from ⋯: «Volver» returns focus to the row’s ⋯ (not <body>); after delete, the next row’s ⋯', async () => {
  d.stubFetch(
    ({ method, url }) => (method === 'DELETE' && url === `${BASE}/triggers/t1` ? { body: { id: 't1' } } : undefined),
    data([trig('t1', 'Uno', 'd1'), trig('t2', 'Dos', 'd1')], [dest('d1', 'n8n')], [sum('t1'), sum('t2')]),
  );
  const host = await mount();
  const table = host.querySelector('table')!;
  const menuBtn = (name: string) => d.getButton(`Acciones de ${name}`, table);
  const item = (label: string) => d.all<HTMLButtonElement>('[role="menuitem"]').find((b) => d.textOf(b) === label)!;

  await d.click(menuBtn('Uno'));
  await d.click(item('Eliminar'));
  const dialog = () => document.querySelector('[role="alertdialog"]');
  assert.ok(dialog());
  await d.click(d.getButton('Volver', dialog()!));
  await d.flush();
  assert.equal(dialog(), null);
  assert.equal(document.activeElement, menuBtn('Uno'), 'focus back on the row’s ⋯');

  await d.click(menuBtn('Uno'));
  await d.click(item('Eliminar'));
  await d.click(d.getButton('Eliminar', dialog()!));
  await d.flush();
  assert.doesNotMatch(d.textOf(host.querySelector('table')), /Uno/);
  assert.equal(document.activeElement, menuBtn('Dos'), 'focus on the neighbouring row’s ⋯');
});

test('deleting the last automation lands focus on «Nueva automatización»', async () => {
  d.stubFetch(
    ({ method, url }) => (method === 'DELETE' && url === `${BASE}/triggers/t1` ? { body: { id: 't1' } } : undefined),
    data([trig('t1', 'Uno', 'd1')], [dest('d1', 'n8n')], [sum('t1')]),
  );
  const host = await mount();
  await d.click(d.getButton('Acciones de Uno', host.querySelector('table')!));
  await d.click(d.all<HTMLButtonElement>('[role="menuitem"]').find((b) => d.textOf(b) === 'Eliminar')!);
  await d.click(d.getButton('Eliminar', document.querySelector('[role="alertdialog"]')!));
  await d.flush();
  assert.equal(document.activeElement, d.getButton('Nueva automatización', host));
});

test('clicking the «Activa» word toggles the switch, it does not open the editor', async () => {
  const edited: string[] = [];
  const calls = d.stubFetch(
    ({ method, url }) => (method === 'POST' && url === `${BASE}/triggers/t1/disable` ? { body: trig('t1', 'Uno', 'd1', { enabled: false }) } : undefined),
    data([trig('t1', 'Uno', 'd1')], [dest('d1', 'n8n')], [sum('t1')]),
  );
  const host = await mount({ onEditTrigger: (id) => void edited.push(id) });
  const table = host.querySelector('table')!;
  const word = d.all('label span', table).find((s) => d.textOf(s) === 'Activa')!;
  assert.ok(word, 'the state word sits inside the switch’s <label>');
  await d.click(word);
  await d.flush();
  assert.deepEqual(edited, [], 'the editor did not open');
  assert.ok(calls.some((c) => c.method === 'POST' && c.url === `${BASE}/triggers/t1/disable`));
  assert.equal(table.querySelector<HTMLInputElement>('input[role="switch"]')!.checked, false);
});

test('the switch stays focusable while its request is in flight (aria-busy, not disabled)', async () => {
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => (release = r));
  d.stubFetch(
    ({ method, url }) => (method === 'POST' && url === `${BASE}/triggers/t1/disable` ? { body: trig('t1', 'Uno', 'd1', { enabled: false }) } : undefined),
    data([trig('t1', 'Uno', 'd1')], [dest('d1', 'n8n')], [sum('t1')]),
  );
  const stubbed = globalThis.fetch;
  const posts: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    if ((init?.method ?? 'GET').toUpperCase() === 'POST') {
      posts.push(String(input));
      await gate;
    }
    return stubbed(input, init);
  }) as typeof fetch;
  const host = await mount();
  const sw = () => host.querySelector<HTMLInputElement>('table input[role="switch"]')!;
  sw().focus();
  await d.click(sw());
  assert.equal(sw().getAttribute('aria-busy'), 'true');
  assert.equal(sw().disabled, false);
  assert.equal(document.activeElement, sw(), 'focus did not fall to <body>');
  await d.click(sw()); // ignored while busy
  assert.equal(posts.length, 1, 'no second request while busy');
  release();
  await d.flush();
  assert.equal(sw().getAttribute('aria-busy'), null);
  assert.equal(sw().checked, false);
  assert.equal(document.activeElement, sw());
});

test('load error shows Reintentar that reloads the triggers', async () => {
  let ok = false;
  const calls = d.stubFetch(({ method, url }) => {
    if (method === 'GET' && url === `${BASE}/triggers`) return ok ? { body: { triggers: [] } } : { status: 500, body: { error: 'No se pudieron leer las automatizaciones.' } };
    return undefined;
  }, data([], [], []));
  const host = await mount();
  assert.match(d.textOf(host), /No se pudo cargar/);
  assert.match(d.textOf(host), /No se pudieron leer las automatizaciones\./);
  ok = true;
  await d.click(d.getButton('Reintentar', host));
  await d.flush();
  assert.ok(calls.filter((c) => c.url === `${BASE}/triggers`).length >= 2);
  assert.match(d.textOf(host), /Aún no hay automatizaciones/);
});
