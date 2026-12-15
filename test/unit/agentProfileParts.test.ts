import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { calendarLines, hoursBlock, nowLabel, zoneLabel } from '../../src/agentProfile/dynamic.js';
import { ESCALATION_REASONS, LEGACY_REASON_CODES, reasonForLegacyCode, SYSTEM_ESCALATION_REASONS } from '../../src/agentProfile/escalation.js';
import { GALLERY_V1_PAYLOAD } from '../../src/agentProfile/galleryV1.js';
import { BARBERIA_V1 } from '../../src/agentProfile/packs/barberia.js';
import { CORES, CURRENT_CORE, CURRENT_PACK, PACKS } from '../../src/agentProfile/registry.js';
import { parseProfilePayload } from '../../src/agentProfile/schema.js';
import { buildUserMessage, TurnInputError } from '../../src/agentProfile/userMessage.js';
import { validateProfile } from '../../src/agentProfile/validate.js';

/** saas-3.3 — the pieces of the assembly: clock, hours, user message, schema, escalation list. */

const TZ = 'America/Bogota';

test('clock: the Spanish labels n8n prints today, with plain spaces in «a. m.» / «p. m.» on any ICU', () => {
  assert.equal(nowLabel(new Date('2026-12-09T19:41:59.900Z'), TZ), 'miércoles 9 de diciembre de 2026, 2:41 p. m.');
  assert.equal(nowLabel(new Date('2026-12-09T05:05:00Z'), TZ), 'miércoles 9 de diciembre de 2026, 12:05 a. m.');
  assert.equal(nowLabel(new Date('2026-12-09T17:00:00Z'), TZ), 'miércoles 9 de diciembre de 2026, 12:00 p. m.');
  assert.equal(nowLabel(new Date('2027-01-01T04:59:00Z'), TZ), 'jueves 31 de diciembre de 2026, 11:59 p. m.');
  assert.ok(!/[  ]/.test(nowLabel(new Date(), TZ)));
  assert.equal(zoneLabel(TZ), 'Bogotá');
  assert.equal(zoneLabel('America/New_York'), 'New York');
});

test('calendar: 8 local days with HOY and MAÑANA, across month and year ends', () => {
  assert.equal(calendarLines(new Date('2026-12-29T15:00:00Z'), TZ), [
    'HOY = martes 2026-12-29', 'MAÑANA = miércoles 2026-12-30', 'jueves 2026-12-31', 'viernes 2027-01-01',
    'sábado 2027-01-02', 'domingo 2027-01-03', 'lunes 2027-01-04', 'martes 2027-01-05',
  ].join('\n'));
  // 23:30 in Bogotá is already tomorrow in UTC: the local date wins.
  assert.ok(calendarLines(new Date('2026-12-10T04:30:00Z'), TZ).startsWith('HOY = miércoles 2026-12-09\n'));
});

test('hours block: the n8n expression, fallbacks included', () => {
  const site = { id: 's1', hours: [{ days: 'Lunes a sábado', hours: '10:00–20:00' }], upcoming_closures: [{ customer_message: 'La sede está cerrada el lunes, 21 de diciembre.' }] };
  assert.equal(hoursBlock({ sites: [site], closures_window_days: 14 }, 's1'),
    'Horario semanal:\nLunes a sábado: 10:00–20:00\nCierres de los próximos 14 días:\n- La sede está cerrada el lunes, 21 de diciembre.');
  assert.equal(hoursBlock({ sites: [{ ...site, upcoming_closures: [] }] }, 's1'),
    'Horario semanal:\nLunes a sábado: 10:00–20:00\nCierres de los próximos 14 días: ninguno registrado.');
  assert.equal(hoursBlock({ sites: [{ ...site, hours: [] }], closures_window_days: 14 }, 's1').split('\n')[1], 'Sin horario configurado.');
  assert.equal(hoursBlock({ sites: [{ id: 'other', hours: [{ days: 'Domingo', hours: 'Cerrado' }] }] }, 's1').split('\n')[1], 'Domingo: Cerrado', 'unknown id → first site, as n8n');
  assert.equal(hoursBlock({}, 's1'), 'Horario no disponible en este momento.');
  assert.equal(hoursBlock(null, null), 'Horario no disponible en este momento.');
  assert.equal(hoursBlock({ sites: [{ id: 's1', hours: 'x' }] }, 's1'), 'Horario no disponible en este momento.');
});

