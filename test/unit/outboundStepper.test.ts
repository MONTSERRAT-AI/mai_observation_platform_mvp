import { strict as assert } from 'node:assert';
import { test, after, afterEach } from 'node:test';
import { dom, type FetchCall, type FetchRoute } from './support/dom.js';

/**
 * hooks-2 — the «Nueva automatización» stepper end to end in happy-dom, with the outbound API
 * stubbed: the happy path (event → filter → destination → fields + live preview → test → activate),
 * the inline destination create with its blocking one-time secret, a server 422 under the URL
 * field, and edit mode (note + PATCH without event_type).
 */
const d = await dom();
const { TriggerStepper } = await import('../../web/components/outbound/TriggerStepper.js');
const { OutboundDataProvider } = await import('../../web/components/outbound/OutboundData.js');
after(() => d.cleanup());
afterEach(() => d.cleanup());

const BASE = '/api/outbound/c1';
const catalog = {
  services: [{ id: 's1', name: 'Corte', active: true }],
  staff: [{ id: 'p1', name: 'Paola', active: true }],
  sites: [{ id: 'x1', name: 'Centro', active: true }],
};
const registry = {
  api_version: '2026-11-01',
  booking_channels: ['whatsapp', 'agenda'],
  limits: { destinations: 20, triggers: 50 },
  events: [
    {
      type: 'appointment.created',
      label: 'Cita creada',
      description: 'Se reservó una cita nueva.',
      entity: 'appointment',
      fields: [
        { key: 'appointment.id', label: 'ID de la cita', example: '7c1e', personal: false },
        { key: 'appointment.starts_at', label: 'Inicio', example: '2026', personal: false },
        { key: 'contact.name', label: 'Nombre del contacto', example: 'María', personal: true },
      ],
      default_fields: ['appointment.id', 'appointment.starts_at'],
      filter_keys: ['booking_channel', 'service_id', 'staff_id', 'site_id'],
    },
    {
      type: 'payment.recorded',
      label: 'Cobro registrado',
      description: 'Se registró un cobro.',
      entity: 'payment',
      fields: [{ key: 'payment.id', label: 'ID del cobro', example: '2c', personal: false }],
      default_fields: ['payment.id'],
      filter_keys: [],
    },
  ],
};
const DEST = {
  id: '11111111-1111-1111-1111-111111111111',
  name: 'n8n',
  url: 'https://hooks.n8n.cloud/webhook/abc',
  status: 'active',
  consecutive_failures: 0,
  failing_since: null,
  auto_paused_at: null,
  auto_paused_reason: null,
  previous_secret_expires_at: null,
  created_at: '2026-11-01T00:00:00Z',
  updated_at: '2026-11-01T00:00:00Z',
};
const TRIGGER = {
  id: '22222222-2222-2222-2222-222222222222',
  name: 'Cita creada → n8n',
  enabled: true,
  kind: 'event',
  event_type: 'appointment.created',
  filters: { booking_channel: ['whatsapp'] },
  fields: ['appointment.id'],
  destination_id: DEST.id,
  template_key: null,
  created_at: '2026-11-01T00:00:00Z',
  updated_at: '2026-11-01T00:00:00Z',
};
const okTest = {
  id: 'dlv_1',
  status: 'succeeded',
  last_status_code: 200,
  last_latency_ms: 120,
  last_error: null,
  last_response_excerpt: '{"ok":true}',
  is_test: true,
};

const is = (c: FetchCall, method: string, path: string) => c.method === method && c.url.split('?')[0] === `${BASE}${path}`;

function baseRoutes(destinations: unknown[] = [DEST]): FetchRoute[] {
  return [
    (c) => (is(c, 'GET', '/registry') ? { body: registry } : undefined),
    (c) => (is(c, 'GET', '/triggers') ? { body: { triggers: [] } } : undefined),
    (c) => (is(c, 'GET', '/destinations') ? { body: { destinations } } : undefined),
    (c) => (is(c, 'GET', '/summary') ? { body: { triggers: [], destinations: [] } } : undefined),
    (c) =>
      is(c, 'POST', '/triggers/preview')
        ? { body: { payload: { type: (c.body as { event_type: string }).event_type, data: { fields: (c.body as { fields: string[] }).fields } }, message: null } }
        : undefined,
  ];
}

