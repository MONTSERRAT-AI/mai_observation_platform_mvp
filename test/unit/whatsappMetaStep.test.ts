import { strict as assert } from 'node:assert';
import { test, after, afterEach } from 'node:test';
import { dom, type FetchCall, type FetchRoute } from './support/dom.js';
import { normalizeMetaTemplate } from '../../src/whatsappMeta/catalog.js';

/**
 * WA-1 — the «Mensaje de WhatsApp» step in happy-dom with the outbound API stubbed: with a connection,
 * the owner picks an approved template from the list (an unusable one is disabled, with its reason),
 * maps the variables (Meta's examples shown), picks an action per button in Spanish, sees the raw
 * payloads only under «Ver detalles técnicos», and the PATCH carries the linked config. Without a
 * connection: «Conecta WhatsApp…» + «Configurar a mano».
 */
const d = await dom();
const { TriggerStepper } = await import('../../web/components/outbound/TriggerStepper.js');
const { OutboundDataProvider } = await import('../../web/components/outbound/OutboundData.js');
after(() => d.cleanup());
afterEach(() => d.cleanup());

const BASE = '/api/outbound/c1';
const catalog = { services: [], staff: [], sites: [] };
const registry = {
  api_version: 'test',
  booking_channels: ['whatsapp'],
  limits: { destinations: 20, triggers: 50 },
  events: [
    {
      type: 'appointment.created',
      label: 'Cita creada',
      description: 'Se reservó una cita nueva.',
      entity: 'appointment',
      fields: [
        { key: 'appointment.id', label: 'ID de la cita', example: '7c1e', personal: false, technical: true },
        { key: 'contact.first_name', label: 'Nombre', example: 'María', personal: true },
        // wa-2: a raw timestamp (Técnico, with its human switch target) and «Hora de la cita».
        { key: 'appointment.starts_at', label: 'Inicio (ISO 8601 con zona)', example: '2025-11-24T10:00:00-05:00', personal: false, technical: true, human: 'appointment.starts_at_time_ampm' },
        { key: 'appointment.starts_at_time_ampm', label: 'Hora de la cita', example: '3:30 p.m.', personal: false },
        { key: 'service.name', label: 'Servicio', example: 'Corte', personal: false },
      ],
      default_fields: ['appointment.id'],
      filter_keys: [],
    },
  ],
  whatsapp: {
    languages: [{ code: 'es', label: 'Español' }],
    default_language: 'es',
    quick_reply_max: 3,
    quick_reply_payload_max: 256,
    quick_reply_tokens: ['{appointment.id}', '{contact.id}'],
    button_actions: [
      { key: 'confirm', label: 'Confirmar la cita', payload: 'confirm:{appointment.id}', entities: ['appointment'] },
      { key: 'change', label: 'Reprogramar o cancelar', payload: 'change:{appointment.id}', entities: ['appointment'] },
      { key: 'none', label: 'Sin acción', payload: null, entities: ['appointment', 'payment', 'conversation'] },
    ],
  },
};
const DEST = {
  id: '11111111-1111-1111-1111-111111111111', name: 'n8n', url: 'https://hooks.n8n.cloud/webhook/abc', status: 'active', consecutive_failures: 0,
  failing_since: null, auto_paused_at: null, auto_paused_reason: null, previous_secret_expires_at: null, created_at: '', updated_at: '',
};
const TRIGGER = {
  id: '22222222-2222-2222-2222-222222222222', name: 'Cita creada → n8n', enabled: true, kind: 'event', event_type: 'appointment.created', filters: {},
  fields: ['appointment.id'], destination_id: DEST.id, template_key: null, schedule: null, payload_type: 'appointment.created', whatsapp_template: null,
  enabled_at: null, review_reason: null, review_flagged_at: null, created_at: '', updated_at: '',
};
const GALLERY = normalizeMetaTemplate({
  id: '7001', name: 'recordatorio_cita', language: 'es', status: 'APPROVED', category: 'UTILITY', parameter_format: 'POSITIONAL',
  components: [
    { type: 'HEADER', format: 'TEXT', text: 'Recordatorio de tu cita' },
    { type: 'BODY', text: 'Hola {{1}}, tu cita de {{2}}.', example: { body_text: [['Juan', 'Corte']] } },
    { type: 'BUTTONS', buttons: [{ type: 'QUICK_REPLY', text: 'Confirmo' }, { type: 'QUICK_REPLY', text: 'Necesito cambiarla' }] },
  ],
})!;
const PHOTO = normalizeMetaTemplate({
  id: '7002', name: 'promo_foto', language: 'es', status: 'APPROVED', category: 'MARKETING', parameter_format: 'POSITIONAL',
  components: [{ type: 'HEADER', format: 'IMAGE' }, { type: 'BODY', text: 'Mira' }],
})!;
const CONNECTED = {
  connected: true, waba_id: '102030405060', waba_name: 'Gallery', token_hint: '…cdef', graph_api_version: 'v25.0', status: 'ok',
  last_checked_at: null, last_error: null, templates_fetched_at: null, templates_error: null, templates_total: 2, templates_approved: 2,
};

