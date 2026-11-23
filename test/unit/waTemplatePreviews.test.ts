import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { normalizeMetaTemplate } from '../../src/whatsappMeta/catalog.js';
import { bubbleFromMetaView, bubbleFromStoredText, fillVariables, shapeFromMetaView, shapeFromOfficial, shapeFromTriggerTemplate } from '../../src/whatsappMeta/bubble.js';
import { resolveTemplateBubbles, templateKind, type BubbleMessage, type BubbleSources } from '../../src/whatsappMeta/inboxBubbles.js';
import { publicId } from '../../src/outbound/constants.js';
import { localDate, localTime, localTime12h } from '../../src/outbound/localTime.js';
import { localWallClockToUtc } from '../../src/scheduling/timezone.js';
import { OUTBOUND_EVENTS } from '../../src/outbound/registry.js';

/**
 * wa-2 — WhatsApp template previews everywhere. Pure parts: the bubble data (examples filled, media
 * header, buttons), splitting a recorded template's text back into header / body / footer, which
 * Inbox messages are templates and how their shape is recovered (read-only sources stubbed), the
 * «3:30 p.m.» time format, and the registry's new key / «Técnico» flags.
 */

const TZ = 'America/Bogota';
const at = (wall: string) => localWallClockToUtc(wall, TZ);

const REMINDER = normalizeMetaTemplate({
  id: '7001', name: 'recordatorio_cita_final', language: 'es', status: 'APPROVED', category: 'UTILITY', parameter_format: 'POSITIONAL',
  components: [
    { type: 'HEADER', format: 'TEXT', text: 'Recordatorio de tu cita' },
    { type: 'BODY', text: 'Hola {{1}}, tu cita de {{2}} es a las {{3}}.', example: { body_text: [['Juan', 'Corte', '3:30 p.m.']] } },
    { type: 'FOOTER', text: 'Gallery Barbería' },
    { type: 'BUTTONS', buttons: [{ type: 'QUICK_REPLY', text: 'Confirmo' }, { type: 'QUICK_REPLY', text: 'Necesito cambiarla' }] },
  ],
})!;

// ── bubble data ──────────────────────────────────────────────────────────────

test('fillVariables: fills known {{n}} / {{name}}, keeps unknown or empty ones as written', () => {
  assert.equal(fillVariables('Hola {{1}}, {{ nombre }} y {{2}}', { 1: 'Ana', nombre: 'Gallery', 2: '  ' }), 'Hola Ana, Gallery y {{2}}');
});

test("bubbleFromMetaView: header, body filled with Meta's examples, footer, buttons in Meta's order", () => {
  assert.deepEqual(bubbleFromMetaView(REMINDER), {
    header: 'Recordatorio de tu cita',
    media: null,
    body: 'Hola Juan, tu cita de Corte es a las 3:30 p.m..',
    footer: 'Gallery Barbería',
    buttons: ['Confirmo', 'Necesito cambiarla'],
  });
  const photo = normalizeMetaTemplate({ id: '7002', name: 'promo', language: 'es', status: 'APPROVED', category: 'MARKETING', components: [{ type: 'HEADER', format: 'IMAGE' }, { type: 'BODY', text: 'Mira' }] })!;
  assert.deepEqual(bubbleFromMetaView(photo), { header: null, media: 'IMAGE', body: 'Mira', footer: null, buttons: [] });
  const headerVar = normalizeMetaTemplate({
    id: '7003', name: 'hv', language: 'es', status: 'APPROVED', category: 'UTILITY',
    components: [{ type: 'HEADER', format: 'TEXT', text: 'Hola {{1}}', example: { header_text: ['Ana'] } }, { type: 'BODY', text: 'Sin datos' }],
  })!;
  assert.equal(bubbleFromMetaView(headerVar).header, 'Hola Ana');
});

// ── splitting a recorded template ────────────────────────────────────────────