const wait = (ms: number) => d.act(async () => void (await new Promise((r) => setTimeout(r, ms))));
const text = () => d.textOf(document.body);

async function mount(props: Record<string, unknown>) {
  const done: unknown[] = [];
  let cancelled = 0;
  await d.render(
    d.h(
      OutboundDataProvider,
      { clientId: 'c1', clientName: 'Barbería', timeZone: 'America/Bogota', catalog },
      d.h(TriggerStepper, { mode: 'create', onDone: (t: unknown) => void done.push(t), onCancel: () => void cancelled++, ...props } as never),
    ),
  );
  await d.flush();
  return { done, cancelled: () => cancelled };
}

const currentStep = () => d.textOf(document.querySelector('[aria-current="step"]'));

test('happy path: event → WhatsApp → destination → preview → test → «Activar» → POST /triggers', async () => {
  const calls = d.stubFetch(
    ...baseRoutes(),
    (c) => (is(c, 'POST', `/destinations/${DEST.id}/test`) ? { body: okTest } : undefined),
    (c) => (is(c, 'POST', '/triggers') ? { status: 201, body: { ...TRIGGER, ...(c.body as object), id: 't-new' } } : undefined),
  );
  const { done } = await mount({});

  // Step 1: blocked until an event is chosen. No anchors in this registry → no «Programados» group.
  assert.match(currentStep(), /Paso 1: ¿Cuándo\?/);
  assert.ok(!/próximamente/.test(text()), 'the hooks-2 placeholder is gone');
  await d.click(d.getButton('Siguiente'));
  assert.match(text(), /Elige qué evento quieres avisar\./);
  await d.click(d.getField('Cita creada'));
  await d.click(d.getButton('Siguiente'));

  // Step 2: the live summary sentence follows the channel choice.
  assert.match(currentStep(), /¿Para cuáles\?/);
  const sentence = () => d.textOf(document.querySelector('[data-testid="summary-sentence"]'));
  assert.equal(sentence(), 'Citas creadas por cualquier canal, de cualquier servicio');
  assert.ok(!/Sede/.test(text()), 'one site → no «Sede» filter');
  await d.click(d.getButton(/^✓?WhatsApp$/));
  assert.equal(sentence(), 'Citas creadas por WhatsApp, de cualquier servicio');
  await d.click(d.getButton('Siguiente'));

  // Step 3: existing destination.
  assert.match(currentStep(), /¿A dónde\?/);
  await d.click(d.getButton('Siguiente'));
  assert.match(text(), /Elige un destino o crea uno nuevo\./);
  assert.match(text(), /hooks\.n8n\.cloud/);
  assert.match(text(), /Activo/);
  await d.click(d.getField('n8n'));
  await d.click(d.getButton('Siguiente'));

  // Step 4: defaults checked, personal field marked, preview rendered and re-requested on change.
  assert.match(currentStep(), /¿Qué datos\?/);
  assert.match(text(), /Datos personales/);
  assert.equal(d.getField('Inicio').checked, true);
  assert.equal(d.getField('Nombre del contacto').checked, false);
  await wait(350);
  await d.flush();
  const previews = () => calls.filter((c) => is(c, 'POST', '/triggers/preview'));
  assert.equal(previews().length, 1);
  assert.deepEqual(previews()[0].body, { event_type: 'appointment.created', fields: ['appointment.id', 'appointment.starts_at'] });
  assert.match(text(), /"appointment\.starts_at"/);
  assert.match(text(), /Así se verá cada envío\./);
  assert.match(text(), /Ejemplo con tu registro más reciente\. No se envía nada\./);
  await d.click(d.getField('Nombre del contacto'));
  await wait(350);
  await d.flush();
  assert.equal(previews().length, 2);
  assert.deepEqual((previews()[1].body as { fields: string[] }).fields, ['appointment.id', 'appointment.starts_at', 'contact.name']);
  assert.match(text(), /"contact\.name"/);
  await d.click(d.getButton('Siguiente'));

  // hooks-3: the optional «Mensaje de WhatsApp» step (appointment triggers) — skipped here.
  assert.match(currentStep(), /Mensaje de WhatsApp/);
  assert.ok(d.findButton('Agregar mensaje de WhatsApp'));
  await d.click(d.getButton('Siguiente'));

  // Step 5: name prefilled; «Activar sin probar» before the test, «Activar» after a good one.
  assert.match(currentStep(), /Probar y activar/);
  assert.equal(d.getField('Nombre').value, 'Cita creada → n8n');
  assert.ok(d.findButton('Activar sin probar'));
  await d.click(d.getButton('Enviar prueba'));
  await d.flush();
  const testCall = calls.find((c) => is(c, 'POST', `/destinations/${DEST.id}/test`));
  assert.deepEqual(testCall?.body, { event_type: 'appointment.created', fields: ['appointment.id', 'appointment.starts_at', 'contact.name'] });
  assert.match(text(), /Llegó bien/);
  assert.match(text(), /200/);
  assert.equal(d.findButton('Activar sin probar'), null);
  await d.click(d.getButton(/^Activar$/));
  await d.flush();

  const post = calls.find((c) => is(c, 'POST', '/triggers'));
  assert.deepEqual(post?.body, {
    name: 'Cita creada → n8n',
    event_type: 'appointment.created',
    destination_id: DEST.id,
    fields: ['appointment.id', 'appointment.starts_at', 'contact.name'],
    filters: { booking_channel: ['whatsapp'] },
    enabled: true,
  });
  assert.equal(done.length, 1);
  assert.equal((done[0] as { id: string }).id, 't-new');
});