const is = (c: FetchCall, method: string, path: string) => c.method === method && c.url.split('?')[0] === `${BASE}${path}`;
function routes(connection: unknown, templates: unknown[]): FetchRoute[] {
  return [
    (c) => (is(c, 'GET', '/registry') ? { body: registry } : undefined),
    (c) => (is(c, 'GET', '/triggers') ? { body: { triggers: [] } } : undefined),
    (c) => (is(c, 'GET', '/destinations') ? { body: { destinations: [DEST] } } : undefined),
    (c) => (is(c, 'GET', '/summary') ? { body: { triggers: [], destinations: [] } } : undefined),
    (c) => (is(c, 'GET', `/triggers/${TRIGGER.id}`) ? { body: TRIGGER } : undefined),
    (c) => (is(c, 'GET', '/whatsapp/templates') ? { body: { connection, templates, refresh_error: null } } : undefined),
    (c) =>
      is(c, 'POST', '/triggers/preview')
        ? { body: { payload: null, message: null, whatsapp: { text: 'Hola María, tu cita de Corte.', header_text: 'Recordatorio de tu cita', buttons: 2, button_labels: ['Confirmo', 'Necesito cambiarla'], to: '57300', reason: null } } }
        : undefined,
    (c) => (is(c, 'PATCH', `/triggers/${TRIGGER.id}`) ? { body: { ...TRIGGER, ...(c.body as object) } } : undefined),
  ];
}

async function mountEdit() {
  await d.render(
    d.h(
      OutboundDataProvider,
      { clientId: 'c1', clientName: 'Gallery', timeZone: 'America/Bogota', catalog },
      d.h(TriggerStepper, { mode: 'edit', triggerId: TRIGGER.id, onDone: () => {}, onCancel: () => {} } as never),
    ),
  );
  await d.flush();
  await d.click(d.getButton('Paso 5: Mensaje de WhatsApp'));
  await d.flush();
}
const text = () => d.textOf(document.body);
const selects = () => d.all<HTMLSelectElement>('select');

