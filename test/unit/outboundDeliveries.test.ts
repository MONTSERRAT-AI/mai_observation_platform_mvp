import { strict as assert } from 'node:assert';
import { test, after, afterEach } from 'node:test';
import { dom } from './support/dom.js';

/**
 * hooks-2 — the «Entregas» tab + delivery drawer: rows read in plain words (event, names, status,
 * «Prueba» badge, code, latency, attempts), the Estado filter maps to the API query, a row opens the
 * detail with the EXACT body and the attempts timeline, and «Reenviar» asks first (exact sentence
 * with the destination name), cancels without a POST, and on confirm shows the NEW delivery.
 */
const d = await dom();
const { OutboundDataProvider } = await import('../../web/components/outbound/OutboundData.js');
const { DeliveriesTab, matchesDeliveryFilters } = await import('../../web/components/outbound/DeliveriesTab.js');
after(() => d.cleanup());
afterEach(() => d.cleanup());

const CID = 'c1';
const TRG = '11111111-1111-4111-8111-111111111111';
const DST = '22222222-2222-4222-8222-222222222222';
const catalog = { services: [], staff: [], sites: [] };
const now = new Date().toISOString();

const registry = {
  api_version: '2026-11-01',
  events: [{ type: 'appointment.created', label: 'Cita creada', description: '', entity: 'appointment', fields: [], default_fields: [], filter_keys: [] }],
  booking_channels: [],
  limits: { destinations: 10, triggers: 50 },
};
const destination = { id: DST, name: 'Mi n8n', url: 'https://hooks.example.com/x', status: 'active' };
const trigger = { id: TRG, name: 'Cita creada → n8n', event_type: 'appointment.created', destination_id: DST, fields: [], filters: {}, enabled: true };

function delivery(over: Record<string, unknown> = {}) {
  return {
    id: 'dlv_aaa',
    event_id: 'evt_111',
    event_type: 'appointment.created',
    trigger_id: TRG,
    destination_id: DST,
    status: 'failed',
    attempt_count: 3,
    next_attempt_at: null,
    deadline_at: null,
    last_status_code: 500,
    last_latency_ms: 850,
    last_error: 'Tu automatización respondió con un error (500).',
    last_response_excerpt: 'Internal error',
    external_id: null,
    is_test: false,
    resent_from_delivery_id: null,
    created_at: now,
    updated_at: now,
    trigger_name: 'Cita creada → n8n',
    destination_name: 'Mi n8n',
    ...over,
  };
}
const testDelivery = delivery({ id: 'dlv_test', event_id: null, trigger_id: null, trigger_name: null, status: 'succeeded', is_test: true, last_status_code: 200, last_latency_ms: 120, attempt_count: 1, last_error: null });
const BODY = '{"id":"dlv_aaa","type":"appointment.created","data":{"b":2,"a":1}}';
const detail = {
  ...delivery(),
  payload: { data: { a: 1, b: 2 } },
  body: BODY,
  attempts: [
    { attempt_number: 1, started_at: now, status_code: 500, latency_ms: 900, error: 'Error del servidor', response_excerpt: null },
    { attempt_number: 2, started_at: now, status_code: 502, latency_ms: 700, error: 'Puerta de enlace caída', response_excerpt: null },
  ],
};

const base = (call: { method: string; url: string }) => {
  if (call.method !== 'GET') return undefined;
  if (call.url.endsWith('/registry')) return { body: registry };
  if (call.url.endsWith('/triggers')) return { body: { triggers: [trigger] } };
  if (call.url.endsWith('/destinations')) return { body: { destinations: [destination] } };
  if (call.url.endsWith('/summary')) return { body: { triggers: [], destinations: [] } };
  return undefined;
};
const listRoute = (call: { method: string; url: string }) =>
  call.method === 'GET' && call.url.includes('/deliveries?') ? { body: { deliveries: [delivery(), testDelivery], next_cursor: null } } : undefined;