test('step 4 preview: a short sr-only live message, the JSON outside any live region', async () => {
  d.stubFetch(...baseRoutes());
  await mount({});
  await d.click(d.getField('Cita creada'));
  await d.click(d.getButton('Siguiente'));
  await d.click(d.getButton('Siguiente'));
  await d.click(d.getField('n8n'));
  await d.click(d.getButton('Siguiente'));
  await wait(350);
  await d.flush();
  const live = document.querySelector('[data-testid="preview-live"]')!;
  assert.equal(d.textOf(live), 'Vista previa actualizada: 2 datos');
  assert.match(text(), /"appointment\.starts_at"/);
  const liveRegions = Array.from(document.querySelectorAll('[aria-live], [role="status"]'));
  assert.ok(liveRegions.every((r) => !/appointment\.starts_at/.test(r.textContent ?? '')), 'no live region holds the JSON');
  await d.click(d.getField('Nombre del contacto'));
  await wait(350);
  await d.flush();
  assert.equal(document.querySelector('[data-testid="preview-live"]'), live, 'the live message stays mounted');
  assert.equal(d.textOf(live), 'Vista previa actualizada: 3 datos');
});

test('a destination changed while the test is in flight: the result does not count and is marked stale', async () => {
  const OTHER = { ...DEST, id: '44444444-4444-4444-4444-444444444444', name: 'Make', url: 'https://hook.make.com/y' };
  d.stubFetch(...baseRoutes([DEST, OTHER]), (c) => (is(c, 'POST', `/destinations/${DEST.id}/test`) ? { body: okTest } : undefined));
  // Hold the test send until released, to act while it is pending.
  const stubbed = globalThis.fetch;
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => (release = r));
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith('/test')) await gate;
    return stubbed(input, init);
  }) as typeof fetch;

  await mount({});
  await d.click(d.getField('Cita creada'));
  await d.click(d.getButton('Siguiente'));
  await d.click(d.getButton('Siguiente'));
  await d.click(d.getField('n8n'));
  await d.click(d.getButton('Siguiente'));
  await d.click(d.getButton('Siguiente'));
  await d.click(d.getButton('Siguiente'));
  assert.match(currentStep(), /Probar y activar/);
  const live = document.querySelector('[data-testid="test-result-live"]')!;
  assert.equal(live.getAttribute('role'), 'status');

  const testBtn = d.getButton('Enviar prueba');
  testBtn.focus();
  await d.click(testBtn);
  // While sending: still focusable (aria-disabled, not disabled) and focus stays on it.
  const sending = d.getButton('Enviando prueba…');
  assert.ok(sending === testBtn, 'same button element');
  assert.equal(sending.disabled, false);
  assert.equal(sending.getAttribute('aria-disabled'), 'true');
  await d.expectFocus(sending, 'focus stays on the sending button');

  // The owner switches to «Make» during the send, then the reply for n8n lands.
  await d.click(d.getButton('Cambiar: A dónde'));
  await d.click(d.getField('Make'));
  await d.click(d.getButton('Paso 6: Probar y activar'));
  release();
  await d.flush();

  assert.match(text(), /Llegó bien/);
  assert.match(text(), /Cambiaste algo después de la prueba\. Envía otra para confirmar\./);
  assert.ok(d.findButton('Activar sin probar'), 'Make was never tested');
  assert.equal(document.querySelector('[data-testid="test-result-live"]')?.getAttribute('role'), 'status');
});

