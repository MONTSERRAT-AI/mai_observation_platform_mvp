import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { normalizeTemplate, renderTemplateText, sameTemplateDefinition, templateDisabledReason, templateMessagePayload, validateTemplateValues } from '../../src/inboxTemplates/model.js';
import { fetchTemplateCatalog, sendOfficialTemplate } from '../../src/inboxTemplates/meta.js';

const verified = '2020-01-01T10:00:00.000Z';
const raw = { id: '1234', name: 'confirmar_cita', language: 'es_CO', category: 'UTILITY', status: 'APPROVED', components: [
  { type: 'HEADER', format: 'TEXT', text: 'Cita {{1}}', example: { header_text: ['Confirmada'] } },
  { type: 'BODY', text: 'Hola {{1}}, te esperamos el {{2}}.', example: { body_text: [['Andrea', 'viernes']] } },
  { type: 'FOOTER', text: 'Gracias por elegirnos' },
  { type: 'BUTTONS', buttons: [{ type: 'QUICK_REPLY', text: 'Confirmar' }, { type: 'URL', text: 'Ver cita', url: 'https://example.test/cita/{{1}}', example: ['ejemplo'] }] },
] };
const credentials = { accessToken: 'secret-test-token', graphVersion: 'v27.0', wabaId: '12345', phoneNumberId: '6789', appSecret: 'fake-app-secret' };

test('official catalog records variables per component and previews examples without sending', () => {
  const template = normalizeTemplate(raw, verified)!;
  assert.equal(template.verifiedAt, verified);
  assert.equal(templateDisabledReason(template), null);
  assert.equal(sameTemplateDefinition(template, { ...template, components: template.components.map(component => Object.fromEntries(Object.entries(component).reverse())) }), true);
  assert.equal(sameTemplateDefinition(template, { ...template, components: [{ type: 'BODY', text: 'Contenido modificado' }] }), false);
  assert.deepEqual(template.variables.map(v => v.key), ['header:1', 'body:1', 'body:2', 'button:1:1']);
  assert.equal(template.variables.find(v => v.key === 'body:1')?.label, 'Nombre del cliente');
  assert.match(renderTemplateText(template, {}, true), /Hola Andrea, te esperamos el viernes/);
  assert.match(renderTemplateText(template, {}, true), /Cita Confirmada/);
  assert.equal(validateTemplateValues(template, {}).ok, false);
  assert.equal(validateTemplateValues(template, { 'header:1': 'Confirmada', 'body:1': 'Eva', 'body:2': 'hoy', 'button:1:1': 'abc' }).ok, true);
  assert.equal(validateTemplateValues(template, { 'header:1': 'Confirmada', 'body:1': 'Eva\nEva', 'body:2': 'hoy', 'button:1:1': 'abc' }).ok, false);
  const payload = templateMessagePayload(template, { 'header:1': 'Confirmada', 'body:1': 'Eva', 'body:2': 'hoy', 'button:1:1': 'abc' }, '573001234567');
  assert.deepEqual((payload.template as any).components, [
    { type: 'header', parameters: [{ type: 'text', text: 'Confirmada' }] },
    { type: 'body', parameters: [{ type: 'text', text: 'Eva' }, { type: 'text', text: 'hoy' }] },
    { type: 'button', sub_type: 'url', index: '1', parameters: [{ type: 'text', text: 'abc' }] },
    { type: 'button', sub_type: 'quick_reply', index: '0', parameters: [{ type: 'payload', payload: 'Confirmar' }] },
  ]);
});
test('named parameters preserve their names; unsupported, pending and rejected templates cannot send', () => {
  const named = normalizeTemplate({ ...raw, parameter_format: 'NAMED', components: [{ type: 'BODY', text: 'Hola {{nombre}}', example: { body_text_named_params: [{ param_name: 'nombre', example: 'Ana' }] } }] }, verified)!;
  assert.equal(named.variables[0].label, 'Nombre del cliente');
  assert.equal(renderTemplateText(named, {}, true), 'Hola Ana');
  assert.deepEqual((templateMessagePayload(named, { 'body:nombre': 'María' }, '573001234567').template as any).components[0].parameters, [{ type: 'text', parameter_name: 'nombre', text: 'María' }]);
  for (const status of ['PENDING', 'REJECTED', 'PAUSED', 'UNKNOWN']) assert.ok(templateDisabledReason(normalizeTemplate({ ...raw, status }, verified)!));
  for (const extra of [{ type: 'HEADER', format: 'IMAGE' }, { type: 'CAROUSEL' }]) assert.ok(templateDisabledReason(normalizeTemplate({ ...raw, components: [...raw.components, extra] }, verified)!));
  assert.ok(templateDisabledReason(normalizeTemplate({ ...raw, category: 'AUTHENTICATION' }, verified)!));
});
test('real catalog fetch uses authorization header and safe cursor pagination; partial failure rejects entire refresh', async () => {
  const calls: string[] = [];
  const fetcher: typeof fetch = async (url, init) => {
    const u = new URL(String(url)); calls.push(u.href);
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer secret-test-token');
    assert.equal(u.searchParams.has('access_token'), false);
    assert.match(u.searchParams.get('appsecret_proof')!, /^[a-f0-9]{64}$/);
    assert.equal(u.host, 'graph.facebook.com');
    return new Response(JSON.stringify({ data: [{ ...raw, id: calls.length === 1 ? '1234' : '1235' }], ...(calls.length === 1 ? { paging: { next: 'https://untrusted.test/?token=secret', cursors: { after: 'cursor123' } } } : {}) }));
  };
  const result = await fetchTemplateCatalog(credentials, fetcher);
  assert.equal(result.length, 2); assert.equal(calls.length, 2); assert.match(calls[1], /after=cursor123/);
  let count = 0;
  await assert.rejects(fetchTemplateCatalog(credentials, async () => ++count === 1 ? new Response(JSON.stringify({ data: [raw], paging: { next: 'x', cursors: { after: 'next' } } })) : new Response('', { status: 503 })));
  assert.equal(count, 2);
});
test('template POST has a single attempt: confirmed refusal differs from unknown timeout, server failure or malformed success', async () => {
  for (const [response, kind] of [
    [() => new Response('{"messages":[{"id":"wamid.test"}]}'), 'sent'],
    [() => new Response('{}', { status: 400 }), 'rejected'],
    [() => new Response('{}', { status: 408 }), 'unknown'],
    [() => new Response('{}', { status: 503 }), 'unknown'],
    [() => new Response('{}'), 'unknown'],
    [() => { throw new Error('network timeout'); }, 'unknown'],
  ] as const) {
    let calls = 0;
    const outcome = await sendOfficialTemplate(credentials, { type: 'template' }, async (_url, init) => { calls++; assert.equal(init?.method, 'POST'); return response(); });
    assert.equal(outcome.kind, kind); assert.equal(calls, 1);
  }
});
