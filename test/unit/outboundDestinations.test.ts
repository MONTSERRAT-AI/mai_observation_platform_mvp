import { strict as assert } from 'node:assert';
import { test, afterEach } from 'node:test';
import { dom, type FetchRoute } from './support/dom.js';

/**
 * hooks-2 — the Destinos tab: list (host + status words incl. the auto-pause reason, «Reanudar»
 * posts /resume), the drawer's delete guard (disabled + why while an ENABLED automatización uses
 * it), rotate (24 h confirm → one-time secret), and server validation under the URL field.
 */
const d = await dom();
const { OutboundDataProvider } = await import('../../web/components/outbound/OutboundData.js');
const { DestinationsTab } = await import('../../web/components/outbound/DestinationsTab.js');
afterEach(() => d.cleanup());

const CLIENT = '11111111-1111-4111-8111-111111111111';
const base = `/api/outbound/${CLIENT}`;
const now = new Date().toISOString();

function dest(over: Record<string, unknown>) {
  return {
    id: 'd0',
    name: 'n8n',
    url: 'https://hooks.n8n.cloud/webhook/abc/mai',
    status: 'active',
    consecutive_failures: 0,
    failing_since: null,
    auto_paused_at: null,
    auto_paused_reason: null,
    previous_secret_expires_at: null,
    created_at: now,
    updated_at: now,
    ...over,
  };
}
function trig(over: Record<string, unknown>) {
  return { id: 't0', name: 'Cita creada → n8n', enabled: true, kind: 'event', event_type: 'appointment.created', filters: {}, fields: [], destination_id: 'd0', template_key: null, created_at: now, updated_at: now, ...over };
}

const ACTIVE = dest({ id: 'd1', name: 'n8n ventas', url: 'https://hooks.n8n.cloud/webhook/abc/mai' });
const AUTO = dest({
  id: 'd2',
  name: 'Make',
  url: 'https://hook.us1.make.com/xyz',
  status: 'auto_paused',
  consecutive_failures: 20,
  auto_paused_at: now,
  auto_paused_reason: '20 intentos fallidos seguidos.',
});
const PAUSED = dest({ id: 'd3', name: 'Zapier', url: 'https://hooks.zapier.com/hooks/catch/1/2', status: 'paused' });

function baseRoutes(dests: unknown[], triggers: unknown[]): FetchRoute[] {
  return [
    ({ method, url }) => (method === 'GET' && url === `${base}/registry` ? { body: { api_version: '2026-11-01', events: [], booking_channels: [], limits: { destinations: 20, triggers: 50 } } } : undefined),
    ({ method, url }) => (method === 'GET' && url === `${base}/triggers` ? { body: { triggers } } : undefined),
    ({ method, url }) => (method === 'GET' && url === `${base}/destinations` ? { body: { destinations: dests } } : undefined),
    ({ method, url }) => (method === 'GET' && url === `${base}/summary` ? { body: { triggers: [], destinations: [] } } : undefined),
  ];
}

async function mount(onOpenDeliveries: (f: unknown) => void = () => {}) {
  const host = await d.render(
    d.h(
      OutboundDataProvider,
      { clientId: CLIENT, clientName: 'Gallery', timeZone: 'America/Bogota', catalog: { services: [], staff: [], sites: [] } },
      d.h(DestinationsTab, { onOpenDeliveries }),
    ),
  );
  await d.flush();
  return host;
}

