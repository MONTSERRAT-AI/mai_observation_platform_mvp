import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { OUTBOUND_EVENTS, BOOKING_CHANNELS } from '../../src/outbound/registry.js';
import {
  BOOKING_CHANNEL_LABEL,
  DELIVERY_DISPLAY,
  ENTITY_GROUP_LABEL,
  EVENT_NOUN,
  EVENT_SHORT,
  EVENT_WHEN,
  deliveryDisplay,
  lastStatusWord,
  successRateLabel,
  deleteBlockedReason,
  COPY,
} from '../../web/lib/outbound/labels.js';
import { asFilters, cleanFilters, defaultTriggerName, orList, summarySentence, whenSentence } from '../../web/lib/outbound/sentence.js';
import { dayStartIso, exactTime, latencyLabel, nextDay, prettyJson, relativeTime, splitUrl } from '../../web/lib/outbound/format.js';
import { deliveryQueryString } from '../../web/lib/outbound/client.js';

/** hooks-2 — the pure copy/sentence/format layer every outbound screen renders through. */

const catalog = {
  services: [
    { id: 's1', name: 'Corte', active: true },
    { id: 's2', name: 'Barba', active: true },
  ],
  staff: [{ id: 'p1', name: 'Ana', active: true }],
  sites: [{ id: 'l1', name: 'Sede Norte', active: true }],
};

test('every registry event and channel has owner copy (no raw keys leak to the UI)', () => {
  for (const e of OUTBOUND_EVENTS) {
    assert.ok(EVENT_WHEN[e.type], `EVENT_WHEN ${e.type}`);
    assert.ok(EVENT_NOUN[e.type], `EVENT_NOUN ${e.type}`);
    assert.ok(EVENT_SHORT[e.type], `EVENT_SHORT ${e.type}`);
    assert.ok(ENTITY_GROUP_LABEL[e.entity], `group ${e.entity}`);
  }
  for (const c of BOOKING_CHANNELS) assert.ok(BOOKING_CHANNEL_LABEL[c], `channel ${c}`);
});

test('row sentence: "Cuando se crea una cita · solo WhatsApp"', () => {
  assert.equal(whenSentence('appointment.created', { booking_channel: ['whatsapp'] }, catalog), 'Cuando se crea una cita · solo WhatsApp');
  assert.equal(whenSentence('appointment.created', {}, catalog), 'Cuando se crea una cita');
  assert.equal(
    whenSentence('appointment.cancelled', { service_id: ['s1', 's2'], staff_id: ['p1'] }, catalog),
    'Cuando se cancela una cita · solo Corte o Barba · solo Ana',
  );
  assert.equal(whenSentence('appointment.created', { service_id: ['gone'] }, catalog), 'Cuando se crea una cita · solo uno que ya no existe');
});

test('stepper summary: "Citas creadas por WhatsApp, de cualquier servicio"', () => {
  const keys = ['booking_channel', 'service_id', 'staff_id', 'site_id'] as const;
  assert.equal(summarySentence('appointment.created', keys, { booking_channel: ['whatsapp'] }, catalog), 'Citas creadas por WhatsApp, de cualquier servicio');
  assert.equal(summarySentence('appointment.created', keys, {}, catalog), 'Citas creadas por cualquier canal, de cualquier servicio');
  assert.equal(
    summarySentence('appointment.created', keys, { service_id: ['s1'], staff_id: ['p1'], site_id: ['l1'] }, catalog),
    'Citas creadas por cualquier canal, de Corte, con Ana, en Sede Norte',
  );
  assert.equal(summarySentence('payment.recorded', [], {}, catalog), 'Cobros registrados, todos');
});

test('orList, filters normalisation, default name', () => {
  assert.equal(orList(['A']), 'A');
  assert.equal(orList(['A', 'B', 'C']), 'A, B o C');
  assert.equal(orList(['A', 'B', 'C', 'D', 'E']), 'A, B y 3 más');
  assert.deepEqual(asFilters({ booking_channel: ['whatsapp', ''], nope: ['x'], service_id: [] }), { booking_channel: ['whatsapp'] });
  assert.deepEqual(cleanFilters({ booking_channel: [], service_id: ['s1', 's1'] }), { service_id: ['s1'] });
  assert.equal(defaultTriggerName('appointment.created', 'n8n'), 'Cita creada → n8n');
  assert.equal(defaultTriggerName('appointment.created', null), 'Cita creada');
});

test('delivery display: pending splits into queued / retrying / on hold', () => {
  assert.equal(deliveryDisplay({ status: 'pending', attempt_count: 0 }), 'queued');
  assert.equal(deliveryDisplay({ status: 'pending', attempt_count: 2 }), 'retrying');
  assert.equal(deliveryDisplay({ status: 'pending', attempt_count: 2 }, 'auto_paused'), 'on_hold');
  assert.equal(deliveryDisplay({ status: 'succeeded', attempt_count: 1 }, 'paused'), 'succeeded');
  // sending/1 = first try in flight; sending/2+ = a retry in flight (the API's status=retrying rule).
  assert.equal(deliveryDisplay({ status: 'sending', attempt_count: 1 }), 'sending');
  assert.equal(deliveryDisplay({ status: 'sending', attempt_count: 2 }), 'retrying');
  assert.equal(DELIVERY_DISPLAY.retrying.label, 'Reintentando');
  assert.equal(DELIVERY_DISPLAY.failed.tone, 'error');
  assert.equal(DELIVERY_DISPLAY.cancelled.tone, 'muted', 'red only for what needs action');
  assert.equal(lastStatusWord('succeeded'), 'OK');
  assert.equal(successRateLabel(0.934), '93 %');
  assert.equal(successRateLabel(null), '—');
});