test('bubbleFromStoredText (rem-2 "\\n"): header taken only when the text starts with it; footer shown; buttons from the shape', () => {
  const shape = shapeFromMetaView(REMINDER);
  const text = 'Recordatorio de tu cita\nHola María, tu cita de Corte es a las 3:30 p.m..';
  assert.deepEqual(bubbleFromStoredText(text, shape, '\n'), {
    header: 'Recordatorio de tu cita',
    media: null,
    body: 'Hola María, tu cita de Corte es a las 3:30 p.m..',
    footer: 'Gallery Barbería',
    buttons: ['Confirmo', 'Necesito cambiarla'],
  });
  // Header changed in Meta since → the whole text stays the body (never cut).
  const changed = bubbleFromStoredText('Otro encabezado\nHola María', shape, '\n');
  assert.equal(changed.header, null);
  assert.equal(changed.body, 'Otro encabezado\nHola María');
  // No shape → body-only, nothing else.
  assert.deepEqual(bubbleFromStoredText(text, null, '\n'), { header: null, media: null, body: text, footer: null, buttons: [] });
  // Null text (old/malformed row) → an empty body, never a throw.
  assert.equal(bubbleFromStoredText(null, shape, '\n').body, '');
});

test('bubbleFromStoredText: a header with a {{n}} matches its line; #88 "\\n\\n" text has its footer stripped from the body', () => {
  const shape = { header: 'Hola {{1}}', media: null, footer: 'Responde STOP', buttons: ['Ver'] };
  assert.deepEqual(bubbleFromStoredText('Hola Ana López\n\nTu pedido llegó.\nGracias.\n\nResponde STOP', shape, '\n\n'), {
    header: 'Hola Ana López', media: null, body: 'Tu pedido llegó.\nGracias.', footer: 'Responde STOP', buttons: ['Ver'],
  });
  // Regex metacharacters in a header are literal.
  const meta = { header: 'Cita (hoy) a las 3:00?', media: null, footer: null, buttons: [] };
  assert.equal(bubbleFromStoredText('Cita (hoy) a las 3:00?\nListo', meta, '\n').header, 'Cita (hoy) a las 3:00?');
  assert.equal(bubbleFromStoredText('Cita Xhoy) a las 3:00?\nListo', meta, '\n').header, null);
});

test('shapes from the #88 snapshot and the trigger config are total (junk → null)', () => {
  assert.equal(shapeFromOfficial(null), null);
  assert.equal(shapeFromOfficial({ header: 1 }), null);
  assert.deepEqual(shapeFromOfficial({ header: 'H', body: 'B', footer: '', buttons: [{ type: 'QUICK_REPLY', text: 'Sí' }, null], components: [] }), { header: 'H', media: null, footer: null, buttons: ['Sí'] });
  assert.deepEqual(shapeFromOfficial({ header: '', body: 'B', footer: 'F', buttons: [], components: [{ type: 'HEADER', format: 'VIDEO' }] }), { header: null, media: 'VIDEO', footer: 'F', buttons: [] });
  assert.equal(shapeFromTriggerTemplate('x'), null);
  // hooks-3 manual: header only (payloads are not labels).
  assert.deepEqual(shapeFromTriggerTemplate({ body_text: 'B', header_text: 'Recordatorio', quick_reply_payloads: ['confirm:{appointment.id}'] }), { header: 'Recordatorio', media: null, footer: null, buttons: [] });
  // WA-1 linked: the labels are saved.
  assert.deepEqual(shapeFromTriggerTemplate({ body_text: 'B', header_text: null, buttons: [{ index: 0, type: 'QUICK_REPLY', text: 'Confirmo', action: 'confirm' }] }).buttons, ['Confirmo']);
});

// ── which Inbox messages are templates, and their recovered shape ────────────

const DLV = '11111111-2222-4333-8444-555555555555';
const TRG = '99999999-8888-4777-8666-555555555555';
const reminderMeta = (dlv: string | null = DLV, trg: string | null = TRG) => ({
  kind: 'automated_message', author_label: 'Recordatorio automático',
  ...(dlv ? { delivery_id: publicId('dlv', dlv) } : {}), ...(trg ? { trigger_id: publicId('trg', trg) } : {}),
});