test('connected: pick an approved template, map variables, choose actions → PATCH carries the linked config', async () => {
  const calls = d.stubFetch(...routes(CONNECTED, [GALLERY, PHOTO]));
  await mountEdit();
  assert.ok(calls.some((c) => is(c, 'GET', '/whatsapp/templates') && c.url.endsWith('?auto=1')), 'the step asks for an auto refresh');
  await d.click(d.getButton('Agregar mensaje de WhatsApp'));

  // The list: usable first; the image one disabled with its reason.
  const photo = d.getButton(/^Promo foto/);
  assert.equal(photo.disabled, true);
  assert.match(text(), /Tiene una imagen en el encabezado, todavía no se puede usar aquí\./);
  assert.match(text(), /Aprobada/);
  await d.click(d.getButton(/^Recordatorio cita/));

  // Variables with Meta's examples; actions in Spanish; no raw payload outside the details.
  assert.match(text(), /\{\{1\}\}\s*ej\. Juan/);
  assert.match(text(), /\{\{2\}\}\s*ej\. Corte/);
  assert.match(text(), /«Confirmo»/);
  assert.match(text(), /«Necesito cambiarla»/);
  const details = document.querySelector('details');
  const outside = d.textOf(document.body).replace(d.textOf(details), '');
  assert.ok(!/confirm:\{appointment\.id\}/.test(outside.replace(/Ver detalles técnicos[\s\S]*$/, '')), 'no raw payload in the main form');

  const [f1, f2] = selects();
  await d.type(f1, 'contact.first_name');
  await d.type(f2, 'service.name');
  const actionSelects = selects().filter((s) => Array.from(s.options).some((o) => o.value === 'confirm'));
  assert.equal(actionSelects.length, 2);
  assert.deepEqual(Array.from(actionSelects[0].options).map((o) => o.text), ['Elige una acción', 'Confirmar la cita', 'Reprogramar o cancelar', 'Sin acción']);
  await d.type(actionSelects[0], 'confirm');
  await d.type(actionSelects[1], 'none');
  assert.match(text(), /Sin parámetro: Meta envía el texto del botón/);
  assert.match(text(), /confirm:\{appointment\.id\}/, '…shown read-only under «Ver detalles técnicos»');

  await new Promise((r) => setTimeout(r, 450));
  await d.flush();
  assert.match(text(), /Hola María, tu cita de Corte\./, 'the phone preview');

  await d.click(d.getButton('Paso 6: Probar y activar'));
  await d.click(d.getButton('Guardar cambios'));
  await d.flush();
  const patch = calls.find((c) => is(c, 'PATCH', `/triggers/${TRIGGER.id}`));
  const wa = (patch?.body as { whatsapp_template: Record<string, unknown> }).whatsapp_template;
  assert.equal(wa.source, 'meta');
  assert.equal(wa.template_id, '7001');
  assert.deepEqual(wa.buttons, [
    { index: 0, type: 'QUICK_REPLY', text: 'Confirmo', action: 'confirm' },
    { index: 1, type: 'QUICK_REPLY', text: 'Necesito cambiarla', action: 'none' },
  ]);
  assert.deepEqual(wa.body_params, [
    { index: 1, field: 'contact.first_name', fallback: null },
    { index: 2, field: 'service.name', fallback: null },
  ]);
});

test('no connection: «Conecta WhatsApp…» linking to Integraciones, plus «Configurar a mano» (hooks-3 form)', async () => {
  d.stubFetch(...routes({ connected: false }, []));
  await mountEdit();
  assert.match(text(), /Conecta WhatsApp para elegir tus plantillas aprobadas/);
  const link = d.getButton('Conectar WhatsApp') as unknown as HTMLAnchorElement;
  assert.equal(link.getAttribute('href'), '/clients/c1/integraciones');
  await d.click(d.getButton('Configurar a mano'));
  assert.ok(d.getField('Nombre de la plantilla'), 'the hooks-3 manual form');
  assert.ok(d.getField('Texto aprobado'));
});

// ── wa-2: the picker grid and the variable menu ──────────────────────────────

test('wa-2 grid: one preview card per template (compact bubble with Meta examples, name, language · category, status)', async () => {
  d.stubFetch(...routes(CONNECTED, [GALLERY, PHOTO]));
  await mountEdit();
  await d.click(d.getButton('Agregar mensaje de WhatsApp'));
  const grid = document.querySelector('[data-testid="wa-template-grid"]')!;
  assert.ok(grid, 'a grid, not a text list');
  assert.match(grid.className, /grid-cols-1/, '1 column on phones');
  assert.match(grid.className, /sm:grid-cols-2/);
  assert.match(grid.className, /xl:grid-cols-3/);
  const cards = d.all<HTMLButtonElement>('li > button', grid);
  assert.equal(cards.length, 2);
  const gallery = cards.find((c) => /^Recordatorio cita/.test(d.textOf(c)))!;
  const bubble = gallery.querySelector('[data-testid="wa-bubble"]')!;
  assert.equal(d.textOf(bubble.querySelector('[data-testid="wa-preview-header"]')), 'Recordatorio de tu cita');
  assert.equal(d.textOf(bubble.querySelector('[data-testid="wa-preview-text"]')), 'Hola Juan, tu cita de Corte.', "filled with Meta's examples");
  assert.deepEqual(Array.from(bubble.querySelector('[data-testid="wa-preview-buttons"]')!.children).map((b) => d.textOf(b)), ['Confirmo', 'Necesito cambiarla']);
  assert.match(d.textOf(gallery), /Español · Utilidad/);
  assert.match(d.textOf(gallery), /Aprobada/);
  // Unusable: listed, greyed, its Spanish reason on the card, not selectable.
  const photo = cards.find((c) => /^Promo foto/.test(d.textOf(c)))!;
  assert.equal(photo.disabled, true);
  assert.match(photo.className, /opacity-60/);
  assert.match(d.textOf(photo), /Tiene una imagen en el encabezado, todavía no se puede usar aquí\./);
  assert.equal(d.textOf(photo.querySelector('[data-testid="wa-preview-media"]')), 'Imagen');
  await d.click(photo);
  assert.ok(document.querySelector('[data-testid="wa-template-grid"]'), 'clicking an unusable card picks nothing');
  // While picking there is no empty phone preview beside the grid.
  assert.equal(document.querySelector('figure[aria-label="Vista previa"]'), null);
});