test('fixed copy the spec pins word for word', () => {
  assert.equal(COPY.secretWarning, 'Guárdala ahora. No la volveremos a mostrar.');
  assert.equal(COPY.secretSaved, 'Ya la guardé');
  assert.equal(COPY.editNote, 'Los cambios aplican a lo que pase desde ahora.');
  assert.equal(COPY.previewCaption, 'Así se verá cada envío.');
  assert.equal(COPY.activateUntested, 'Activar sin probar');
  assert.equal(
    COPY.resendBody('n8n'),
    'Esto envía de nuevo los mismos datos a n8n. Si tu automatización envía mensajes, el cliente puede recibirlo otra vez.',
  );
  assert.equal(COPY.emptyTriggersBody, 'Cuando algo pase en MAI, avisamos a tu automatización.');
  assert.match(deleteBlockedReason(1), /1 automatización activa/);
  assert.match(deleteBlockedReason(2), /2 automatizaciones activas/);
});

const NOW = new Date('2026-11-16T15:00:00Z');

test('relative + exact time in the site timezone', () => {
  const now = NOW;
  assert.equal(relativeTime('2026-11-16T14:59:40Z', now), 'ahora');
  assert.equal(relativeTime('2026-11-16T14:48:00Z', now), 'hace 12 min');
  assert.equal(relativeTime('2026-11-16T12:00:00Z', now), 'hace 3 h');
  assert.equal(relativeTime('2026-11-16T15:10:00Z', now), 'en 10 min');
  assert.equal(relativeTime('garbage', now), '—');
  // 15:00Z is 10:00 in Bogotá (UTC-5, no DST).
  assert.match(exactTime('2026-11-16T15:00:00Z', 'America/Bogota'), /16 nov 2026, 10:00/);
  assert.match(exactTime('2026-11-16T15:00:00Z', 'America/Bogota', { withSeconds: true }), /10:00:00/);
});

test('relativeTime past 60 days falls back to a date in the SITE timezone, not the viewer’s', () => {
  const now = NOW;
  // 70 days earlier at 02:10Z: still 7 sept in Madrid, already 6 sept 21:10 in Bogotá.
  const old = new Date(now.getTime() - 70 * 86_400_000 - (12 * 60 + 50) * 60_000);
  assert.equal(relativeTime(old, now, 'America/Bogota'), exactTime(old, 'America/Bogota', { withYear: true }));
  assert.match(relativeTime(old, now, 'America/Bogota'), /^6 sept? 2026, 21:10$/);
  assert.match(relativeTime(old, now, 'Europe/Madrid'), /^7 sept? 2026, 04:10$/);
  // Under 60 days the timezone does not matter.
  assert.equal(relativeTime(new Date(now.getTime() - 12 * 60_000), now, 'Europe/Madrid'), 'hace 12 min');
});

test('day boundaries in the site timezone → API instants', () => {
  assert.equal(dayStartIso('2026-11-16', 'America/Bogota'), '2026-11-16T05:00:00.000Z');
  assert.equal(dayStartIso('2026-03-29', 'Europe/Madrid'), '2026-03-28T23:00:00.000Z');
  assert.equal(dayStartIso('nope', 'America/Bogota'), null);
  assert.equal(nextDay('2026-11-30'), '2026-12-01');
});

test('url, latency, json helpers', () => {
  assert.deepEqual(splitUrl('https://x.app.n8n.cloud/webhook/abc'), { host: 'x.app.n8n.cloud', path: '/webhook/abc' });
  const long = splitUrl('https://hooks.example.com/webhook/0123456789abcdef0123456789abcdef/mai');
  assert.equal(long.host, 'hooks.example.com');
  assert.ok(long.path.includes('…') && long.path.length <= 28, long.path);
  assert.equal(latencyLabel(850), '850 ms');
  assert.equal(latencyLabel(1240), '1,2 s');
  assert.equal(latencyLabel(null), '—');
  assert.equal(prettyJson('{"a":1}'), '{\n  "a": 1\n}');
});

test('Entregas filter → API query: tests visible by default, «Prueba» = tests only, «Reintentando» = virtual status', () => {
  assert.equal(deliveryQueryString({}), 'include_tests=1&limit=50');
  assert.equal(deliveryQueryString({ status: 'test' }), 'include_tests=only&limit=50');
  assert.equal(deliveryQueryString({ status: 'retrying', trigger_id: 't', cursor: 'c' }), 'include_tests=1&status=retrying&trigger_id=t&cursor=c&limit=50');
});