test('templateKind: rem-2 reminders and #88 sends only; anything else (plain, malformed, a user row) is a normal message', () => {
  assert.deepEqual(templateKind('bot', reminderMeta()), { kind: 'reminder', deliveryId: DLV, triggerId: TRG });
  assert.deepEqual(templateKind('bot', { kind: 'automated_message' }), { kind: 'reminder', deliveryId: null, triggerId: null }, 'an old reminder without ids is still a template');
  assert.deepEqual(templateKind('human_agent', { official_template: { id: '1', name: 'n', language: 'es', accountId: 'a' } }), { kind: 'official', id: '1', name: 'n', language: 'es', accountId: 'a' });
  assert.equal(templateKind('user', reminderMeta()), null);
  assert.equal(templateKind('bot', null), null);
  assert.equal(templateKind('bot', { kind: 'offered_slots' }), null);
  assert.equal(templateKind('human_agent', { official_template: { id: 1 } }), null);
  assert.equal(templateKind('bot', 'junk'), null);
});

const catalogRow = (v = REMINDER) => ({
  meta_id: v.id, name: v.name, language: v.language, status: v.status, category: v.category, parameter_format: v.parameter_format,
  components: [
    { type: 'HEADER', format: 'TEXT', text: 'Recordatorio de tu cita' },
    { type: 'BODY', text: 'Hola {{1}}, tu cita de {{2}} es a las {{3}}.' },
    { type: 'FOOTER', text: 'Gallery Barbería' },
    { type: 'BUTTONS', buttons: [{ type: 'QUICK_REPLY', text: 'Confirmo' }, { type: 'QUICK_REPLY', text: 'Necesito cambiarla' }] },
  ],
  structure_hash: 'x'.repeat(64), fetched_at: new Date(0),
});

function sources(o: Partial<{ refs: Awaited<ReturnType<BubbleSources['sentTemplateRefs']>>; triggers: { id: string; whatsapp_template: unknown }[]; catalog: ReturnType<typeof catalogRow>[]; snaps: { account_id: string; meta_id: string; snapshot: unknown }[] }> = {}) {
  const calls: string[] = [];
  const src: BubbleSources = {
    sentTemplateRefs: async (ids) => (calls.push(`refs:${ids.join(',')}`), o.refs ?? []),
    triggerTemplates: async (ids) => (calls.push(`triggers:${ids.join(',')}`), o.triggers ?? []),
    metaTemplatesByName: async (names) => (calls.push(`catalog:${names.join(',')}`), (o.catalog ?? []) as never),
    officialSnapshots: async (ids) => (calls.push(`snaps:${ids.join(',')}`), o.snaps ?? []),
  };
  return { src, calls };
}

const REM_TEXT = 'Recordatorio de tu cita\nHola María, tu cita de Corte es a las 3:30 p.m..';
const msgs: BubbleMessage[] = [
  { id: 'm-user', sender: 'user', text: 'hola', metadata: null },
  { id: 'm-rem', sender: 'bot', text: REM_TEXT, metadata: reminderMeta() },
  { id: 'm-bot', sender: 'bot', text: 'respuesta normal', metadata: {} },
];

test('Inbox: a reminder with a recoverable template → header, body, footer, buttons (catalog by the SENT name + language)', async () => {
  const { src, calls } = sources({ refs: [{ id: DLV, trigger_id: TRG, name: 'recordatorio_cita_final', language: 'es' }], catalog: [catalogRow()] });
  const out = await resolveTemplateBubbles(msgs, src);
  assert.deepEqual([...out.keys()], ['m-rem'], 'plain messages are left alone');
  assert.deepEqual(out.get('m-rem'), {
    header: 'Recordatorio de tu cita', media: null, body: 'Hola María, tu cita de Corte es a las 3:30 p.m..', footer: 'Gallery Barbería', buttons: ['Confirmo', 'Necesito cambiarla'],
  });
  assert.deepEqual(calls.sort(), [`catalog:recordatorio_cita_final`, `refs:${DLV}`, 'snaps:', `triggers:${TRG}`].sort(), 'one batched lookup per source');
});