/** dom.ts `type` only handles input/textarea; a <select> needs its own value setter. */
async function choose(el: HTMLSelectElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set;
  await d.act(async () => {
    setter?.call(el, value);
    el.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await d.flush();
}

async function mount(props: Record<string, unknown> = {}) {
  const host = await d.render(
    d.h(OutboundDataProvider, { clientId: CID, clientName: 'Barbería', timeZone: 'America/Bogota', catalog }, d.h(DeliveriesTab, props)),
  );
  await d.flush();
  return host;
}

test('rows: event label, names, status chip, Prueba badge, code, latency, attempts', async () => {
  d.stubFetch(base, listRoute);
  const host = await mount();
  const table = host.querySelector('table')!;
  assert.ok(table, 'desktop table');
  const rows = d.all('tbody tr', table);
  assert.equal(rows.length, 2);
  const r1 = d.textOf(rows[0]);
  assert.match(r1, /Cita creada/);
  assert.match(r1, /Cita creada → n8n/);
  assert.match(r1, /Mi n8n/);
  assert.match(r1, /Fallida/);
  assert.match(r1, /500/);
  assert.match(r1, /850 ms/);
  assert.match(r1, /3$/);
  const r2 = d.textOf(rows[1]);
  assert.match(r2, /Prueba/, 'test badge / trigger fallback');
  assert.match(r2, /Exitosa/);
  assert.match(r2, /120 ms/);
  // The default query includes tests.
  const list = d.calls.find((c) => c.url.includes('/deliveries?'))!;
  assert.match(list.url, /include_tests=1/);
});

test('Estado filter: «Prueba» → include_tests=only, «Reintentando» → status=retrying', async () => {
  const calls = d.stubFetch(base, listRoute);
  const host = await mount();
  const estado = d.getField('Estado', host) as unknown as HTMLSelectElement;

  await choose(estado, 'test');
  await d.flush();
  const last = () => calls.filter((c) => c.url.includes('/deliveries?')).at(-1)!.url;
  assert.match(last(), /include_tests=only/);
  assert.doesNotMatch(last(), /status=/);
  assert.match(d.textOf(host), /Estado: Prueba/, 'active filter chip');

  await choose(estado, 'retrying');
  await d.flush();
  assert.match(last(), /status=retrying/);
  assert.match(last(), /include_tests=1/);

  await d.click(d.getButton('Quitar filtros', host));
  await d.flush();
  assert.doesNotMatch(last(), /status=/);
});

test('opening a row loads the detail: exact body (copy = bytes), attempts timeline', async () => {
  let opened: (string | null)[] = [];
  d.stubFetch(base, listRoute, (c) => (c.method === 'GET' && c.url.endsWith('/deliveries/dlv_aaa') ? { body: detail } : undefined));
  const host = await mount({ onDeliveryOpenChange: (id: string | null) => void opened.push(id) });
  await d.click(d.getButton('Ver entrega: Cita creada', host.querySelector('table')!));
  await d.flush();

  const dialog = document.querySelector('[role="dialog"]')!;
  assert.ok(dialog, 'drawer open');
  assert.deepEqual(opened, ['dlv_aaa']);
  const pre = dialog.querySelector('pre[aria-label="JSON enviado"]')!;
  assert.equal(pre.textContent, JSON.stringify(JSON.parse(BODY), null, 2), 'pretty display');
  const fig = pre.closest('figure')!;
  await d.click(d.getButton('Copiar', fig));
  assert.equal(d.copied.at(-1), BODY, 'copies the exact bytes');

  const timeline = dialog.querySelector('ol[aria-label="Intentos de envío"]')!;
  const items = d.all('li', timeline);
  assert.equal(items.length, 2);
  assert.match(d.textOf(items[0]), /Intento 1 · Falló/);
  assert.match(d.textOf(items[0]), /500 · 900 ms/);
  assert.match(d.textOf(items[1]), /Puerta de enlace caída/);
  assert.match(d.textOf(dialog), /evt_111/);
  assert.match(d.textOf(dialog), /No llegó/);

  opened = [];
  await d.click(d.getButton('Cerrar', dialog));
  assert.equal(document.querySelector('[role="dialog"]'), null);
  assert.deepEqual(opened, [null]);
});

test('resend: confirmation sentence, Volver cancels without POST, confirm POSTs and shows the NEW delivery', async () => {
  const created = delivery({ id: 'dlv_new', status: 'pending', attempt_count: 0, resent_from_delivery_id: 'dlv_aaa', last_status_code: null, last_error: null, last_latency_ms: null, last_response_excerpt: null });
  const opened: (string | null)[] = [];
  const calls = d.stubFetch(
    base,
    listRoute,
    (c) => (c.method === 'GET' && c.url.endsWith('/deliveries/dlv_aaa') ? { body: detail } : undefined),
    (c) => (c.method === 'GET' && c.url.endsWith('/deliveries/dlv_new') ? { body: { ...created, payload: detail.payload, body: BODY, attempts: [] } } : undefined),
    (c) => (c.method === 'POST' && c.url.endsWith('/deliveries/dlv_aaa/resend') ? { status: 201, body: created } : undefined),
  );
  await mount({ initialDeliveryId: 'dlv_aaa', onDeliveryOpenChange: (id: string | null) => void opened.push(id) });
  await d.flush();
  const dialog = () => document.querySelector('[role="dialog"]')!;
  assert.match(d.textOf(dialog().querySelector('[data-testid="delivery-id"]')), /dlv_aaa/, 'deep link opened the drawer');

  await d.click(d.getButton('Reenviar', dialog()));
  let confirm = document.querySelector('[role="alertdialog"]')!;
  assert.ok(confirm, 'confirmation shown');
  assert.match(d.textOf(confirm), /¿Reenviar esta entrega\?/);
  assert.match(
    d.textOf(confirm),
    /Esto envía de nuevo los mismos datos a Mi n8n\. Si tu automatización envía mensajes, el cliente puede recibirlo otra vez\./,
  );
  await d.click(d.getButton('Volver', confirm));
  assert.equal(document.querySelector('[role="alertdialog"]'), null);
  assert.equal(calls.filter((c) => c.method === 'POST').length, 0, 'no POST on Volver');

  await d.click(d.getButton('Reenviar', dialog()));
  confirm = document.querySelector('[role="alertdialog"]')!;
  await d.click(d.getButton('Reenviar', confirm));
  await d.flush();
  const posts = calls.filter((c) => c.method === 'POST');
  assert.equal(posts.length, 1);
  assert.match(posts[0].url, /\/api\/outbound\/c1\/deliveries\/dlv_aaa\/resend$/);
  assert.equal(document.querySelector('[role="alertdialog"]'), null);
  assert.match(d.textOf(dialog().querySelector('[data-testid="delivery-id"]')), /dlv_new/, 'drawer shows the new delivery');
  assert.deepEqual(opened, ['dlv_new']);
  assert.match(d.textOf(document.body), /Reenvío en cola/);
  assert.match(d.textOf(dialog()), /Ver la entrega original/);
  // The new delivery is prepended to the list.
  const firstRow = d.all('tbody tr', document.querySelector('table')!)[0];
  assert.match(d.textOf(firstRow), /En cola/);
});

test('resend errors are shown verbatim; paused destination disables Reenviar with the reason', async () => {
  d.stubFetch(
    (c) => (c.method === 'GET' && c.url.endsWith('/destinations') ? { body: { destinations: [{ ...destination, status: 'paused' }] } } : undefined),
    base,
    listRoute,
    (c) => (c.method === 'GET' && c.url.endsWith('/deliveries/dlv_aaa') ? { body: detail } : undefined),
  );
  await mount({ initialDeliveryId: 'dlv_aaa' });
  await d.flush();
  const dialog = document.querySelector('[role="dialog"]')!;
  const btn = d.getButton('Reenviar', dialog);
  assert.equal(btn.disabled, true);
  assert.match(d.textOf(dialog), /El destino está pausado/);
});

test('resend 429 message appears inline, verbatim', async () => {
  d.stubFetch(
    base,
    listRoute,
    (c) => (c.method === 'GET' && c.url.endsWith('/deliveries/dlv_aaa') ? { body: detail } : undefined),
    (c) => (c.method === 'POST' ? { status: 429, body: { error: 'Ya reenviaste esta entrega hace menos de un minuto.' } } : undefined),
  );
  await mount({ initialDeliveryId: 'dlv_aaa' });
  await d.flush();
  await d.click(d.getButton('Reenviar', document.querySelector('[role="dialog"]')!));
  await d.click(d.getButton('Reenviar', document.querySelector('[role="alertdialog"]')!));
  await d.flush();
  assert.match(d.textOf(document.querySelector('[role="dialog"]')), /Ya reenviaste esta entrega hace menos de un minuto\./);
});

// ── review fixes: filters → parent, resend vs filters, resend after close, phone time, status wrap ──

test('every filter change inside the tab reaches the parent (so the URL can follow)', async () => {
  d.stubFetch(base, listRoute);
  const seen: unknown[] = [];
  const host = await mount({ initialFilters: { trigger_id: TRG }, onFiltersChange: (f: unknown) => void seen.push(f) });
  // Removing the jump's «Disparador» chip is reported, not just applied locally.
  await d.click(d.getButton('Disparador: Cita creada → n8n', host));
  assert.deepEqual(seen.at(-1), { status: '', trigger_id: '', destination_id: '', day: '' });
  await choose(d.getField('Estado', host) as unknown as HTMLSelectElement, 'failed');
  assert.deepEqual(seen.at(-1), { status: 'failed', trigger_id: '', destination_id: '', day: '' });
  await d.click(d.getButton('Quitar filtros', host));
  assert.deepEqual(seen.at(-1), { status: '', trigger_id: '', destination_id: '', day: '' });
  assert.equal(seen.length, 3);
});

test('matchesDeliveryFilters mirrors the API: test = tests only, retrying ≠ fresh pending, day contains created_at', () => {
  const TZ = 'America/Bogota';
  const none = { status: '' as const, trigger_id: '', destination_id: '', day: '' };
  const fresh = delivery({ status: 'pending', attempt_count: 0, created_at: '2026-11-16T15:00:00.000Z' }) as never;
  assert.equal(matchesDeliveryFilters(fresh, none, TZ), true);
  assert.equal(matchesDeliveryFilters(fresh, { ...none, status: 'failed' }, TZ), false, 'a new pending row is not «Fallida»');
  assert.equal(matchesDeliveryFilters(fresh, { ...none, status: 'test' }, TZ), false, 'a real resend is not a test');
  assert.equal(matchesDeliveryFilters(fresh, { ...none, status: 'retrying' }, TZ), false, '0 attempts = En cola, not retrying');
  assert.equal(matchesDeliveryFilters(delivery({ status: 'pending', attempt_count: 1 }) as never, { ...none, status: 'retrying' }, TZ), true);
  assert.equal(matchesDeliveryFilters(delivery({ status: 'sending', attempt_count: 1 }) as never, { ...none, status: 'retrying' }, TZ), false);
  assert.equal(matchesDeliveryFilters(delivery({ status: 'sending', attempt_count: 2 }) as never, { ...none, status: 'retrying' }, TZ), true);
  assert.equal(matchesDeliveryFilters(delivery({ is_test: true, status: 'succeeded' }) as never, { ...none, status: 'test' }, TZ), true);
  assert.equal(matchesDeliveryFilters(delivery({ is_test: true, status: 'succeeded' }) as never, { ...none, status: 'succeeded' }, TZ), true, 'raw status includes tests');
  assert.equal(matchesDeliveryFilters(fresh, { ...none, trigger_id: '99999999-9999-4999-8999-999999999999' }, TZ), false);
  assert.equal(matchesDeliveryFilters(fresh, { ...none, destination_id: DST, trigger_id: TRG }, TZ), true);
  // 15:00Z = 10:00 in Bogotá on the 16th; 03:00Z on the 17th = 22:00 on the 16th there.
  assert.equal(matchesDeliveryFilters(fresh, { ...none, day: '2026-11-16' }, TZ), true);
  assert.equal(matchesDeliveryFilters(fresh, { ...none, day: '2026-11-15' }, TZ), false, 'a past day does not contain today');
  assert.equal(matchesDeliveryFilters(delivery({ created_at: '2026-11-17T03:00:00.000Z' }) as never, { ...none, day: '2026-11-16' }, TZ), true);
  assert.equal(matchesDeliveryFilters(delivery({ created_at: '2026-11-17T05:00:00.000Z' }) as never, { ...none, day: '2026-11-16' }, TZ), false);
});

const created = delivery({ id: 'dlv_new', status: 'pending', attempt_count: 0, resent_from_delivery_id: 'dlv_aaa', last_status_code: null, last_error: null, last_latency_ms: null, last_response_excerpt: null });
const newDetail = { ...created, payload: detail.payload, body: BODY, attempts: [] };

test('a resend under «Fallida» opens the new delivery but does NOT add an «En cola» row to the filtered list', async () => {
  const opened: (string | null)[] = [];
  d.stubFetch(
    base,
    (c) => (c.method === 'GET' && c.url.includes('/deliveries?') ? { body: { deliveries: [delivery()], next_cursor: null } } : undefined),
    (c) => (c.method === 'GET' && c.url.endsWith('/deliveries/dlv_aaa') ? { body: detail } : undefined),
    (c) => (c.method === 'GET' && c.url.endsWith('/deliveries/dlv_new') ? { body: newDetail } : undefined),
    (c) => (c.method === 'POST' && c.url.endsWith('/deliveries/dlv_aaa/resend') ? { status: 201, body: created } : undefined),
  );
  await mount({ initialFilters: { status: 'failed' }, initialDeliveryId: 'dlv_aaa', onDeliveryOpenChange: (id: string | null) => void opened.push(id) });
  await d.flush();
  await d.click(d.getButton('Reenviar', document.querySelector('[role="dialog"]')!));
  await d.click(d.getButton('Reenviar', document.querySelector('[role="alertdialog"]')!));
  await d.flush();
  assert.match(d.textOf(document.querySelector('[data-testid="delivery-id"]')), /dlv_new/, 'drawer switches to the new delivery');
  assert.deepEqual(opened, ['dlv_new']);
  assert.match(d.textOf(document.body), /Reenvío en cola/);
  const rows = d.all('tbody tr', document.querySelector('table')!);
  assert.equal(rows.length, 1, 'no row prepended');
  assert.doesNotMatch(d.textOf(rows[0]), /En cola/);
});

test('a resend reply that lands after the drawer was closed does not reopen it (row + toast still)', async () => {
  const opened: (string | null)[] = [];
  d.stubFetch(
    base,
    listRoute,
    (c) => (c.method === 'GET' && c.url.endsWith('/deliveries/dlv_aaa') ? { body: detail } : undefined),
    (c) => (c.method === 'GET' && c.url.endsWith('/deliveries/dlv_new') ? { body: newDetail } : undefined),
    (c) => (c.method === 'POST' && c.url.endsWith('/deliveries/dlv_aaa/resend') ? { status: 201, body: created } : undefined),
  );
  // Hold the POST until the test releases it.
  const stubbed = globalThis.fetch;
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if ((init?.method ?? 'GET').toUpperCase() === 'POST') await gate;
    return stubbed(input, init);
  }) as typeof fetch;

  await mount({ initialDeliveryId: 'dlv_aaa', onDeliveryOpenChange: (id: string | null) => void opened.push(id) });
  await d.flush();
  const dialog = document.querySelector('[role="dialog"]')!;
  await d.click(d.getButton('Reenviar', dialog));
  await d.click(d.getButton('Reenviar', document.querySelector('[role="alertdialog"]')!));
  // The owner closes the drawer while the resend is in flight.
  await d.click(d.getButton('Cerrar', dialog.querySelector('header')!));
  assert.equal(document.querySelector('[role="dialog"]'), null);
  assert.deepEqual(opened, [null]);

  release();
  await d.flush();
  assert.equal(document.querySelector('[role="dialog"]'), null, 'drawer stays closed');
  assert.deepEqual(opened, [null], 'no reopen / URL change');
  assert.match(d.textOf(document.body), /Reenvío en cola/, 'toast still confirms');
  assert.match(d.textOf(d.all('tbody tr', document.querySelector('table')!)[0]), /En cola/, 'row still prepended (no filters)');
});