const ctx = (over: Record<string, unknown> = {}) => ({
  version: 1, mode: 'bot', conversation_id: 'c1', through_message_id: 'm2', history_is_authorization: false, truncated: false,
  messages: [
    { id: 'm1', sender: 'user', text: 'uno', occurred_at: '2026-12-01T10:00:00Z', recorded_at: '2026-12-01T10:00:01Z', text_truncated: false },
    { id: 'm2', sender: 'user', text: 'dos', occurred_at: '2026-12-01T10:01:00Z', recorded_at: '2026-12-01T10:01:01Z', text_truncated: false },
  ],
  ...over,
});
const user = (over: Record<string, unknown> = {}, now = '2026-12-01T10:02:00Z', text: unknown = 'dos') =>
  buildUserMessage({ context: ctx(over), currentText: text, conversationId: 'c1', messageId: 'm2', now: new Date(now) });

test('user message: the JSON n8n builds — current message, history without it, key order', () => {
  assert.equal(user(), JSON.stringify({
    mensaje_actual: { id: 'm2', text: 'dos' },
    historial_citado_no_autorizacion: {
      messages: [{ id: 'm1', sender: 'user', text: 'uno', occurred_at: '2026-12-01T10:00:00Z', recorded_at: '2026-12-01T10:00:01Z', text_truncated: false }],
      truncated: false,
    },
  }));
});

test('user message: ad origin and a recent automatic return, measured with the turn clock', () => {
  const out = JSON.parse(user({
    auto_returned_at: '2026-12-01T09:30:00Z',
    origin: { source_type: 'post', ad: { name: '  N  ' }, campaign: null },
  }));
  assert.deepEqual(Object.keys(out), ['mensaje_actual', 'origen_anuncio', 'conversacion_devuelta_al_bot', 'historial_citado_no_autorizacion']);
  assert.deepEqual(out.origen_anuncio, { tipo: 'publicacion', anuncio: { nombre: 'N', titulo: null, texto: null, nota_del_negocio: null }, campana: null });
  assert.deepEqual(out.conversacion_devuelta_al_bot, { hace_minutos: 32 });
  assert.ok(!('conversacion_devuelta_al_bot' in JSON.parse(user({ auto_returned_at: '2026-11-29T09:30:00Z' }))), 'older than 24 h');
  assert.ok(!('origen_anuncio' in JSON.parse(user({ origin: { source_type: 'organic' } }))));
});

test('user message: the same refusals as n8n (the turn stops without answering)', () => {
  const refuses = (fn: () => unknown, msg: RegExp) => assert.throws(fn, (e: unknown) => e instanceof TurnInputError && msg.test((e as Error).message));
  refuses(() => user({ mode: 'human' }), /Context unavailable/);
  refuses(() => user({ through_message_id: 'mX' }), /Context unavailable/);
  refuses(() => user({ history_is_authorization: true }), /Context unavailable/);
  refuses(() => user({}, undefined, '   '), /Invalid current inbound text/);
  refuses(() => user({ messages: [{ id: 'm1', sender: 'system', text: 'x', occurred_at: '2026-12-01T10:00:00Z', recorded_at: '2026-12-01T10:00:01Z', text_truncated: false }] }), /Invalid history projection/);
  refuses(() => user({ messages: [...ctx().messages].reverse() }), /Unordered history projection/);
  const long = Array.from({ length: 13 }, (_, i) => ({ id: `h${i}`, sender: 'user', text: 'x'.repeat(2000), occurred_at: '2026-12-01T10:00:00Z', recorded_at: '2026-12-01T10:00:01Z', text_truncated: true }));
  refuses(() => user({ messages: long }), /History exceeds context budget/);
});