test('Inbox: a reminder with no catalog match and no usable trigger → body-only bubble with the whole stored text', async () => {
  const { src } = sources({ refs: [{ id: DLV, trigger_id: TRG, name: 'otra_plantilla', language: 'es' }], catalog: [catalogRow()] });
  assert.deepEqual((await resolveTemplateBubbles(msgs, src)).get('m-rem'), { header: null, media: null, body: REM_TEXT, footer: null, buttons: [] });
  // A different LANGUAGE is not a match either.
  const lang = sources({ refs: [{ id: DLV, trigger_id: null, name: 'recordatorio_cita_final', language: 'en' }], catalog: [catalogRow()] });
  assert.equal((await resolveTemplateBubbles(msgs, lang.src)).get('m-rem')!.header, null);
});

test("Inbox: the delivery payload was purged (30 days) → the trigger's saved name + language and its header", async () => {
  const trig = { name: 'recordatorio_cita_final', language: 'es', body_text: 'Hola {{1}}…', header_text: 'Recordatorio de tu cita', body_params: [], quick_reply_payloads: ['confirm:{appointment.id}'] };
  // Catalog present → used (buttons too).
  const a = sources({ refs: [{ id: DLV, trigger_id: TRG, name: null, language: null }], triggers: [{ id: TRG, whatsapp_template: trig }], catalog: [catalogRow()] });
  assert.deepEqual((await resolveTemplateBubbles(msgs, a.src)).get('m-rem')!.buttons, ['Confirmo', 'Necesito cambiarla']);
  // No catalog (WhatsApp not connected) → the trigger's header; a manual config has no button labels.
  const b = sources({ refs: [], triggers: [{ id: TRG, whatsapp_template: trig }] });
  assert.deepEqual((await resolveTemplateBubbles(msgs, b.src)).get('m-rem'), {
    header: 'Recordatorio de tu cita', media: null, body: 'Hola María, tu cita de Corte es a las 3:30 p.m..', footer: null, buttons: [],
  });
  // The trigger now points at ANOTHER template than the one sent → not used.
  const c = sources({ refs: [{ id: DLV, trigger_id: TRG, name: 'recordatorio_viejo', language: 'es' }], triggers: [{ id: TRG, whatsapp_template: trig }] });
  assert.equal((await resolveTemplateBubbles(msgs, c.src)).get('m-rem')!.header, null);
});

test('Inbox: an old reminder without ids, and a #88 send with its snapshot, both render', async () => {
  const old: BubbleMessage = { id: 'm-old', sender: 'bot', text: 'Hola, recordatorio', metadata: { kind: 'automated_message', author_label: 'Recordatorio automático' } };
  const sent: BubbleMessage = {
    id: 'm-88', sender: 'human_agent', text: 'Hola Ana\n\nTu cita es mañana.\n\nResponde STOP',
    metadata: { official_template: { id: '55', name: 'aviso', language: 'es_CO', accountId: 'acc-1' }, delivery_outcome: 'sent' },
  };
  const { src } = sources({ snaps: [{ account_id: 'acc-1', meta_id: '55', snapshot: { header: 'Hola {{1}}', body: 'Tu cita es mañana.', footer: 'Responde STOP', buttons: [{ type: 'URL', text: 'Ver cita' }], components: [] } }] });
  const out = await resolveTemplateBubbles([old, sent], src);
  assert.deepEqual(out.get('m-old'), { header: null, media: null, body: 'Hola, recordatorio', footer: null, buttons: [] });
  assert.deepEqual(out.get('m-88'), { header: 'Hola Ana', media: null, body: 'Tu cita es mañana.', footer: 'Responde STOP', buttons: ['Ver cita'] });
});

test('Inbox: no template messages → no lookup at all', async () => {
  const { src, calls } = sources();
  assert.equal((await resolveTemplateBubbles([msgs[0], msgs[2]], src)).size, 0);
  assert.deepEqual(calls, []);
});

// ── «Hora de la cita (3:30 p.m.)» ────────────────────────────────────────────

