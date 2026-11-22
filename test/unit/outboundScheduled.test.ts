import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import {
  ANCHORS,
  REASON,
  anchorDef,
  decideOccurrence,
  inQuietHours,
  occurrenceKey,
  parseSchedule,
  quietHoursEnd,
  scheduleSentence,
  type Schedule,
} from '../../src/outbound/schedule.js';
import {
  NO_WHATSAPP,
  buildWhatsappMessage,
  cleanParam,
  decorateWithWhatsapp,
  parseWhatsappTemplate,
  placeholderIndices,
  renderBody,
  whatsappRecipient,
  type WhatsappTemplate,
} from '../../src/outbound/whatsapp.js';
import { OUTBOUND_PRESETS } from '../../src/outbound/presets.js';
import { localShortDateTime } from '../../src/outbound/localTime.js';
import { occurrenceEventId } from '../../src/outbound/scheduled.js';
import { buildEnvelope, serializeEnvelope } from '../../src/outbound/payload.js';
import { localWallClockToUtc } from '../../src/scheduling/timezone.js';
import {
  canAdvance,
  initialState,
  stepperReducer,
  stepsFor,
  toCreateInput,
  toUnsaved,
  toUpdateInput,
  type StepperAction,
  type StepperState,
} from '../../web/lib/outbound/stepper.js';
import { scheduledSentence } from '../../web/lib/outbound/sentence.js';
import type { RegistryAnchor } from '../../web/lib/outbound/types.js';

/**
 * hooks-3 — the PURE rules of scheduled triggers and WhatsApp templates: schedule validation, the
 * occurrence decision (deadline, skip-late, quiet hours in America/Bogota), the exact Cloud API body
 * for Gallery's template, parameter hygiene, recipients (phone / wa_id / BSUID), and the stepper's
 * scheduled path + presets. The DB side (scheduler, send-time re-check) is in
 * test/integration/outboundScheduled.test.ts.
 */

const TZ = 'America/Bogota';
const bog = (local: string) => localWallClockToUtc(local, TZ);
const reminder = anchorDef('appointment.starts_at')!;
const afterDone = anchorDef('appointment.completed_at')!;
const sch = (over: Partial<Schedule> = {}): Schedule => ({ anchor: 'appointment.starts_at', offset_minutes: -60, skip_if_created_after_fire: true, quiet_hours: null, ...over });

// ── schedule validation ───────────────────────────────────────────────────────

test('parseSchedule: anchors, direction, 5 min – 7 days, defaults, quiet hours shape', () => {
  assert.deepEqual(parseSchedule({ anchor: 'appointment.starts_at' }), { ok: true, value: sch() });
  const after = parseSchedule({ anchor: 'appointment.completed_at' });
  assert.ok(after.ok && after.value.offset_minutes === 120 && after.value.quiet_hours?.mode === 'defer');
  assert.equal(parseSchedule({ anchor: 'contact.last_visit' }).ok, false);
  assert.match((parseSchedule({ anchor: 'appointment.starts_at', offset_minutes: 60 }) as { error: string }).error, /antes/);
  assert.match((parseSchedule({ anchor: 'appointment.completed_at', offset_minutes: -60 }) as { error: string }).error, /después/);
  assert.equal(parseSchedule({ anchor: 'appointment.starts_at', offset_minutes: -4 }).ok, false);
  assert.equal(parseSchedule({ anchor: 'appointment.starts_at', offset_minutes: -5 }).ok, true);
  assert.equal(parseSchedule({ anchor: 'appointment.starts_at', offset_minutes: -10080 }).ok, true);
  assert.equal(parseSchedule({ anchor: 'appointment.starts_at', offset_minutes: -10081 }).ok, false);
  assert.equal(parseSchedule({ anchor: 'appointment.starts_at', offset_minutes: -60.5 }).ok, false);
  assert.equal(parseSchedule({ anchor: 'appointment.starts_at', quiet_hours: { start: '21:00', end: '21:00', mode: 'defer' } }).ok, false);
  assert.equal(parseSchedule({ anchor: 'appointment.starts_at', quiet_hours: { start: '9pm', end: '08:00', mode: 'defer' } }).ok, false);
  assert.equal(parseSchedule({ anchor: 'appointment.starts_at', quiet_hours: { start: '21:00', end: '08:00', mode: 'later' } }).ok, false);
  assert.equal(scheduleSentence({ anchor: 'appointment.starts_at', offset_minutes: -60 }), '60 minutos antes de que empiece la cita');
  assert.equal(scheduleSentence({ anchor: 'appointment.completed_at', offset_minutes: 1440 }), '1 día después de que la cita se completa');
});