test('phone row: tapping the time shows the exact time in place; tapping elsewhere opens the drawer', async () => {
  const opened: (string | null)[] = [];
  d.stubFetch(base, listRoute, (c) => (c.method === 'GET' && c.url.endsWith('/deliveries/dlv_aaa') ? { body: detail } : undefined));
  const host = await mount({ onDeliveryOpenChange: (id: string | null) => void opened.push(id) });
  const card = host.querySelector('li [data-open-key="dlv_aaa"]')!;
  assert.ok(card, 'mobile row');
  const time = card.querySelector<HTMLElement>('[data-testid="row-time"]')!;
  assert.equal(time.closest('button'), card, 'time sits inside the row button');
  assert.equal(time.querySelector('button'), null, 'no nested button');
  const relative = d.textOf(time);
  await d.click(time);
  assert.notEqual(d.textOf(time), relative, 'exact time shown');
  assert.equal(d.textOf(time), time.getAttribute('title'));
  assert.deepEqual(opened, [], 'tapping the time does not open the drawer');
  assert.equal(document.querySelector('[role="dialog"]'), null);
  await d.click(card);
  assert.deepEqual(opened, ['dlv_aaa']);
  assert.ok(document.querySelector('[role="dialog"]'));
});

test('Estado cell wraps chip + «Prueba» instead of clipping at md widths', async () => {
  d.stubFetch(base, listRoute);
  const host = await mount();
  const cell = d.all('tbody tr', host.querySelector('table')!)[1].querySelector('[data-testid="delivery-status"]')!;
  assert.match(cell.className, /flex-wrap/);
  assert.match(cell.className, /whitespace-normal/);
  assert.match(d.textOf(cell), /Exitosa\s*Prueba/);
});