test('localTime12h in America/Bogota: morning, afternoon, noon, midnight — 12 h with «a.m.»/«p.m.»', () => {
  assert.equal(localTime12h(at('2025-11-24T09:05'), TZ), '9:05 a.m.');
  assert.equal(localTime12h(at('2025-11-24T15:30'), TZ), '3:30 p.m.');
  assert.equal(localTime12h(at('2025-11-24T12:00'), TZ), '12:00 p.m.', 'noon');
  assert.equal(localTime12h(at('2025-11-24T00:00'), TZ), '12:00 a.m.', 'midnight');
  assert.equal(localTime12h(at('2025-11-24T23:59'), TZ), '11:59 p.m.');
  assert.equal(localDate(at('2025-11-24T15:30'), TZ), 'lunes 24 de noviembre', '«Fecha de la cita»');
  // The site timezone, not UTC: 20:30Z is 3:30 p.m. in Bogotá.
  assert.equal(localTime12h(new Date(Date.UTC(2025, 10, 24, 20, 30)), TZ), '3:30 p.m.');
});

test('the new key leaves the existing one alone: starts_at_local_time still says «3:30 p. m.»', () => {
  assert.equal(localTime(at('2025-11-24T15:30'), TZ), '3:30 p. m.');
  assert.equal(localTime(at('2025-11-24T00:00'), TZ), '12:00 a. m.');
});

test('registry: «Hora de la cita» is a NEW key offered before the raw ones; ISO timestamps are «Técnico» with a human switch target', () => {
  for (const e of OUTBOUND_EVENTS.filter((x) => x.entity === 'appointment')) {
    const keys = e.fields.map((f) => f.key);
    const byKey = new Map(e.fields.map((f) => [f.key, f]));
    assert.ok(keys.includes('appointment.starts_at_time_ampm'), `${e.type} offers «Hora de la cita»`);
    assert.ok(keys.includes('appointment.starts_at_local_time'), `${e.type} keeps the old key`);
    assert.equal(byKey.get('appointment.starts_at_time_ampm')!.label, 'Hora de la cita');
    assert.equal(byKey.get('appointment.starts_at_local_date')!.label, 'Fecha de la cita');
    assert.ok(!byKey.get('appointment.starts_at_time_ampm')!.technical);
    assert.ok(keys.indexOf('appointment.starts_at_time_ampm') < keys.indexOf('appointment.starts_at_local_time'), 'the human one comes first');
    assert.equal(byKey.get('appointment.starts_at')!.technical, true);
    assert.equal(byKey.get('appointment.starts_at')!.human, 'appointment.starts_at_time_ampm');
    for (const f of e.fields) if (f.human) assert.ok(byKey.has(f.human), `${e.type}: ${f.key}.human points at an offered field`);
    // Every ISO-example field is technical.
    for (const f of e.fields) if (typeof f.example === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(f.example)) assert.equal(f.technical, true, `${f.key} is technical`);
  }
  const resched = OUTBOUND_EVENTS.find((x) => x.type === 'appointment.rescheduled')!;
  assert.equal(resched.fields.find((f) => f.key === 'appointment.previous_starts_at')!.human, 'appointment.previous_starts_at_time_ampm');
});

test('defaults are unchanged (no new field slipped into what existing triggers send by default)', () => {
  for (const e of OUTBOUND_EVENTS) assert.ok(!e.defaultFields.some((k) => k.endsWith('_time_ampm')), e.type);
});

// ── both themes: the bubble is token-only ────────────────────────────────────

test('the bubble uses theme tokens only (same look in light and dark): no hard-coded colours, no dark: overrides', () => {
  const src = readFileSync(new URL('../../web/components/whatsapp/WhatsAppTemplateBubble.tsx', import.meta.url), 'utf8');
  assert.ok(!/#[0-9a-fA-F]{3,8}\b/.test(src), 'no hex colours');
  assert.ok(!/\b(bg|text|border)-(white|black|gray|green|slate|zinc)\b/.test(src), 'no palette colours');
  assert.ok(!/\bdark:/.test(src), 'no dark: variants needed');
  assert.match(src, /var\(--success\)/);
  assert.match(src, /var\(--surface\)/);
  assert.ok(!/<button/.test(src), 'buttons are visual only');
  assert.ok(!/onClick/.test(src));
});