test('anchor registry: each anchor names its envelope type, statuses and deadline', () => {
  assert.deepEqual(ANCHORS.map((a) => [a.key, a.payloadType, a.direction]), [
    ['appointment.starts_at', 'appointment.reminder', 'before'],
    ['appointment.completed_at', 'appointment.after_completed', 'after'],
  ]);
  assert.deepEqual(reminder.validStatuses, ['scheduled', 'confirmed']);
  assert.deepEqual(afterDone.validStatuses, ['completed']);
});

// ── the occurrence decision ───────────────────────────────────────────────────

const facts = (over: Partial<Parameters<typeof decideOccurrence>[2]> = {}) => ({
  status: 'scheduled',
  createdAt: bog('2026-11-19T10:00'),
  anchor: bog('2026-11-20T15:00'),
  isTestData: false,
  timeZone: TZ,
  ...over,
});

test('decide: due on time → send at fire_at; deadline = the appointment start', () => {
  const now = bog('2026-11-20T14:00');
  const d = decideOccurrence(reminder, sch(), facts(), now);
  assert.equal(d.kind, 'send');
  assert.equal(d.fireAt.toISOString(), bog('2026-11-20T14:00').toISOString());
  assert.equal(d.deadline.toISOString(), bog('2026-11-20T15:00').toISOString());
});

test('decide: worker down 30 min — appointment in 20 min → sent late; already started → expired', () => {
  const late = decideOccurrence(reminder, sch(), facts({ anchor: bog('2026-11-20T14:50') }), bog('2026-11-20T14:30'));
  assert.equal(late.kind, 'send');
  assert.equal(late.kind === 'send' && late.sendAt.toISOString(), bog('2026-11-20T14:30').toISOString());
  const gone = decideOccurrence(reminder, sch(), facts({ anchor: bog('2026-11-20T14:20') }), bog('2026-11-20T14:30'));
  assert.deepEqual([gone.kind, 'reason' in gone && gone.reason], ['expired', REASON.startedBeforeSend]);
});

test('decide: cancelled / no-show / completed before the reminder → nothing sent, with the reason', () => {
  const now = bog('2026-11-20T14:00');
  for (const [status, reason] of [
    ['cancelled', REASON.cancelled],
    ['no_show', REASON.no_show],
    ['completed', REASON.completed],
  ] as const) {
    const d = decideOccurrence(reminder, sch(), facts({ status }), now);
    assert.deepEqual([d.kind, 'reason' in d && d.reason], ['cancelled', reason]);
  }
  assert.equal(decideOccurrence(reminder, sch(), facts({ status: 'confirmed' }), now).kind, 'send');
});

test('decide: booked 20 min before a −60 reminder → skipped; sent when the option is off; test data never', () => {
  const now = bog('2026-11-20T14:45');
  const f = facts({ createdAt: bog('2026-11-20T14:40') });
  const skipped = decideOccurrence(reminder, sch(), f, now);
  assert.deepEqual([skipped.kind, 'reason' in skipped && skipped.reason], ['cancelled', REASON.bookedLate]);
  assert.equal(decideOccurrence(reminder, sch({ skip_if_created_after_fire: false }), f, now).kind, 'send');
  const test = decideOccurrence(reminder, sch(), facts({ isTestData: true }), bog('2026-11-20T14:00'));
  assert.deepEqual([test.kind, 'reason' in test && test.reason], ['cancelled', REASON.testData]);
});

