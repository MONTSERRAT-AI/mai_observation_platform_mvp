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