test('a server 422 on activate is shown verbatim with a way back to its step; 429 on test is shown', async () => {
  d.stubFetch(
    ...baseRoutes(),
    (c) => (is(c, 'POST', `/destinations/${DEST.id}/test`) ? { status: 429, body: { error: 'Espera unos segundos antes de enviar otra prueba.' } } : undefined),
    (c) => (is(c, 'POST', '/triggers') ? { status: 422, body: { error: 'Hay un servicio en los filtros que no es de este negocio.' } } : undefined),
  );
  const { done } = await mount({});
  await d.click(d.getField('Cobro registrado'));
  await d.click(d.getButton('Siguiente'));
  assert.match(text(), /Este evento no tiene filtros; avisamos siempre\./);
  await d.click(d.getButton('Siguiente'));
  await d.click(d.getField('n8n'));
  await d.click(d.getButton('Siguiente'));
  await d.click(d.getButton('Siguiente'));
  await d.click(d.getButton('Enviar prueba'));
  await d.flush();
  assert.match(text(), /Espera unos segundos antes de enviar otra prueba\./);
  await d.click(d.getButton('Activar sin probar'));
  await d.flush();
  assert.match(text(), /Hay un servicio en los filtros que no es de este negocio\./);
  assert.equal(done.length, 0);
  await d.click(d.getButton('Ir a «¿Para cuáles?»'));
  assert.match(currentStep(), /¿Para cuáles\?/);
});

test('inline destination create: the secret panel blocks until «Ya la guardé», then the new destination is selected', async () => {
  const NEW = { ...DEST, id: '33333333-3333-3333-3333-333333333333', name: 'Make', url: 'https://hook.make.com/x' };
  const calls = d.stubFetch(
    ...baseRoutes([]),
    (c) => (is(c, 'POST', '/destinations') ? { status: 201, body: { destination: NEW, secret: 'whsec_abc' } } : undefined),
  );
  await mount({});
  await d.click(d.getField('Cita creada'));
  await d.click(d.getButton('Siguiente'));
  await d.click(d.getButton('Siguiente'));
  assert.match(text(), /Aún no tienes destinos/);
  await d.type(d.getField('Nombre'), 'Make');
  await d.type(d.getField('Dirección (URL)'), 'https://hook.make.com/x');
  await d.click(d.getButton('Crear destino'));
  await d.flush();
  assert.deepEqual(calls.find((c) => is(c, 'POST', '/destinations'))?.body, { name: 'Make', url: 'https://hook.make.com/x' });

  const dialog = document.querySelector('[role="alertdialog"]');
  assert.ok(dialog, 'secret panel open');
  assert.equal((dialog!.querySelector('input[readonly]') as HTMLInputElement).value, 'whsec_abc');
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await d.flush();
  assert.ok(document.querySelector('[role="alertdialog"]'), 'Escape does not dismiss it');
  await d.click(d.getButton('Ya la guardé'));
  assert.equal(document.querySelector('[role="alertdialog"]'), null);
  assert.equal(d.getField('Make').checked, true, 'new destination selected');
  await d.click(d.getButton('Siguiente'));
  assert.match(currentStep(), /¿Qué datos\?/);
});