test('quiet hours (America/Bogota): wrap midnight, defer to the end, skip, defer past the deadline', () => {
  const q = { start: '21:00', end: '08:00', mode: 'defer' as const };
  assert.equal(inQuietHours(bog('2026-11-20T21:00'), q, TZ), true);
  assert.equal(inQuietHours(bog('2026-11-21T07:59'), q, TZ), true);
  assert.equal(inQuietHours(bog('2026-11-21T08:00'), q, TZ), false);
  assert.equal(inQuietHours(bog('2026-11-20T20:59'), q, TZ), false);
  assert.equal(quietHoursEnd(bog('2026-11-20T22:30'), q, TZ).toISOString(), bog('2026-11-21T08:00').toISOString());
  assert.equal(quietHoursEnd(bog('2026-11-21T03:00'), q, TZ).toISOString(), bog('2026-11-21T08:00').toISOString());
  // Bogotá is UTC−5 all year: 08:00 local = 13:00Z.
  assert.equal(quietHoursEnd(bog('2026-11-21T03:00'), q, TZ).toISOString().slice(11, 16), '13:00');

  // Pedir reseña: completed 20:00 + 120 min = 22:00 → deferred to 08:00 (deadline = fire + 24 h).
  const review = parseSchedule({ anchor: 'appointment.completed_at' });
  assert.ok(review.ok);
  const done = facts({ status: 'completed', anchor: bog('2026-11-20T20:00') });
  const d = decideOccurrence(afterDone, review.value, done, bog('2026-11-20T22:00'));
  assert.equal(d.kind, 'send');
  assert.equal(d.kind === 'send' && d.sendAt.toISOString(), bog('2026-11-21T08:00').toISOString());
  const skip = decideOccurrence(afterDone, { ...review.value, quiet_hours: { ...q, mode: 'skip' } }, done, bog('2026-11-20T22:00'));
  assert.deepEqual([skip.kind, 'reason' in skip && skip.reason], ['cancelled', REASON.quietSkip(q)]);
  // A reminder at 22:00 for a 23:00 appointment: the window ends after the appointment → dropped.
  const tooLate = decideOccurrence(reminder, sch({ quiet_hours: q }), facts({ anchor: bog('2026-11-20T23:00') }), bog('2026-11-20T22:00'));
  assert.deepEqual([tooLate.kind, 'reason' in tooLate && tooLate.reason], ['cancelled', REASON.quietTooLate(q)]);
  // Catch-up: fire_at 20:50 (outside) but the worker only runs at 21:30 (inside) → judged at 21:30.
  const caught = decideOccurrence(afterDone, review.value, facts({ status: 'completed', anchor: bog('2026-11-20T18:50') }), bog('2026-11-20T21:30'));
  assert.equal(caught.kind === 'send' && caught.sendAt.toISOString(), bog('2026-11-21T08:00').toISOString());
});