test('list: host visible, status in words, auto-pause reason, «Reanudar» posts /resume', async () => {
  const calls = d.stubFetch(
    ({ method, url }) => (method === 'POST' && url === `${base}/destinations/d2/resume` ? { body: { ...AUTO, status: 'active', auto_paused_at: null, auto_paused_reason: null, consecutive_failures: 0 } } : undefined),
    ...baseRoutes([ACTIVE, AUTO, PAUSED], []),
  );
  const host = await mount();
  const text = d.textOf(host);
  assert.match(text, /hooks\.n8n\.cloud/);
  assert.match(text, /hook\.us1\.make\.com/);
  assert.match(text, /Activo/);
  assert.match(text, /Pausado automáticamente/);
  assert.match(text, /20 intentos fallidos seguidos\./);
  assert.match(text, /Pausado(?! automáticamente)/);
  // «Reanudar» only on the two non-active rows (table + phone list both render in the harness).
  assert.equal(d.all('button', host).filter((b) => d.textOf(b) === 'Reanudar' && /Make|Zapier/.test(b.getAttribute('aria-label') ?? '')).length, 4);
  assert.equal(d.findButton('Reanudar n8n ventas', host), null);

  await d.click(d.getButton('Reanudar Make', host));
  await d.flush();
  assert.ok(calls.some((c) => c.method === 'POST' && c.url === `${base}/destinations/d2/resume`));
  assert.doesNotMatch(d.textOf(host), /20 intentos fallidos seguidos\./, 'row is active again');
  assert.match(d.textOf(document.body), /Destino reanudado/);
});

test('drawer: «Eliminar» disabled with the reason while an ENABLED automatización uses it', async () => {
  d.stubFetch(...baseRoutes([ACTIVE], [trig({ id: 't1', destination_id: 'd1', enabled: true }), trig({ id: 't2', name: 'Otra', destination_id: 'd1', enabled: false })]));
  const host = await mount();
  await d.click(d.getButton('Ver destino: n8n ventas', host));
  const drawer = document.querySelector('[role="dialog"]')!;
  assert.ok(drawer, 'drawer open');
  const del = d.getButton('Eliminar', drawer);
  assert.equal(del.disabled, true);
  assert.match(d.textOf(drawer), /No se puede eliminar: lo usa 1 automatización activa\./);
  assert.match(d.textOf(drawer), /Activa/);
  assert.match(d.textOf(drawer), /Desactivada/);
  assert.match(d.textOf(drawer), /Cómo conectarlo/);
});

test('drawer: delete enabled when only disabled automatizaciones use it; a 409 race shows the server message', async () => {
  const calls = d.stubFetch(
    ({ method, url }) => (method === 'DELETE' && url === `${base}/destinations/d1` ? { status: 409, body: { error: 'Este destino lo usan 1 disparador(es) activo(s). Desactívalos o cámbialos de destino primero.' } } : undefined),
    ...baseRoutes([ACTIVE], [trig({ id: 't2', destination_id: 'd1', enabled: false })]),
  );
  const host = await mount();
  await d.click(d.getButton('Ver destino: n8n ventas', host));
  const drawer = document.querySelector('[role="dialog"]')!;
  const del = d.getButton('Eliminar', drawer);
  assert.equal(del.disabled, false);
  await d.click(del);
  const confirm = document.querySelector('[role="alertdialog"]')!;
  assert.match(d.textOf(confirm), /¿Eliminar este destino\?/);
  await d.click(d.getButton('Eliminar', confirm));
  await d.flush();
  assert.ok(calls.some((c) => c.method === 'DELETE'));
  assert.match(d.textOf(document.querySelector('[role="alertdialog"]')), /disparador\(es\) activo\(s\)/);
});

