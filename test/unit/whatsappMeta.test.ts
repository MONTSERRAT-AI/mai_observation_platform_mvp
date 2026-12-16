import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { mock, test } from 'node:test';
import { logger } from '../../src/logger.js';
import { actionForPayload, actionsForEntity, BUTTON_ACTIONS } from '../../src/outbound/buttonActions.js';
import { buildWhatsappMessage, parseWhatsappTemplate, renderTemplateText, type WhatsappTemplate } from '../../src/outbound/whatsapp.js';
import { renderSentTemplate } from '../../src/outbound/conversationRecord.js';
import { normalizeMetaTemplate, UNUSABLE, type MetaTemplateView } from '../../src/whatsappMeta/catalog.js';
import {
  assertGetOnly,
  checkConnection,
  classifyMetaError,
  fetchTemplates,
  MetaApiError,
  META_ERROR_MESSAGE,
  safeNextUrl,
  type MetaClientDeps,
  type MetaTransport,
} from '../../src/whatsappMeta/client.js';
import { linkManualTemplate, resolveLinkedConfig, REVIEW, reviewReason } from '../../src/whatsappMeta/link.js';

/**
 * WA-1 — WhatsApp templates from Meta, the PURE parts: the GET-only Graph client (pagination,
 * retries, error mapping, the token never logged or serialized), catalog normalization and the
 * usable rules, the button-action registry, payload building with actions, validation against the
 * snapshot, «Necesita revisión», and the manual → linked conversion. Meta is mocked; no network.
 */

const TOKEN = 'EAAGtesttokenSECRET0123456789abcdefXYZ';
const CREDS = { accessToken: TOKEN, graphApiVersion: 'v25.0' };
const WABA = '102030405060';

type Call = { url: string; init: Parameters<MetaTransport>[1] };
function deps(responses: Array<{ status: number; body: unknown; trace?: string } | Error>): { d: MetaClientDeps; calls: Call[]; sleeps: number[] } {
  const calls: Call[] = [];
  const sleeps: number[] = [];
  let i = 0;
  return {
    calls,
    sleeps,
    d: {
      transport: async (url, init) => {
        assertGetOnly(init);
        calls.push({ url, init });
        const r = responses[Math.min(i++, responses.length - 1)];
        if (r instanceof Error) throw r;
        return new Response(JSON.stringify(r.body), { status: r.status, headers: r.trace ? { 'x-fb-trace-id': r.trace } : {} });
      },
      sleep: async (ms) => void sleeps.push(ms),
      random: () => 0.5,
    },
  };
}

// ── Meta client ───────────────────────────────────────────────────────────────