test('occurrence identity: the key is the anchor text; the envelope id is stable per (trigger, occurrence)', () => {
  const k = occurrenceKey('appointment', 'a1', '2026-11-20T20:00:00.123456Z');
  assert.equal(k, 'appointment:a1:2026-11-20T20:00:00.123456Z');
  const t = '11111111-1111-4111-8111-111111111111';
  assert.equal(occurrenceEventId(t, k), occurrenceEventId(t, k));
  assert.notEqual(occurrenceEventId(t, k), occurrenceEventId(t, 'appointment:a1:2026-11-20T21:00:00.000000Z'));
  assert.match(occurrenceEventId(t, k), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(localShortDateTime(bog('2026-11-20T14:30'), TZ), 'vie 20 nov, 2:30 p. m.');
});

// ── WhatsApp template ─────────────────────────────────────────────────────────

const GALLERY = {
  name: 'recordatorio_cita',
  language: 'es_CO',
  body_text:
    'Hola {{1}}, te recordamos tu cita de {{2}} a las {{3}} con {{4}} en Gallery, Calle 77a #13-19. ¿Nos confirmas tu asistencia?',
  header_text: 'Recordatorio de tu cita',
  body_params: [
    { index: 1, field: 'contact.first_name', fallback: '…' },
    { index: 2, field: 'service.name', fallback: '…' },
    { index: 3, field: 'appointment.starts_at_local_time', fallback: null },
    { index: 4, field: 'staff.name', fallback: 'nuestro equipo' },
  ],
  quick_reply_payloads: ['confirm:{appointment.id}', 'change:{appointment.id}'],
};
const snap = (over: Record<string, string | number | null> = {}) => ({
  'appointment.id': '123',
  'contact.id': 'c-9',
  'contact.first_name': 'Juan',
  'contact.phone': '+573001234567',
  'contact.whatsapp_id': null,
  'service.name': 'Corte',
  'appointment.starts_at_local_time': '3:30 p. m.',
  'staff.name': 'Federico',
  ...over,
});
const parsed = (raw: unknown = GALLERY): WhatsappTemplate => {
  const p = parseWhatsappTemplate(raw, 'appointment.reminder');
  assert.ok(p.ok, !p.ok ? p.error : '');
  return p.value;
};

test("Gallery's template → the exact Cloud API body (one POST in n8n, nothing else to compute)", () => {
  const r = buildWhatsappMessage(parsed(), snap(), 'appointment.reminder');
  assert.ok(r.ok);
  const expected = {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to: '573001234567',
    type: 'template',
    template: {
      name: 'recordatorio_cita',
      language: { code: 'es_CO' },
      components: [
        {
          type: 'body',
          parameters: [
            { type: 'text', text: 'Juan' },
            { type: 'text', text: 'Corte' },
            { type: 'text', text: '3:30 p. m.' },
            { type: 'text', text: 'Federico' },
          ],
        },
        { type: 'button', sub_type: 'quick_reply', index: '0', parameters: [{ type: 'payload', payload: 'confirm:123' }] },
        { type: 'button', sub_type: 'quick_reply', index: '1', parameters: [{ type: 'payload', payload: 'change:123' }] },
      ],
    },
  };
  assert.equal(JSON.stringify(r.value.message), JSON.stringify(expected), 'same bytes, same key order');
  assert.equal(r.value.to, '573001234567');
  assert.equal(r.value.recipient_field, 'to');
  assert.equal(
    renderBody(GALLERY.body_text, r.texts),
    'Hola Juan, te recordamos tu cita de Corte a las 3:30 p. m. con Federico en Gallery, Calle 77a #13-19. ¿Nos confirmas tu asistencia?',
  );
  // header/body text are for the preview only — never in the message.
  assert.ok(!JSON.stringify(r.value.message).includes('Recordatorio de tu cita'));
  assert.ok(!JSON.stringify(r.value.message).includes('te recordamos'));
});

test('param hygiene: no newlines/tabs/space runs, trimmed, ≤ 200; fallback on empty; missing time → not sent', () => {
  assert.equal(cleanParam('  Juan\n\tCarlos    Pérez  '), 'Juan Carlos Pérez');
  assert.equal(cleanParam(''), '');
  assert.equal(cleanParam(null), '');
  assert.equal(cleanParam('x'.repeat(250)).length, 200);
  const r = buildWhatsappMessage(parsed(), snap({ 'staff.name': '   ', 'contact.first_name': 'Ana\nMaría' }), 'appointment.reminder');
  assert.ok(r.ok);
  const texts = ((r.value.message.template as { components: { parameters: { text: string }[] }[] }).components[0].parameters).map((p) => p.text);
  assert.deepEqual(texts, ['Ana María', 'Corte', '3:30 p. m.', 'nuestro equipo']);
  for (const t of texts) assert.ok(t.length > 0 && !/[\n\t]| {5,}/.test(t));
  assert.deepEqual(buildWhatsappMessage(parsed(), snap({ 'appointment.starts_at_local_time': null }), 'appointment.reminder'), { ok: false, reason: 'Sin hora de cita.' });
});

test('recipients: phone → to; wa_id → to; BSUID (username-only) → recipient, no to; nothing → not sent', () => {
  assert.deepEqual(whatsappRecipient(snap()), { field: 'to', value: '573001234567' });
  assert.deepEqual(whatsappRecipient(snap({ 'contact.phone': null, 'contact.whatsapp_id': '573009998877' })), { field: 'to', value: '573009998877' });
  assert.deepEqual(whatsappRecipient(snap({ 'contact.phone': null, 'contact.whatsapp_id': 'CO.1234567890123' })), { field: 'recipient', value: 'CO.1234567890123' });
  const b = buildWhatsappMessage(parsed(), snap({ 'contact.phone': null, 'contact.whatsapp_id': 'CO.1234567890123' }), 'appointment.reminder');
  assert.ok(b.ok);
  assert.equal(b.value.message.recipient, 'CO.1234567890123');
  assert.ok(!('to' in b.value.message), 'a BSUID send omits `to`');
  assert.equal(b.value.recipient_field, 'recipient');
  assert.deepEqual(buildWhatsappMessage(parsed(), snap({ 'contact.phone': null }), 'appointment.reminder'), { ok: false, reason: NO_WHATSAPP });
  // A test send goes to the typed phone only, never the contact's.
  const t = buildWhatsappMessage(parsed(), snap(), 'appointment.reminder', '+573105556677');
  assert.ok(t.ok && t.value.message.to === '573105556677');
});

test('template validation on save', () => {
  const bad = (patch: Record<string, unknown>) => {
    const r = parseWhatsappTemplate({ ...GALLERY, ...patch }, 'appointment.reminder');
    assert.equal(r.ok, false, JSON.stringify(patch));
    return (r as { error: string }).error;
  };
  assert.match(bad({ name: 'Recordatorio Cita' }), /minúsculas/);
  assert.match(bad({ language: 'spanish' }), /idioma/);
  assert.match(bad({ body_params: GALLERY.body_params.slice(0, 3) }), /4 variable/);
  assert.match(bad({ body_text: 'Hola {{1}} y {{3}}', body_params: [GALLERY.body_params[0], { ...GALLERY.body_params[2], index: 2 }] }), /falta \{\{2\}\}/);
  assert.match(bad({ body_params: [{ ...GALLERY.body_params[0], field: 'payment.amount' }, ...GALLERY.body_params.slice(1)] }), /Elige un dato para \{\{1\}\}/);
  assert.match(bad({ quick_reply_payloads: ['a', 'b', 'c', 'd'] }), /Hasta 3/);
  assert.match(bad({ quick_reply_payloads: ['confirm:{appointment.reference}'] }), /solo admite/);
  assert.match(bad({ quick_reply_payloads: ['x'.repeat(230) + '{appointment.id}'] }), /demasiado largo/);
  assert.match(bad({ header_text: 'Hola {{1}}' }), /encabezado/);
  assert.equal(parseWhatsappTemplate(GALLERY, 'payment.recorded').ok, false, 'appointment triggers only');
  assert.equal(parseWhatsappTemplate(GALLERY, 'appointment.created').ok, true, 'event triggers on appointments too');
  assert.deepEqual(placeholderIndices('{{2}} {{1}} {{ 1 }}'), [1, 2]);
  // No variables, no buttons: no components at all.
  const plain = parseWhatsappTemplate({ ...GALLERY, body_text: 'Gracias por venir', body_params: [], quick_reply_payloads: [] }, 'appointment.after_completed');
  assert.ok(plain.ok);
  const m = buildWhatsappMessage(plain.value, snap(), 'appointment.after_completed');
  assert.ok(m.ok && !('components' in (m.value.message.template as object)));
});

test('decorateWithWhatsapp: adds data.whatsapp for a trigger with a template; passes through without', () => {
  const trigger = { kind: 'scheduled', event_type: null, schedule: sch(), whatsapp_template: GALLERY };
  const r = decorateWithWhatsapp(trigger, snap(), { contact: { first_name: 'Juan' } });
  assert.ok(r.ok);
  assert.equal((r.data.whatsapp as { to: string }).to, '573001234567');
  assert.deepEqual(decorateWithWhatsapp({ ...trigger, whatsapp_template: null }, snap(), { a: { b: 1 } }), { ok: true, data: { a: { b: 1 } } });
  assert.deepEqual(decorateWithWhatsapp(trigger, snap({ 'contact.phone': null }), {}), { ok: false, reason: NO_WHATSAPP });
});

test('envelope: scheduled type + trigger.schedule, documented key order', () => {
  const env = buildEnvelope({
    eventId: '11111111-1111-4111-8111-111111111111',
    deliveryId: '22222222-2222-4222-8222-222222222222',
    type: 'appointment.reminder',
    occurredAt: bog('2026-11-20T14:00'),
    test: false,
    client: { id: 'c', name: 'Gallery' },
    trigger: { id: 't', name: 'Recordatorio', schedule: { anchor: 'appointment.starts_at', offset_minutes: -60 } },
    data: {},
  });
  assert.deepEqual(env.trigger, { id: 't', name: 'Recordatorio', schedule: { anchor: 'appointment.starts_at', offset_minutes: -60 } });
  assert.match(serializeEnvelope(env as never), /^\{"id":"evt_[0-9a-f]{32}","delivery_id":"dlv_[0-9a-f]{32}","type":"appointment\.reminder"/);
});

// ── presets + stepper (web/lib, pure) ─────────────────────────────────────────

const ANCHOR_REMINDER: RegistryAnchor = {
  key: 'appointment.starts_at',
  label: 'antes de que empiece la cita',
  type: 'appointment.reminder',
  type_label: 'Recordatorio de cita',
  description: '…',
  entity: 'appointment',
  direction: 'before',
  min_offset_minutes: 5,
  max_offset_minutes: 10080,
  default_offset_minutes: -60,
  default_skip_if_created_after_fire: true,
  default_quiet_hours: null,
  fields: [],
  default_fields: ['appointment.id'],
  filter_keys: ['booking_channel'],
};
const ANCHOR_AFTER: RegistryAnchor = {
  ...ANCHOR_REMINDER,
  key: 'appointment.completed_at',
  label: 'después de que la cita se completa',
  type: 'appointment.after_completed',
  direction: 'after',
  default_offset_minutes: 120,
  default_skip_if_created_after_fire: false,
  default_quiet_hours: { start: '21:00', end: '08:00', mode: 'defer' },
};
const run = (s: StepperState, ...as: StepperAction[]) => as.reduce(stepperReducer, s);

test('presets: «Recordatorio de cita» and «Pedir reseña» carry the documented defaults', () => {
  const [rem, rev] = OUTBOUND_PRESETS;
  assert.deepEqual([rem.key, rem.schedule], ['appointment_reminder', sch()]);
  assert.deepEqual(rem.whatsapp.body_params.map((p) => [p.index, p.field, p.fallback]), [
    [1, 'contact.first_name', 'cliente'],
    [2, 'service.name', 'tu servicio'],
    [3, 'appointment.starts_at_local_time', null],
    [4, 'staff.name', 'nuestro equipo'],
  ]);
  assert.deepEqual(rem.whatsapp.quick_reply_payloads, ['confirm:{appointment.id}', 'change:{appointment.id}']);
  assert.deepEqual(rev.schedule, { anchor: 'appointment.completed_at', offset_minutes: 120, skip_if_created_after_fire: false, quiet_hours: { start: '21:00', end: '08:00', mode: 'defer' } });
  assert.deepEqual(rev.whatsapp.body_params.map((p) => p.field), ['contact.first_name']);
  for (const p of OUTBOUND_PRESETS) assert.ok(parseSchedule(p.schedule).ok, p.key);
});

test('stepper: the scheduled path — anchor, «¿Cuánto tiempo?», validation, create body', () => {
  let s = run(initialState(), { type: 'selectAnchor', anchor: ANCHOR_REMINDER });
  assert.equal(s.kind, 'scheduled');
  assert.equal(s.eventType, 'appointment.reminder');
  assert.deepEqual([s.schedule?.amount, s.schedule?.unit], ['60', 'minutes']);
  assert.ok(canAdvance(1, s).ok);
  s = run(s, { type: 'setAmount', amount: '3' });
  assert.equal(canAdvance(1, s).ok, false, '3 minutes is below the minimum');
  s = run(s, { type: 'setUnit', unit: 'hours' });
  assert.ok(canAdvance(1, s).ok);
  s = run(s, { type: 'setUnit', unit: 'days' }, { type: 'setAmount', amount: '8' });
  assert.equal(canAdvance(1, s).ok, false, '8 days is above the maximum');
  s = run(s, { type: 'setAmount', amount: '1' }, { type: 'setQuietHours', value: { start: '21:00', end: '08:00', mode: 'skip' } });
  s = run(s, { type: 'selectDestination', id: 'd1', name: 'n8n' }, { type: 'setName', name: 'Recordatorio' });
  assert.deepEqual(stepsFor(s), [1, 2, 3, 4, 6, 5], 'appointment triggers offer the WhatsApp step');
  assert.deepEqual(toCreateInput(s), {
    name: 'Recordatorio',
    destination_id: 'd1',
    fields: ['appointment.id'],
    filters: {},
    enabled: true,
    kind: 'scheduled',
    schedule: { anchor: 'appointment.starts_at', offset_minutes: -1440, skip_if_created_after_fire: true, quiet_hours: { start: '21:00', end: '08:00', mode: 'skip' } },
  });
  // Switching the moment flips the direction and its defaults.
  const a = run(s, { type: 'selectAnchor', anchor: ANCHOR_AFTER });
  assert.deepEqual([a.eventType, a.schedule?.direction, a.schedule?.amount, a.schedule?.unit], ['appointment.after_completed', 'after', '2', 'hours']);
  assert.equal(stepsFor({ eventType: 'payment.recorded' }).includes(6), false, 'no WhatsApp step for payments');
});

test('stepper: preset prefill + the WhatsApp step rows and checks', () => {
  let s = run(initialState(), { type: 'applyPreset', preset: OUTBOUND_PRESETS[0], anchor: ANCHOR_REMINDER });
  assert.equal(s.templateKey, 'appointment_reminder');
  assert.equal(s.name, 'Recordatorio de cita');
  assert.deepEqual(s.whatsapp?.quickReplies, ['confirm:{appointment.id}', 'change:{appointment.id}']);
  // WA-1: a preset starts in «meta» mode (pick an approved template); without a connection the
  // owner takes «Configurar a mano» — the hooks-3 form, with the preset's mappings kept.
  assert.equal(s.whatsapp?.mode, 'meta');
  assert.equal((canAdvance(6, s) as { reason: string }).reason, 'Elige una plantilla de la lista.');
  s = run(s, { type: 'waUseManual' });
  assert.equal(s.whatsapp?.mode, 'manual');
  assert.equal(canAdvance(6, s).ok, false, 'name + text still the owner’s');
  s = run(s, { type: 'setWhatsapp', patch: { name: 'recordatorio_cita', body: GALLERY.body_text } });
  assert.ok(canAdvance(6, s).ok, 'the preset mappings cover {{1}}..{{4}}');
  s = run(s, { type: 'setWhatsapp', patch: { body: `${GALLERY.body_text} {{5}}` } });
  assert.match((canAdvance(6, s) as { reason: string }).reason, /\{\{5\}\}/);
  s = run(s, { type: 'setWaParam', index: 5, patch: { field: 'site.name' } });
  assert.ok(canAdvance(6, s).ok);
  const unsaved = toUnsaved(s);
  assert.equal(unsaved.kind, 'scheduled');
  assert.deepEqual(unsaved.whatsapp_template?.body_params.map((p) => [p.index, p.fallback]), [
    [1, 'cliente'],
    [2, 'tu servicio'],
    [3, null],
    [4, 'nuestro equipo'],
    [5, null],
  ]);
  const off = run(s, { type: 'disableWhatsapp' });
  assert.ok(canAdvance(6, off).ok, 'the step is optional');
  assert.equal(toUpdateInput({ ...off, mode: 'edit' }).whatsapp_template, null);
});

test('list row: «60 min antes · próximo envío vie 2:30 p. m. (Juan)»', () => {
  const catalog = { services: [], staff: [], sites: [] };
  const t = {
    schedule: sch(),
    filters: {},
    next_occurrence: { appointment_id: 'a', fire_at: bog('2026-11-20T14:30').toISOString(), send_at: bog('2026-11-20T14:30').toISOString(), first_name: 'Juan', label: '' },
  };
  assert.equal(scheduledSentence(t, catalog, TZ), '60 min antes · próximo envío vie 2:30 p. m. (Juan)');
  assert.equal(scheduledSentence({ ...t, next_occurrence: null }, catalog, TZ), '60 min antes · sin envíos próximos');
});