test('drawer: rotate → confirm explains the 24 h window → one-time secret panel', async () => {
  const later = new Date(Date.now() + 24 * 3600_000).toISOString();
  const calls = d.stubFetch(
    ({ method, url }) =>
      method === 'POST' && url === `${base}/destinations/d1/rotate-secret` ? { body: { destination: { ...ACTIVE, previous_secret_expires_at: later }, secret: 'whsec_NEWSECRET' } } : undefined,
    ...baseRoutes([ACTIVE], []),
  );
  const host = await mount();
  await d.click(d.getButton('Ver destino: n8n ventas', host));
  const drawer = document.querySelector('[role="dialog"]')!;
  await d.click(d.getButton('Rotar clave', drawer));
  const confirm = document.querySelector('[role="alertdialog"]')!;
  assert.match(d.textOf(confirm), /¿Rotar la clave\?/);
  assert.match(d.textOf(confirm), /Durante 24 horas firmamos con las dos/);
  await d.click(d.getButton('Rotar clave', confirm));
  await d.flush();
  assert.ok(calls.some((c) => c.method === 'POST' && c.url.endsWith('/rotate-secret')));
  const panel = document.querySelector('[role="alertdialog"][aria-labelledby="secret-title"]')!;
  assert.ok(panel, 'secret panel');
  assert.equal((panel.querySelector('input[readonly]') as HTMLInputElement).value, 'whsec_NEWSECRET');
  assert.match(d.textOf(panel), /sigue funcionando 24 horas/);
  await d.click(d.getButton('Ya la guardé', panel));
  assert.equal(document.querySelector('[aria-labelledby="secret-title"]'), null);
  assert.match(d.textOf(document.querySelector('[role="dialog"]')), /La clave anterior funciona hasta/);
});

test('drawer: «Enviar prueba» shows the loading label, then the result; a 429 shows the server words', async () => {
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => (release = r));
  let n = 0;
  const routes = baseRoutes([ACTIVE], []);
  d.stubFetch(...routes);
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: string, init?: RequestInit) => {
    if (typeof input === 'string' && input.endsWith('/destinations/d1/test')) {
      n++;
      if (n === 1) {
        await gate;
        return new Response(JSON.stringify({ id: 'dlv_1', status: 'succeeded', last_status_code: 200, last_latency_ms: 120, last_error: null, last_response_excerpt: 'ok', attempt_count: 1 }), { status: 200 });
      }
      return new Response(JSON.stringify({ error: 'Espera unos segundos antes de enviar otra prueba.' }), { status: 429 });
    }
    return real(input, init);
  }) as typeof fetch;
  const host = await mount();
  await d.click(d.getButton('Ver destino: n8n ventas', host));
  const drawer = document.querySelector('[role="dialog"]')!;
  await d.click(d.getButton('Enviar prueba', drawer));
  assert.match(d.textOf(drawer), /Enviando prueba…/);
  release();
  await d.flush();
  assert.match(d.textOf(drawer), /Llegó bien/);
  await d.click(d.getButton('Enviar prueba', drawer));
  await d.flush();
  assert.match(d.textOf(drawer), /Espera unos segundos antes de enviar otra prueba\./);
});

test('new destination: a server 422 renders under the URL field; success shows the secret once', async () => {
  let attempt = 0;
  d.stubFetch(
    ({ method, url, body }) => {
      if (method !== 'POST' || url !== `${base}/destinations`) return undefined;
      attempt++;
      if (attempt === 1) return { status: 422, body: { error: 'La dirección debe empezar por https://.' } };
      return { status: 201, body: { destination: dest({ id: 'd9', ...(body as object) }), secret: 'whsec_CREATED' } };
    },
    ...baseRoutes([], []),
  );
  const host = await mount();
  assert.match(d.textOf(host), /Aún no hay destinos/);
  await d.click(d.getButton('Nuevo destino', host));
  const dialog = document.querySelector('[role="dialog"]')!;
  await d.type(d.getField('Nombre', dialog), 'n8n');
  await d.type(d.getField('Dirección (URL)', dialog), 'http://hooks.example.com/x');
  await d.click(d.getButton('Crear destino', dialog));
  await d.flush();
  const urlLabel = d.all('label', dialog).find((l) => d.textOf(l).startsWith('Dirección (URL)'))!;
  assert.match(d.textOf(urlLabel), /La dirección debe empezar por https:\/\/\./);

  await d.type(d.getField('Dirección (URL)', dialog), 'https://hooks.example.com/x');
  await d.click(d.getButton('Crear destino', dialog));
  await d.flush();
  const panel = document.querySelector('[aria-labelledby="secret-title"]')!;
  assert.ok(panel);
  assert.equal((panel.querySelector('input[readonly]') as HTMLInputElement).value, 'whsec_CREATED');
  await d.click(d.getButton('Ya la guardé', panel));
  assert.equal(document.querySelector('[aria-labelledby="secret-title"]'), null);
  assert.match(d.textOf(host), /hooks\.example\.com/);
});