test('GET only: the guard refuses any other verb or a body, and the module never names another verb', () => {
  assert.doesNotThrow(() => assertGetOnly({ method: 'GET' }));
  for (const method of ['POST', 'DELETE', 'PUT', 'PATCH', undefined]) assert.throws(() => assertGetOnly({ method }), /only GET/);
  assert.throws(() => assertGetOnly({ method: 'GET', body: '{}' }), /only GET/);
  const src = readFileSync(new URL('../../src/whatsappMeta/client.ts', import.meta.url), 'utf8');
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  assert.ok(!/['"](POST|PUT|PATCH|DELETE)['"]/.test(code.replace(/assertGetOnly[\s\S]*?\n\}/, '')), 'no other HTTP verb in the client');
  assert.ok(!/method:\s*init\.method|method:\s*opts/.test(code), 'the verb is never taken from a caller');
});

test('every request: GET, token in the Authorization header only, never in the URL', async () => {
  const { d, calls } = deps([{ status: 200, body: { id: WABA, name: 'Gallery' } }, { status: 200, body: { data: [] } }]);
  const waba = await checkConnection(CREDS, WABA, d);
  assert.deepEqual(waba, { id: WABA, name: 'Gallery' });
  assert.equal(calls.length, 2);
  for (const c of calls) {
    assert.equal(c.init.method, 'GET');
    assert.equal(c.init.headers.Authorization, `Bearer ${TOKEN}`);
    assert.ok(!c.url.includes(TOKEN));
    assert.ok(c.url.startsWith('https://graph.facebook.com/v25.0/'));
  }
  assert.match(calls[0].url, new RegExp(`/${WABA}\\?fields=id%2Cname$`));
  assert.match(calls[1].url, new RegExp(`/${WABA}/message_templates\\?limit=1&fields=id$`));
});

test('pagination follows paging.next (graph.facebook.com only) and strips any token Meta echoes', async () => {
  const next = `https://graph.facebook.com/v25.0/${WABA}/message_templates?after=QVFI&access_token=${TOKEN}&limit=100`;
  const { d, calls } = deps([
    { status: 200, body: { data: [{ id: '1' }, { id: '2' }], paging: { cursors: { after: 'QVFI' }, next } } },
    { status: 200, body: { data: [{ id: '3' }], paging: { cursors: { after: 'END' } } } },
  ]);
  const all = await fetchTemplates(CREDS, WABA, d);
  assert.deepEqual(all, [{ id: '1' }, { id: '2' }, { id: '3' }]);
  assert.equal(calls.length, 2);
  assert.match(calls[0].url, /fields=id%2Cname%2Clanguage%2Cstatus%2Ccategory%2Cparameter_format%2Ccomponents/);
  assert.ok(calls[1].url.includes('after=QVFI'));
  assert.ok(!calls[1].url.includes('access_token'), 'the token stays in the header');
  assert.equal(safeNextUrl('https://evil.example/v25.0/1/message_templates?after=x'), null, 'another host is never followed');
  assert.equal(safeNextUrl(42), null);
});

test('retries: 5xx and 429 with backoff (3 attempts), network errors too; a 4xx is final', async () => {
  const ok = deps([{ status: 500, body: {} }, { status: 503, body: {} }, { status: 200, body: { id: WABA, name: null } }]);
  // checkConnection makes 2 requests; the first succeeds on its 3rd attempt, the second reuses the last 200.
  await checkConnection(CREDS, WABA, ok.d);
  assert.equal(ok.calls.length, 4);
  assert.deepEqual(ok.sleeps, [500, 1000]);

  const limited = deps([{ status: 429, body: { error: { code: 4 } } }]);
  await assert.rejects(checkConnection(CREDS, WABA, limited.d), (e: MetaApiError) => e.kind === 'rate_limited');
  assert.equal(limited.calls.length, 3);

  const net = deps([new TypeError('fetch failed'), { status: 200, body: { id: WABA } }]);
  await checkConnection(CREDS, WABA, net.d);
  assert.equal(net.calls.length, 3);

  const final = deps([{ status: 400, body: { error: { code: 100, error_subcode: 33 } } }]);
  await assert.rejects(checkConnection(CREDS, WABA, final.d), (e: MetaApiError) => e.kind === 'no_access');
  assert.equal(final.calls.length, 1, 'no retry on a 4xx');
});

test('Meta errors → Spanish: invalid/expired token, missing permission, no access to the WABA, wrong WABA id', async () => {
  assert.equal(classifyMetaError(401, { error: { code: 190, error_subcode: 463 } }), 'token_invalid');
  assert.equal(classifyMetaError(403, { error: { code: 200 } }), 'missing_permission');
  assert.equal(classifyMetaError(400, { error: { code: 10 } }), 'missing_permission');
  assert.equal(classifyMetaError(400, { error: { code: 100, error_subcode: 33 } }), 'no_access');
  assert.equal(classifyMetaError(400, { error: { code: 100, message: 'Tried accessing nonexisting field (name) on node type (WhatsAppBusinessPhoneNumber)' } }), 'wrong_waba');
  assert.equal(classifyMetaError(429, null), 'rate_limited');
  assert.equal(classifyMetaError(502, null), 'unavailable');
  assert.match(META_ERROR_MESSAGE.token_invalid, /no es válido o venció/);
  assert.match(META_ERROR_MESSAGE.missing_permission, /whatsapp_business_management/);
  assert.match(META_ERROR_MESSAGE.no_access, /no tiene acceso a esa cuenta/);
  assert.match(META_ERROR_MESSAGE.wrong_waba, /no es de una cuenta de WhatsApp Business/);
  // A malformed id never reaches Meta.
  const { d, calls } = deps([{ status: 200, body: {} }]);
  await assert.rejects(checkConnection(CREDS, '12ab', d), (e: MetaApiError) => e.kind === 'wrong_waba');
  assert.equal(calls.length, 0);
});

test('the token is never logged, nor in an error, its message or its JSON', async () => {
  const lines: string[] = [];
  const spy = mock.method(logger, 'warn', (...args: unknown[]) => void lines.push(JSON.stringify(args)));
  try {
    const { d } = deps([{ status: 401, body: { error: { code: 190, message: `Invalid token ${TOKEN}`, fbtrace_id: 'AbC' } }, trace: 'TRACE-1' }]);
    const err = await checkConnection(CREDS, WABA, d).catch((e: unknown) => e);
    assert.ok(err instanceof MetaApiError);
    assert.equal(err.traceId, 'TRACE-1', 'Meta x-fb-trace-id is kept for support');
    for (const s of [err.message, JSON.stringify(err), String(err), err.stack ?? '']) assert.ok(!s.includes(TOKEN));
    assert.ok(lines.length >= 1, 'the error is logged');
    assert.ok(lines.some((l) => l.includes('TRACE-1')), 'with the trace id');
    for (const l of lines) assert.ok(!l.includes(TOKEN), 'never the token');
  } finally {
    spy.mock.restore();
  }
});

// ── catalog ───────────────────────────────────────────────────────────────────

const GALLERY_RAW = {
  id: '7001',
  name: 'recordatorio_cita_final',
  language: 'es',
  status: 'APPROVED',
  category: 'UTILITY',
  parameter_format: 'POSITIONAL',
  components: [
    { type: 'HEADER', format: 'TEXT', text: 'Recordatorio de tu cita' },
    { type: 'BODY', text: 'Hola {{1}}, te recordamos tu cita de {{2}} a las {{3}} con {{4}} en Gallery. ¿Nos confirmas tu asistencia?', example: { body_text: [['Juan', 'Corte', '3:00 p. m.', 'Ana']] } },
    { type: 'BUTTONS', buttons: [{ type: 'QUICK_REPLY', text: 'Confirmo' }, { type: 'QUICK_REPLY', text: 'Necesito cambiarla' }] },
  ],
};

const view = (raw: unknown) => {
  const v = normalizeMetaTemplate(raw);
  assert.ok(v);
  return v;
};

test('normalize: text header without a variable, positional body with Meta examples, quick replies', () => {
  const v = view(GALLERY_RAW);
  assert.deepEqual(v.header, { kind: 'text', text: 'Recordatorio de tu cita', variable: null });
  assert.equal(v.parameter_format, 'POSITIONAL');
  assert.deepEqual(v.body.variables, [
    { index: '1', example: 'Juan' },
    { index: '2', example: 'Corte' },
    { index: '3', example: '3:00 p. m.' },
    { index: '4', example: 'Ana' },
  ]);
  assert.deepEqual(v.buttons, [
    { index: 0, type: 'QUICK_REPLY', text: 'Confirmo' },
    { index: 1, type: 'QUICK_REPLY', text: 'Necesito cambiarla' },
  ]);
  assert.equal(v.usable, true);
  assert.equal(v.reason, null);
  assert.match(v.structure_hash, /^[0-9a-f]{64}$/);
});

test('normalize: text header WITH a variable, NAMED params, footer, phone + static URL buttons', () => {
  const v = view({
    id: '7002',
    name: 'aviso_nombrado',
    language: 'es_CO',
    status: 'APPROVED',
    category: 'MARKETING',
    parameter_format: 'NAMED',
    components: [
      { type: 'HEADER', format: 'TEXT', text: 'Hola {{nombre}}', example: { header_text_named_params: [{ param_name: 'nombre', example: 'Juan' }] } },
      { type: 'BODY', text: 'Tu cita de {{servicio}} es a las {{hora}}.', example: { body_text_named_params: [{ param_name: 'servicio', example: 'Corte' }, { param_name: 'hora', example: '3 p. m.' }] } },
      { type: 'FOOTER', text: 'Gallery' },
      { type: 'BUTTONS', buttons: [{ type: 'PHONE_NUMBER', text: 'Llamar', phone_number: '+573001112233' }, { type: 'URL', text: 'Ver mapa', url: 'https://maps.example/gallery' }, { type: 'QUICK_REPLY', text: 'Confirmo' }] },
    ],
  });
  assert.deepEqual(v.header, { kind: 'text', text: 'Hola {{nombre}}', variable: { index: 'nombre', example: 'Juan' } });
  assert.equal(v.parameter_format, 'NAMED');
  assert.deepEqual(v.body.variables, [
    { index: 'servicio', example: 'Corte' },
    { index: 'hora', example: '3 p. m.' },
  ]);
  assert.equal(v.footer, 'Gallery');
  assert.deepEqual(v.buttons.map((b) => [b.index, b.type]), [[0, 'PHONE_NUMBER'], [1, 'URL'], [2, 'QUICK_REPLY']]);
  assert.equal(v.usable, true, 'phone + static URL buttons are shown as they are');
});

test('usable rules: media header, dynamic URL, other button types, status, category — one Spanish reason', () => {
  const base = { ...GALLERY_RAW, components: GALLERY_RAW.components.slice(1) };
  const withHeader = (h: object) => ({ ...base, components: [h, ...base.components] });
  assert.equal(view(withHeader({ type: 'HEADER', format: 'IMAGE' })).reason, 'Tiene una imagen en el encabezado, todavía no se puede usar aquí.');
  assert.equal(view(withHeader({ type: 'HEADER', format: 'IMAGE' })).header.kind, 'media');
  assert.match(view(withHeader({ type: 'HEADER', format: 'VIDEO' })).reason!, /video/);
  assert.match(view(withHeader({ type: 'HEADER', format: 'DOCUMENT' })).reason!, /documento/);
  const dyn = view({ ...base, components: [base.components[0], { type: 'BUTTONS', buttons: [{ type: 'URL', text: 'Ver', url: 'https://x.example/c/{{1}}', example: ['https://x.example/c/1'] }] }] });
  assert.equal(dyn.reason, UNUSABLE.dynamicUrl);
  const otp = view({ ...base, components: [base.components[0], { type: 'BUTTONS', buttons: [{ type: 'COPY_CODE', text: 'Copiar' }] }] });
  assert.equal(otp.reason, UNUSABLE.buttonType);
  const carousel = view({ ...base, components: [base.components[0], { type: 'CAROUSEL', cards: [] }] });
  assert.equal(carousel.reason, UNUSABLE.component);
  assert.equal(view({ ...GALLERY_RAW, status: 'PENDING' }).reason, 'Está en revisión en Meta.');
  assert.equal(view({ ...GALLERY_RAW, status: 'REJECTED' }).reason, 'Meta la rechazó.');
  assert.equal(view({ ...GALLERY_RAW, status: 'PAUSED' }).usable, false);
  assert.equal(view({ ...GALLERY_RAW, category: 'AUTHENTICATION' }).reason, UNUSABLE.authentication);
  // The status is what the owner can act on: it wins over a structural problem.
  assert.equal(view({ ...withHeader({ type: 'HEADER', format: 'IMAGE' }), status: 'REJECTED' }).reason, 'Meta la rechazó.');
  assert.equal(normalizeMetaTemplate({ name: 'x' }), null, 'not a template');
  assert.equal(normalizeMetaTemplate({ ...GALLERY_RAW, id: 'abc' }), null, 'ids are numeric');
});

test('structure hash: wording changes keep it, variables/buttons changes move it', () => {
  const h = view(GALLERY_RAW).structure_hash;
  const reworded = structuredClone(GALLERY_RAW);
  (reworded.components[1] as { text: string }).text = 'Hola {{1}}! Tu cita de {{2}} es a las {{3}} con {{4}}.';
  assert.equal(view(reworded).structure_hash, h);
  const oneLess = structuredClone(GALLERY_RAW);
  (oneLess.components[1] as { text: string }).text = 'Hola {{1}}, tu cita de {{2}} es a las {{3}}.';
  assert.notEqual(view(oneLess).structure_hash, h);
  const swapped = structuredClone(GALLERY_RAW);
  (swapped.components[2] as { buttons: unknown[] }).buttons.reverse();
  assert.notEqual(view(swapped).structure_hash, h);
});

// ── button actions ────────────────────────────────────────────────────────────

test('action registry: appointment triggers get all three; other entities only «Sin acción»', () => {
  assert.deepEqual(actionsForEntity('appointment').map((a) => a.label), ['Confirmar la cita', 'Reprogramar o cancelar', 'Sin acción']);
  assert.deepEqual(actionsForEntity('payment').map((a) => a.key), ['none']);
  assert.deepEqual(actionsForEntity('conversation').map((a) => a.key), ['none']);
  assert.deepEqual(actionsForEntity(null), []);
  assert.equal(actionForPayload('confirm:{appointment.id}')?.key, 'confirm');
  assert.equal(actionForPayload(' change:{appointment.id} ')?.key, 'change');
  assert.equal(actionForPayload('confirm:{contact.id}'), null, 'only exact registry payloads convert');
  assert.equal(BUTTON_ACTIONS.find((a) => a.key === 'none')?.payload, null);
});

// ── linked config: validation + build ─────────────────────────────────────────

const SNAP = {
  'contact.phone': '+573001112233',
  'contact.name': 'Juan Pérez',
  'contact.first_name': 'Juan',
  'service.name': 'Corte',
  'appointment.starts_at_local_time': '3:00 p. m.',
  'staff.name': 'Ana',
  'site.name': 'Gallery 77',
  'appointment.id': '11111111-2222-4333-8444-555555555555',
  'contact.id': '99999999-2222-4333-8444-555555555555',
};
const TYPE = 'appointment.reminder';

function linked(v: MetaTemplateView, actions: string[], over: Partial<WhatsappTemplate> = {}): WhatsappTemplate {
  let q = 0;
  const named = v.parameter_format === 'NAMED';
  return {
    source: 'meta',
    template_id: v.id,
    name: v.name,
    language: v.language,
    parameter_format: v.parameter_format,
    structure_hash: v.structure_hash,
    header_text: v.header.kind === 'text' ? v.header.text : null,
    header_param: v.header.kind === 'text' && v.header.variable ? { index: 1, field: 'contact.first_name', fallback: 'cliente', ...(named ? { name: v.header.variable.index } : {}) } : null,
    body_text: v.body.text,
    body_params: v.body.variables.map((x, i) => ({
      index: named ? i + 1 : Number(x.index),
      field: ['contact.first_name', 'service.name', 'appointment.starts_at_local_time', 'staff.name'][i] ?? 'site.name',
      fallback: null,
      ...(named ? { name: x.index } : {}),
    })),
    buttons: v.buttons.map((b) => (b.type === 'QUICK_REPLY' ? { index: b.index, type: b.type, text: b.text, action: actions[q++] } : { index: b.index, type: b.type, text: b.text })),
    quick_reply_payloads: [],
    ...over,
  };
}

const components = (m: Record<string, unknown>) => (m.template as { components?: Record<string, unknown>[] }).components ?? [];

test('build with actions: confirm + change payloads at Meta indexes; «Sin acción» sends no parameter, the others keep their index', () => {
  const v = view({
    ...GALLERY_RAW,
    components: [GALLERY_RAW.components[0], GALLERY_RAW.components[1], { type: 'BUTTONS', buttons: [{ type: 'QUICK_REPLY', text: 'Confirmo' }, { type: 'QUICK_REPLY', text: 'Gracias' }, { type: 'QUICK_REPLY', text: 'Necesito cambiarla' }] }],
  });
  const cfg = parseWhatsappTemplate(linked(v, ['confirm', 'none', 'change']), TYPE);
  assert.ok(cfg.ok, cfg.ok ? '' : cfg.error);
  const built = buildWhatsappMessage(cfg.value, SNAP, TYPE);
  assert.ok(built.ok);
  const comps = components(built.value.message);
  assert.deepEqual(comps[0], {
    type: 'body',
    parameters: [
      { type: 'text', text: 'Juan' },
      { type: 'text', text: 'Corte' },
      { type: 'text', text: '3:00 p. m.' },
      { type: 'text', text: 'Ana' },
    ],
  });
  assert.deepEqual(comps.slice(1), [
    { type: 'button', sub_type: 'quick_reply', index: '0', parameters: [{ type: 'payload', payload: `confirm:${SNAP['appointment.id']}` }] },
    { type: 'button', sub_type: 'quick_reply', index: '2', parameters: [{ type: 'payload', payload: `change:${SNAP['appointment.id']}` }] },
  ]);
  assert.ok(!comps.some((c) => c.index === '1'), '«Sin acción»: no component for index 1');
  assert.equal(built.value.message.to, '573001112233');
  assert.deepEqual((built.value.message.template as { name: string; language: unknown }).name, 'recordatorio_cita_final');
});

test('build NAMED with a header variable: parameter_name on every parameter; static buttons send nothing', () => {
  const v = view({
    id: '7003',
    name: 'aviso_nombrado',
    language: 'es_CO',
    status: 'APPROVED',
    category: 'UTILITY',
    parameter_format: 'NAMED',
    components: [
      { type: 'HEADER', format: 'TEXT', text: 'Hola {{nombre}}' },
      { type: 'BODY', text: 'Tu {{servicio}} es a las {{hora}}.' },
      { type: 'BUTTONS', buttons: [{ type: 'PHONE_NUMBER', text: 'Llamar', phone_number: '+573001112233' }, { type: 'QUICK_REPLY', text: 'Confirmo' }] },
    ],
  });
  const cfg = parseWhatsappTemplate(linked(v, ['confirm']), TYPE);
  assert.ok(cfg.ok, cfg.ok ? '' : cfg.error);
  const built = buildWhatsappMessage(cfg.value, SNAP, TYPE);
  assert.ok(built.ok);
  assert.deepEqual(components(built.value.message), [
    { type: 'header', parameters: [{ type: 'text', text: 'Juan', parameter_name: 'nombre' }] },
    {
      type: 'body',
      parameters: [
        { type: 'text', text: 'Juan', parameter_name: 'servicio' },
        { type: 'text', text: 'Corte', parameter_name: 'hora' },
      ],
    },
    { type: 'button', sub_type: 'quick_reply', index: '1', parameters: [{ type: 'payload', payload: `confirm:${SNAP['appointment.id']}` }] },
  ]);
  // What the Inbox records: header + body exactly as sent.
  assert.equal(renderSentTemplate(cfg.value, built.value.message), 'Hola Juan\nTu Juan es a las Corte.');
  assert.equal(renderTemplateText('A {{1}} B {{2}}', [{}, {}], ['x', 'y']), 'A x B y');
});

test('the hooks-3 manual shape builds exactly as before (index = array position)', () => {
  const manual = {
    name: 'recordatorio_cita_final',
    language: 'es',
    body_text: 'Hola {{1}}, tu cita de {{2}}.',
    header_text: 'Recordatorio de tu cita',
    body_params: [
      { index: 1, field: 'contact.first_name', fallback: null },
      { index: 2, field: 'service.name', fallback: null },
    ],
    quick_reply_payloads: ['confirm:{appointment.id}', 'change:{appointment.id}'],
  };
  const p = parseWhatsappTemplate(manual, TYPE);
  assert.ok(p.ok);
  assert.equal(p.value.source, undefined, 'no source key is added to a hooks-3 config');
  const b = buildWhatsappMessage(p.value, SNAP, TYPE);
  assert.ok(b.ok);
  assert.deepEqual(components(b.value.message).map((c) => [c.type, c.index ?? null]), [['body', null], ['button', '0'], ['button', '1']]);
});

test('validation (structure): one action per quick reply, actions allowed for the entity, every variable mapped', () => {
  const v = view(GALLERY_RAW);
  const err = (raw: unknown, type = TYPE) => {
    const r = parseWhatsappTemplate(raw, type);
    assert.equal(r.ok, false, JSON.stringify(raw).slice(0, 80));
    return r.ok ? '' : r.error;
  };
  assert.match(err(linked(v, ['confirm', ''])), /Elige qué hace el botón «Necesito cambiarla»/);
  assert.match(err(linked(v, ['confirm', 'launch_rocket'])), /Elige qué hace el botón/);
  const unmapped = linked(v, ['confirm', 'change']);
  unmapped.body_params[2] = { ...unmapped.body_params[2], field: '' };
  assert.match(err(unmapped), /Elige un dato para \{\{3\}\}/);
  assert.match(err({ ...linked(v, ['confirm', 'change']), body_params: unmapped.body_params.slice(0, 3) }), /4 variable\(s\) y hay 3/);
  assert.match(err({ ...linked(v, ['confirm', 'change']), template_id: 'x' }), /Elige una plantilla/);
  assert.match(err(linked(v, ['confirm', 'change']), 'payment.recorded'), /solo está disponible para avisos de citas/);
});

test('validation (snapshot): the stored config is rebuilt from the cached template', () => {
  const v = view(GALLERY_RAW);
  const p = parseWhatsappTemplate({ ...linked(v, ['confirm', 'change']), body_text: 'tampered {{1}} {{2}} {{3}} {{4}}', name: 'recordatorio_cita_final', buttons: linked(v, ['confirm', 'change']).buttons!.map((b) => ({ ...b, text: 'X' })) }, TYPE);
  assert.ok(p.ok);
  const r = resolveLinkedConfig(p.value, v, 'appointment');
  assert.ok(r.ok);
  assert.equal(r.value.body_text, v.body.text, 'texts come from the cache, not the browser');
  assert.deepEqual(r.value.buttons!.map((b) => [b.text, b.action]), [['Confirmo', 'confirm'], ['Necesito cambiarla', 'change']]);
  assert.match((resolveLinkedConfig(p.value, null, 'appointment') as { error: string }).error, /ya no está en tu cuenta de Meta/);
  assert.match((resolveLinkedConfig(p.value, view({ ...GALLERY_RAW, status: 'PAUSED' }), 'appointment') as { error: string }).error, /No se puede usar/);
  assert.match((resolveLinkedConfig({ ...p.value, structure_hash: 'f'.repeat(64) }, v, 'appointment') as { error: string }).error, /cambió en Meta/);
  assert.match((resolveLinkedConfig(p.value, v, 'payment') as { error: string }).error, /no está disponible/);
});

// ── «Necesita revisión» ──────────────────────────────────────────────────────

test('review: no longer approved, deleted, or structure changed → reason; manual configs never flagged', () => {
  const v = view(GALLERY_RAW);
  const cfg = linked(v, ['confirm', 'change']);
  assert.equal(reviewReason(cfg, v), null);
  assert.equal(reviewReason(cfg, view({ ...GALLERY_RAW, status: 'PAUSED' })), 'La plantilla «recordatorio_cita_final» está pausada en Meta.');
  assert.equal(reviewReason(cfg, view({ ...GALLERY_RAW, status: 'DISABLED' })), REVIEW.status('recordatorio_cita_final', 'DISABLED'));
  assert.equal(reviewReason(cfg, view({ ...GALLERY_RAW, status: 'REJECTED' })), 'La plantilla «recordatorio_cita_final» fue rechazada por Meta.');
  assert.equal(reviewReason(cfg, null), REVIEW.gone('recordatorio_cita_final'));
  const changed = structuredClone(GALLERY_RAW);
  (changed.components[2] as { buttons: unknown[] }).buttons.pop();
  assert.equal(reviewReason(cfg, view(changed)), REVIEW.changed('recordatorio_cita_final'));
  assert.equal(reviewReason({ ...cfg, source: undefined }, null), null);
});

// ── manual → linked (Gallery's trigger) ──────────────────────────────────────

/** Gallery's production config (read-only dry run), verbatim shape. */
const GALLERY_MANUAL: WhatsappTemplate = {
  name: 'recordatorio_cita_final',
  language: 'es',
  body_text: 'Hola {{1}}, te recordamos tu cita de {{2}} a las {{3}} con {{4}} en Gallery, Calle 77a #13-19. ¿Nos confirmas tu asistencia?',
  header_text: 'Recordatorio de tu cita',
  body_params: [
    { field: 'contact.name', index: 1, fallback: 'Cliente' },
    { field: 'service.name', index: 2, fallback: 'Corte' },
    { field: 'appointment.starts_at', index: 3, fallback: '_' },
    { field: 'staff.name', index: 4, fallback: 'indefinido' },
  ],
  quick_reply_payloads: ['confirm:{appointment.id}', 'change:{appointment.id}'],
};

test('auto-link: same name+language → linked, payloads → actions, and the SAME Cloud API message', () => {
  const v = view(GALLERY_RAW);
  const r = linkManualTemplate(GALLERY_MANUAL, [view({ ...GALLERY_RAW, id: '9', language: 'en_US' }), v], 'appointment');
  assert.ok(r.ok);
  assert.equal(r.value.source, 'meta');
  assert.equal(r.value.template_id, '7001');
  assert.deepEqual(r.value.buttons!.map((b) => b.action), ['confirm', 'change']);
  assert.deepEqual(r.value.body_params.map((p) => [p.index, p.field, p.fallback]), GALLERY_MANUAL.body_params.map((p) => [p.index, p.field, p.fallback]));
  const snap = { ...SNAP, 'appointment.starts_at': '2000-01-01T15:00:00-05:00' };
  const before = buildWhatsappMessage(GALLERY_MANUAL, snap, TYPE);
  const linkedCfg = parseWhatsappTemplate(r.value, TYPE);
  assert.ok(linkedCfg.ok, linkedCfg.ok ? '' : linkedCfg.error);
  const after = buildWhatsappMessage(linkedCfg.value, snap, TYPE);
  assert.ok(before.ok && after.ok);
  assert.deepEqual(after.value.message, before.value.message, 'the send does not change');
});

test('auto-link refuses (stays «Configuración manual») unless the message would be identical', () => {
  const v = view(GALLERY_RAW);
  assert.deepEqual(linkManualTemplate(GALLERY_MANUAL, [], 'appointment'), { ok: false, reason: 'no_template' });
  assert.deepEqual(linkManualTemplate({ ...GALLERY_MANUAL, language: 'es_CO' }, [v], 'appointment'), { ok: false, reason: 'no_template' });
  assert.deepEqual(linkManualTemplate(GALLERY_MANUAL, [view({ ...GALLERY_RAW, status: 'PAUSED' })], 'appointment'), { ok: false, reason: 'not_usable' });
  assert.deepEqual(linkManualTemplate({ ...GALLERY_MANUAL, quick_reply_payloads: ['confirm:{contact.id}', 'change:{appointment.id}'] }, [v], 'appointment'), {
    ok: false,
    reason: 'payload_not_in_registry',
  });
  assert.deepEqual(linkManualTemplate({ ...GALLERY_MANUAL, body_params: GALLERY_MANUAL.body_params.slice(0, 3), body_text: 'Hola {{1}} {{2}} {{3}}' }, [v], 'appointment'), {
    ok: false,
    reason: 'variables_differ',
  });
  const phoneFirst = structuredClone(GALLERY_RAW);
  (phoneFirst.components[2] as { buttons: unknown[] }).buttons.unshift({ type: 'PHONE_NUMBER', text: 'Llamar', phone_number: '+573001112233' });
  assert.deepEqual(linkManualTemplate(GALLERY_MANUAL, [view(phoneFirst)], 'appointment'), { ok: false, reason: 'buttons_differ' });
  assert.deepEqual(linkManualTemplate({ ...GALLERY_MANUAL, source: 'manual' }, [v], 'appointment').ok, true, 'the pure function links; the service skips explicit manual');
  // A quick reply the manual config sent nothing for was already «Sin acción».
  const three = structuredClone(GALLERY_RAW);
  (three.components[2] as { buttons: unknown[] }).buttons.push({ type: 'QUICK_REPLY', text: 'Gracias' });
  const r = linkManualTemplate(GALLERY_MANUAL, [view(three)], 'appointment');
  assert.ok(r.ok);
  assert.deepEqual(r.value.buttons!.map((b) => b.action), ['confirm', 'change', 'none']);
});

// ── saas-4A: the catalog read through a WhatsApp connection uses the connection's door ─────────

test('saas-4A catalog through a connection: staging lets only the allowed connection read (GET), refuses others with no request and no retry; the WA-1 token stays blocked', async () => {
  const { defaultMetaDeps, fetchTemplates, MetaApiError } = await import('../../src/whatsappMeta/client.js');
  const { installFetchGuard, uninstallFetchGuardForTests } = await import('../../src/egress.js');
  const real = globalThis.fetch;
  const saved = { MAI_ENV: process.env.MAI_ENV, P: process.env.STAGING_META_PHONE_ALLOW };
  const calls: { url: string; method: string | undefined }[] = [];
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    calls.push({ url: String(input), method: init?.method });
    return new Response(JSON.stringify({ data: [{ id: '1', name: 'recordatorio' }] }), { status: 200 });
  }) as typeof fetch;
  let slept = 0;
  const deps = { ...defaultMetaDeps(), sleep: async () => { slept += 1; } };
  const conn = { accessToken: 'tok-conn', graphApiVersion: 'v25.0', appSecret: 'sec', connectionPhoneId: '1234567' };
  const wa1 = { accessToken: 'tok-wa1', graphApiVersion: 'v25.0' };
  try {
    process.env.MAI_ENV = 'staging';
    process.env.STAGING_META_PHONE_ALLOW = '1234567';
    assert.equal(installFetchGuard(), true, 'a staging process, guard on (as in Web/Worker)');
    assert.equal((await fetchTemplates(conn, '1029384756', deps)).length, 1, 'the allowed connection reads its catalog');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, 'GET');
    assert.ok(calls[0].url.startsWith('https://graph.facebook.com/v25.0/1029384756/message_templates'));
    assert.ok(!calls[0].url.includes('tok-conn'));
    await assert.rejects(fetchTemplates({ ...conn, connectionPhoneId: '7654321' }, '1029384756', deps), (e: unknown) => e instanceof MetaApiError && e.kind === 'unavailable');
    assert.equal(calls.length, 1, 'another connection: no request');
    assert.equal(slept, 0, 'refused before the network: no retry');
    await assert.rejects(fetchTemplates(wa1, '1029384756', deps), (e: unknown) => e instanceof MetaApiError);
    assert.equal(calls.length, 1, 'the WA-1 token keeps the general staging rule');
    uninstallFetchGuardForTests();
    delete process.env.MAI_ENV;
    delete process.env.STAGING_META_PHONE_ALLOW;
    assert.equal((await fetchTemplates({ ...conn, connectionPhoneId: '7654321' }, '1029384756', deps)).length, 1, 'outside staging: the same GET as before');
    assert.equal((await fetchTemplates(wa1, '1029384756', deps)).length, 1);
    assert.equal(calls.length, 3);
  } finally {
    uninstallFetchGuardForTests();
    globalThis.fetch = real;
    for (const [k, v] of [['MAI_ENV', saved.MAI_ENV], ['STAGING_META_PHONE_ALLOW', saved.P]] as const) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
});