test('wa-2 grid: search narrows the cards; selecting one behaves as before (chosen + full-size preview with real data)', async () => {
  d.stubFetch(...routes(CONNECTED, [GALLERY, PHOTO]));
  await mountEdit();
  await d.click(d.getButton('Agregar mensaje de WhatsApp'));
  await d.type(document.querySelector('input[type="search"]'), 'promo');
  assert.deepEqual(d.all('[data-testid="wa-template-grid"] li > button').map((c) => d.textOf(c).split(' ')[0]), ['Promo']);
  await d.type(document.querySelector('input[type="search"]'), '');
  await d.click(d.getButton(/^Recordatorio cita/));
  assert.equal(document.querySelector('[data-testid="wa-template-grid"]'), null, 'the grid gives way to the chosen template');
  assert.match(text(), /Plantilla elegida|Recordatorio cita/);
  await new Promise((r) => setTimeout(r, 450));
  await d.flush();
  const fig = document.querySelector('figure[aria-label="Vista previa"]')!;
  assert.ok(fig, 'the full-size preview');
  assert.equal(d.textOf(fig.querySelector('[data-testid="wa-preview-text"]')), 'Hola María, tu cita de Corte.', 'real data from the preview route');
  assert.equal(d.textOf(fig.querySelector('[data-testid="wa-preview-header"]')), 'Recordatorio de tu cita');
});

test('wa-2 menu: «Para el cliente» with examples first, raw fields under «Técnico»; an ISO pick warns and switches in one click', async () => {
  d.stubFetch(...routes(CONNECTED, [GALLERY]));
  await mountEdit();
  await d.click(d.getButton('Agregar mensaje de WhatsApp'));
  await d.click(d.getButton(/^Recordatorio cita/));
  const [f1] = selects();
  const groups = Array.from(f1.querySelectorAll('optgroup')).map((g) => [g.label, Array.from(g.querySelectorAll('option')).map((o) => o.text)]);
  assert.deepEqual(groups, [
    ['Para el cliente', ['Nombre (María)', 'Hora de la cita (3:30 p.m.)', 'Servicio (Corte)']],
    ['Técnico (formato de sistema)', ['ID de la cita', 'Inicio (ISO 8601 con zona)']],
  ]);
  assert.equal(document.querySelector('[data-testid="wa-raw-time-warning"]'), null);

  await d.type(f1, 'appointment.starts_at');
  const warning = document.querySelector('[data-testid="wa-raw-time-warning"]')!;
  assert.ok(warning, 'the warning under the variable');
  assert.match(d.textOf(warning), /Así lo verá el cliente: 2025-11-24T10:00:00-05:00\. ¿Querías la hora de la cita\?/);
  await d.click(d.getButton('Usar «Hora de la cita»', warning));
  assert.equal(selects()[0].value, 'appointment.starts_at_time_ampm', 'switched');
  assert.equal(document.querySelector('[data-testid="wa-raw-time-warning"]'), null, 'and the warning is gone');
});

test('wa-2 menu: the hooks-3 manual form gets the same groups and the same ISO warning', async () => {
  d.stubFetch(...routes({ connected: false }, []));
  await mountEdit();
  await d.click(d.getButton('Configurar a mano'));
  await d.type(d.getField('Texto aprobado') as unknown as HTMLTextAreaElement, 'Tu cita es a las {{1}}');
  const sel = selects().find((x) => x.querySelector('optgroup'))!;
  assert.deepEqual(Array.from(sel.querySelectorAll('optgroup')).map((g) => g.label), ['Para el cliente', 'Técnico (formato de sistema)']);
  await d.type(sel, 'appointment.starts_at');
  const warning = document.querySelector('[data-testid="wa-raw-time-warning"]')!;
  assert.ok(warning);
  await d.click(d.getButton('Usar «Hora de la cita»', warning));
  assert.equal(selects().find((x) => x.querySelector('optgroup'))!.value, 'appointment.starts_at_time_ampm');
});