/** baseRoutes, but GET /summary answered by `summary` (first match wins, so it goes first). */
function routesWithSummary(dests: unknown[], triggers: unknown[], summary: FetchRoute): FetchRoute[] {
  return [(call) => (call.method === 'GET' && call.url === `${base}/summary` ? summary(call) : undefined), ...baseRoutes(dests, triggers)];
}
const SUMMARY_D1 = { id: 'd1', last_delivery_at: now, last_status: 'succeeded', total_7d: 12, succeeded_7d: 12, failed_7d: 0, failed_24h: 0, success_rate_7d: 1 };
const historyErrors = (root: ParentNode) => d.all('[role="alert"]', root).filter((e) => /No se pudo cargar el historial de entregas\./.test(d.textOf(e)));

test('summary failed: list shows ONE «Reintentar» error above the rows; the drawer says it failed (not «Sin envíos»); retry loads it', async () => {
  let attempt = 0;
  d.stubFetch(
    ...routesWithSummary([ACTIVE, PAUSED], [], () => {
      attempt++;
      return attempt <= 2 ? { status: 500, body: { error: 'boom' } } : { body: { triggers: [], destinations: [SUMMARY_D1] } };
    }),
  );
  const host = await mount();
  const errs = historyErrors(host);
  assert.equal(errs.length, 1, 'one error for the whole list');
  assert.ok(d.findButton('Reintentar', errs[0]), 'with a retry');

  await d.click(d.getButton('Ver destino: n8n ventas', host));
  const drawer = document.querySelector('[role="dialog"]')!;
  assert.equal(historyErrors(drawer).length, 1);
  assert.doesNotMatch(d.textOf(drawer), /Sin envíos en los últimos 7 días/);
  await d.click(d.getButton('Reintentar', historyErrors(drawer)[0])); // attempt 2 still fails
  await d.flush();
  assert.equal(historyErrors(drawer).length, 1);
  await d.click(d.getButton('Reintentar', historyErrors(drawer)[0]));
  await d.flush();
  assert.equal(historyErrors(drawer).length, 0);
  assert.match(d.textOf(drawer), /de 12/);
  assert.equal(historyErrors(host).length, 0, 'list error gone too');
});

test('summary loading: list «Último envío» shows «…» and the drawer «Cargando…», never «Sin envíos»', async () => {
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => (release = r));
  d.stubFetch(...baseRoutes([ACTIVE], []));
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: string, init?: RequestInit) => {
    if (typeof input === 'string' && input === `${base}/summary`) {
      await gate;
      return new Response(JSON.stringify({ triggers: [], destinations: [SUMMARY_D1] }), { status: 200 });
    }
    return real(input, init);
  }) as typeof fetch;
  const host = await mount();
  const row = d.getButton('Ver destino: n8n ventas', host).closest('tr')!;
  assert.match(d.textOf(row), /…/);
  assert.doesNotMatch(d.textOf(row), /—/);
  await d.click(d.getButton('Ver destino: n8n ventas', host));
  const drawer = document.querySelector('[role="dialog"]')!;
  const activity = d.all('section', drawer).find((s) => /Últimos 7 días/.test(d.textOf(s)))!;
  assert.match(d.textOf(activity), /Cargando…/);
  assert.doesNotMatch(d.textOf(activity), /Sin envíos/);
  release();
  await d.flush();
  assert.match(d.textOf(activity), /de 12/);
  assert.doesNotMatch(d.textOf(row), /…/);
});