test('a server 422 on inline destination create renders under the URL field', async () => {
  d.stubFetch(
    ...baseRoutes([]),
    (c) => (is(c, 'POST', '/destinations') ? { status: 422, body: { error: 'La dirección debe empezar con https://' } } : undefined),
  );
  await mount({});
  await d.click(d.getField('Cita creada'));
  await d.click(d.getButton('Siguiente'));
  await d.click(d.getButton('Siguiente'));
  await d.type(d.getField('Nombre'), 'Make');
  await d.type(d.getField('Dirección (URL)'), 'http://hook.make.com/x');
  await d.click(d.getButton('Crear destino'));
  await d.flush();
  const urlLabel = Array.from(document.querySelectorAll('label')).find((l) => /Dirección \(URL\)/.test(l.textContent ?? ''));
  assert.match(d.textOf(urlLabel!.querySelector('[role="alert"]')), /La dirección debe empezar con https:\/\//);
  assert.equal(document.querySelector('[role="alertdialog"]'), null);
});

test('edit mode: shows the note, loads values, and PATCHes without event_type or enabled', async () => {
  const calls = d.stubFetch(
    ...baseRoutes(),
    (c) => (is(c, 'GET', `/triggers/${TRIGGER.id}`) ? { body: TRIGGER } : undefined),
    (c) => (is(c, 'PATCH', `/triggers/${TRIGGER.id}`) ? { body: { ...TRIGGER, ...(c.body as object) } } : undefined),
  );
  const { done } = await mount({ mode: 'edit', triggerId: TRIGGER.id });
  assert.match(text(), /Editar automatización/);
  assert.match(text(), /Los cambios aplican a lo que pase desde ahora\./);
  assert.match(text(), /El evento no se puede cambiar/);
  // Every step reachable from the nav.
  await d.click(d.getButton('Paso 2: ¿Para cuáles?'));
  assert.equal(d.getButton(/^✓?WhatsApp$/).getAttribute('aria-pressed'), 'true');
  await d.click(d.getButton(/^✓?WhatsApp$/));
  await d.click(d.getButton('Paso 6: Probar y activar'));
  assert.equal(d.getField('Nombre').value, TRIGGER.name);
  await d.click(d.getButton('Guardar cambios'));
  await d.flush();
  const patch = calls.find((c) => is(c, 'PATCH', `/triggers/${TRIGGER.id}`));
  // hooks-3: an appointment trigger's PATCH carries its WhatsApp template (null = none).
  assert.deepEqual(patch?.body, { name: TRIGGER.name, destination_id: DEST.id, fields: ['appointment.id'], filters: {}, whatsapp_template: null });
  assert.equal(done.length, 1);
});

test('edit mode: a missing trigger shows a not-found state with a way back', async () => {
  d.stubFetch(...baseRoutes(), (c) => (is(c, 'GET', '/triggers/nope') ? { status: 404, body: { error: 'No encontrado.' } } : undefined));
  const m = await mount({ mode: 'edit', triggerId: 'nope' });
  assert.match(text(), /No encontramos esta automatización/);
  await d.click(d.getButton('Volver a la lista'));
  assert.equal(m.cancelled(), 1);
});