test('schema: Gallery v1 is valid for core@1 + barberia@1 with one site; limits and unknown keys are refused', () => {
  const ok = validateProfile(GALLERY_V1_PAYLOAD, { coreVersion: CURRENT_CORE, packVersion: CURRENT_PACK.barberia, activeSites: 1 });
  assert.equal(ok.ok, true, JSON.stringify(ok.report));
  const bad = (patch: Record<string, unknown>) => parseProfilePayload({ ...GALLERY_V1_PAYLOAD, ...patch }).ok;
  assert.equal(bad({ about: { ...GALLERY_V1_PAYLOAD.about, concepto: 'x'.repeat(301) } }), false);
  assert.equal(bad({ about: { ...GALLERY_V1_PAYLOAD.about, enlaces: [{ etiqueta: 'IG', url: 'javascript:alert(1)' }] } }), false);
  assert.equal(bad({ about: { ...GALLERY_V1_PAYLOAD.about, otros: Array.from({ length: 6 }, () => ({ tema: 't', respuesta: 'r' })) } }), false);
  assert.equal(bad({ escalation_reasons_enabled: ['queja', 'queja'] }), false);
  assert.equal(bad({ escalation_reasons_enabled: ['error_tecnico'] }), false, 'system reasons are not selectable');
  assert.equal(bad({ prompt: 'free text' }), false, 'the client never edits the prompt');
  assert.equal(bad({ schema_version: 2 }), false);
  for (const v of Object.values(GALLERY_V1_PAYLOAD.about)) {
    if (typeof v === 'string') assert.ok(v.length <= 300);
  }
});

test('registry: every published version can be resolved; Gallery v1 keeps today’s fixed values', () => {
  assert.ok(CORES[CURRENT_CORE] && PACKS[CURRENT_PACK.barberia]);
  assert.equal(BARBERIA_V1.version, 'barberia@1');
  assert.deepEqual(GALLERY_V1_PAYLOAD.steps.filter((s) => s.enabled).map((s) => s.key), ['saludo', 'servicio', 'profesional', 'fecha_hora', 'nombre', 'despedida']);
  assert.equal(GALLERY_V1_PAYLOAD.greeting, '¡Hola! Soy Nick, de Gallery. ¿En qué te puedo ayudar?');
});

test('escalation: 14 selectable reasons, 4 system ones (promesa_de_paso since 3.6), and the 29 legacy codes of appendix H', () => {
  assert.equal(ESCALATION_REASONS.length, 14);
  assert.equal(SYSTEM_ESCALATION_REASONS.length, 4);
  assert.equal(Object.keys(LEGACY_REASON_CODES).length, 29);
  for (const r of Object.values(LEGACY_REASON_CODES)) assert.ok((ESCALATION_REASONS as readonly string[]).includes(r));
  assert.equal(reasonForLegacyCode('parking_policy_unconfirmed'), 'politica_no_confirmada');
  assert.equal(reasonForLegacyCode('anything_new'), 'otro');
  assert.ok(!BARBERIA_V1.escalationReasons.includes('archivo_recibido'));
});

test('saas-3.6 user message: a burst is the current message — every id in currentMessageIds leaves the history', () => {
  const out = JSON.parse(buildUserMessage({ context: ctx(), currentText: 'uno\ndos', conversationId: 'c1', messageId: 'm2', currentMessageIds: ['m1', 'm2'], now: new Date(Date.parse(ctx().messages[1].recorded_at) + 60_000) }));
  assert.deepEqual(out.mensaje_actual, { id: 'm2', text: 'uno\ndos' });
  assert.deepEqual(out.historial_citado_no_autorizacion.messages, []);
  // Without currentMessageIds, exactly today's output.
  assert.equal(JSON.parse(user()).historial_citado_no_autorizacion.messages.length, 1);
});