test('drawer: the test-send result lands inside a persistent polite live region', async () => {
  d.stubFetch(
    ({ method, url }) =>
      method === 'POST' && url === `${base}/destinations/d1/test`
        ? { body: { id: 'dlv_1', status: 'succeeded', last_status_code: 200, last_latency_ms: 120, last_error: null, last_response_excerpt: 'ok', attempt_count: 1 } }
        : undefined,
    ...baseRoutes([ACTIVE], []),
  );
  const host = await mount();
  await d.click(d.getButton('Ver destino: n8n ventas', host));
  const drawer = document.querySelector('[role="dialog"]')!;
  const testSection = d.all('section', drawer).find((s) => /Enviar prueba/.test(d.textOf(s)))!;
  const live = testSection.querySelector('[role="status"][aria-live="polite"]')!;
  assert.ok(live, 'live region present before any result');
  assert.equal(d.textOf(live), '');
  await d.click(d.getButton('Enviar prueba', drawer));
  await d.flush();
  assert.match(d.textOf(live), /Llegó bien/);
});

test('drawer focus: cancelling a confirm returns focus to the button that opened it; so does closing the secret panel', async () => {
  const later = new Date(Date.now() + 24 * 3600_000).toISOString();
  d.stubFetch(
    ({ method, url }) =>
      method === 'POST' && url === `${base}/destinations/d1/rotate-secret` ? { body: { destination: { ...ACTIVE, previous_secret_expires_at: later }, secret: 'whsec_X' } } : undefined,
    ...baseRoutes([ACTIVE], []),
  );
  const host = await mount();
  await d.click(d.getButton('Ver destino: n8n ventas', host));
  const drawer = document.querySelector('[role="dialog"]')!;

  const pause = d.getButton('Pausar', drawer);
  pause.focus();
  await d.click(pause);
  await d.click(d.getButton('Cancelar', document.querySelector('[role="alertdialog"]')!));
  await d.flush();
  assert.equal(document.querySelector('[role="alertdialog"]'), null);
  assert.equal(document.activeElement, pause, 'focus back on «Pausar»');

  const rotate = d.getButton('Rotar clave', drawer);
  rotate.focus();
  await d.click(rotate);
  await d.click(d.getButton('Rotar clave', document.querySelector('[role="alertdialog"]')!));
  await d.flush();
  await d.click(d.getButton('Ya la guardé', document.querySelector('[aria-labelledby="secret-title"]')!));
  await d.flush();
  assert.equal(document.activeElement, rotate, 'focus back on «Rotar clave» after the secret panel');
});

test('drawer focus: after a successful delete focus lands on the next row, or «Nuevo destino» when the list empties', async () => {
  const OTHER = dest({ id: 'd4', name: 'Otro', url: 'https://example.com/hook' });
  const removed = new Set<string>();
  d.stubFetch(
    ({ method, url }) => {
      const m = method === 'DELETE' ? url.match(/\/destinations\/(d\d)$/) : null;
      if (!m) return undefined;
      removed.add(m[1]);
      return { body: { ok: true } };
    },
    ...baseRoutes([ACTIVE, OTHER], []),
  );
  const host = await mount();
  async function del(name: string) {
    await d.click(d.getButton(`Ver destino: ${name}`, host));
    const drawer = document.querySelector('[role="dialog"]')!;
    await d.click(d.getButton('Eliminar', drawer));
    await d.click(d.getButton('Eliminar', document.querySelector('[role="alertdialog"]')!));
    await d.flush();
  }
  await del('n8n ventas');
  assert.ok(removed.has('d1'));
  assert.equal(document.querySelector('[role="dialog"]'), null, 'drawer closed');
  assert.equal(document.activeElement?.getAttribute('data-open-key'), 'dest-d4', 'next row has focus');

  await del('Otro');
  assert.match(d.textOf(host), /Aún no hay destinos/);
  assert.equal(document.activeElement?.hasAttribute('data-new-destination'), true, '«Nuevo destino» has focus');
});
