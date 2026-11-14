import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { computeSignature, generateSecret, signatureHeader, verifySignature } from '../../src/outbound/signing.js';
import { matchesFilters, parseFilters } from '../../src/outbound/filters.js';
import { buildEnvelope, selectData, serializeEnvelope, withDeliveryId } from '../../src/outbound/payload.js';
import { BOOKING_CHANNELS, OUTBOUND_API_VERSION, OUTBOUND_EVENTS, fieldKeysOf, validateFields } from '../../src/outbound/registry.js';
import { backoffMs, classifyAttempt, parseRetryAfter } from '../../src/outbound/retry.js';
import { RETRY_SCHEDULE_MS, parsePublicId, publicId } from '../../src/outbound/constants.js';
import { isoWithOffset, localDate, localText, localTime } from '../../src/outbound/localTime.js';
import { bookingChannelOf } from '../../src/outbound/snapshot.js';
import { cancelledByFor, sourceForActor, sourceForOrigin } from '../../src/outbound/emit.js';
import { zonedPartsToUtc } from '../../src/scheduling/timezone.js';

/** HOOKS-1 — the pure core: signing, filters, payload/envelope, registry, retry, local time. */

// ── signing ───────────────────────────────────────────────────────────────────

test('signature: the documented algorithm — HMAC-SHA256(secret, "<t>.<raw body>") hex', () => {
  const secret = generateSecret();
  assert.match(secret, /^whsec_[A-Za-z0-9_-]{43}$/, '32 random bytes, base64url, whsec_ prefix');
  assert.notEqual(generateSecret(), secret);
  const body = '{"id":"evt_1","type":"appointment.created"}';
  const t = 1_700_000_000;
  const header = signatureHeader(body, [secret], t);
  assert.equal(header, `t=${t},v1=${computeSignature(secret, t, body)}`);
  assert.ok(verifySignature({ header, rawBody: body, secret, nowSeconds: t + 10 }));
  assert.ok(!verifySignature({ header, rawBody: body.replace('created', 'cancelled'), secret, nowSeconds: t }), 'tampered body');
  assert.ok(!verifySignature({ header, rawBody: body, secret: generateSecret(), nowSeconds: t }), 'wrong secret');
  assert.ok(!verifySignature({ header, rawBody: body, secret, nowSeconds: t + 301 }), 'outside the 5-minute window');
  assert.ok(!verifySignature({ header, rawBody: body, secret, nowSeconds: t - 301 }), 'from the future too');
  assert.ok(!verifySignature({ header: 'v1=abc', rawBody: body, secret, nowSeconds: t }), 'no timestamp');
});

test('signature during rotation: two v1 values, either secret verifies', () => {
  const next = generateSecret();
  const prev = generateSecret();
  const body = '{"a":1}';
  const header = signatureHeader(body, [next, prev], 1_700_000_000);
  assert.equal(header.split(',').filter((p) => p.startsWith('v1=')).length, 2);
  assert.ok(verifySignature({ header, rawBody: body, secret: next, nowSeconds: 1_700_000_000 }));
  assert.ok(verifySignature({ header, rawBody: body, secret: prev, nowSeconds: 1_700_000_000 }));
  assert.throws(() => signatureHeader(body, [], 1));
});

// ── filters ───────────────────────────────────────────────────────────────────

const S1 = '11111111-1111-4111-8111-111111111111';
const S2 = '22222222-2222-4222-8222-222222222222';
const snap = { 'appointment.booking_channel': 'whatsapp', 'service.id': S1, 'staff.id': S2, 'site.id': S1 };

test('filters: each key matches and fails; AND across keys, OR within a key; absent = no constraint', () => {
  assert.ok(matchesFilters({}, snap));
  assert.ok(matchesFilters(null, snap));
  assert.ok(matchesFilters({ booking_channel: ['whatsapp'] }, snap));
  assert.ok(!matchesFilters({ booking_channel: ['booking_page'] }, snap));
  assert.ok(matchesFilters({ booking_channel: ['agenda', 'whatsapp'] }, snap), 'OR within');
  assert.ok(matchesFilters({ service_id: [S1] }, snap));
  assert.ok(!matchesFilters({ service_id: [S2] }, snap));
  assert.ok(matchesFilters({ staff_id: [S2] }, snap));
  assert.ok(!matchesFilters({ staff_id: [S1] }, snap));
  assert.ok(matchesFilters({ site_id: [S1] }, snap));
  assert.ok(!matchesFilters({ site_id: [S2] }, snap));
  assert.ok(matchesFilters({ booking_channel: ['whatsapp'], staff_id: [S2] }, snap), 'AND both true');
  assert.ok(!matchesFilters({ booking_channel: ['whatsapp'], staff_id: [S1] }, snap), 'AND one false');
});

test('filters fail closed: unknown key, empty list, non-array, missing snapshot value', () => {
  assert.ok(!matchesFilters({ contact_id: [S1] }, snap));
  assert.ok(!matchesFilters({ staff_id: [] }, snap));
  assert.ok(!matchesFilters({ staff_id: S2 as never }, snap));
  assert.ok(!matchesFilters({ staff_id: [S2] }, {}));
});

test('filter validation: allowed keys per event, values typed, booking channels known', () => {
  assert.ok(parseFilters('appointment.created', undefined).ok);
  const ok = parseFilters('appointment.created', { booking_channel: ['whatsapp', 'whatsapp'], staff_id: [S2.toUpperCase()] });
  assert.ok(ok.ok);
  assert.deepEqual(ok.ok && ok.value.filters, { booking_channel: ['whatsapp'], staff_id: [S2] });
  assert.deepEqual(ok.ok && ok.value.idsToCheck.staff, [S2]);
  for (const bad of [{ contact_id: [S1] }, { staff_id: [] }, { staff_id: ['not-a-uuid'] }, { booking_channel: ['telegram'] }, { staff_id: 'x' }, [], 'x']) {
    assert.equal(parseFilters('appointment.created', bad).ok, false, JSON.stringify(bad));
  }
  assert.equal(parseFilters('payment.recorded', { staff_id: [S1] }).ok, false, 'payments take no filters');
  assert.equal(parseFilters('nope.event', {}).ok, false);
  assert.deepEqual([...BOOKING_CHANNELS].sort(), ['agenda', 'api', 'booking_page', 'walk_in', 'whatsapp']);
});

// ── registry ──────────────────────────────────────────────────────────────────

test('registry: the 8 types, unique keys, defaults ⊆ fields, no personal field by default', () => {
  assert.deepEqual(OUTBOUND_EVENTS.map((e) => e.type), [
    'appointment.created', 'appointment.cancelled', 'appointment.rescheduled', 'appointment.completed', 'appointment.no_show',
    'payment.recorded', 'payment.voided', 'conversation.escalated',
  ]);
  for (const e of OUTBOUND_EVENTS) {
    assert.match(e.type, /^[a-z]+\.[a-z_]+$/, 'dot name, past tense');
    const keys = e.fields.map((f) => f.key);
    assert.equal(new Set(keys).size, keys.length, `${e.type}: unique field keys`);
    for (const k of keys) assert.match(k, /^[a-z_]+\.[a-z_]+$/, `${k} is group.name`);
    for (const d of e.defaultFields) {
      const f = e.fields.find((x) => x.key === d);
      assert.ok(f, `${e.type}: default ${d} is offered`);
      assert.ok(!('personal' in f && f.personal), `${e.type}: default ${d} is not personal`);
    }
    assert.ok(e.label && e.description);
  }
  for (const k of ['contact.name', 'contact.phone', 'contact.first_name']) {
    assert.ok(OUTBOUND_EVENTS.every((e) => e.fields.some((f) => f.key === k && 'personal' in f && f.personal)), `${k} offered + personal`);
  }
});

test('registry: commissions are never offered — not as a field, label or description', () => {
  const all = JSON.stringify(OUTBOUND_EVENTS).toLowerCase();
  assert.ok(!all.includes('commission'));
  assert.ok(!all.includes('comisi'));
});

test('validateFields: unknown keys refused on save, duplicates collapsed, at least one', () => {
  assert.deepEqual(validateFields('appointment.created', ['appointment.id', 'appointment.id', 'contact.phone']), { ok: true, fields: ['appointment.id', 'contact.phone'] });
  assert.equal(validateFields('appointment.created', ['payment.amount']).ok, false, 'a payment field on an appointment event');
  assert.equal(validateFields('appointment.created', ['staff.commission_pct']).ok, false);
  assert.equal(validateFields('appointment.created', []).ok, false);
  assert.equal(validateFields('appointment.created', 'appointment.id').ok, false);
  assert.equal(validateFields('nope', ['appointment.id']).ok, false);
  assert.ok(fieldKeysOf('appointment.rescheduled').includes('appointment.previous_starts_at_local_text'));
  assert.ok(fieldKeysOf('appointment.cancelled').includes('appointment.cancelled_by'));
});

// ── payload ───────────────────────────────────────────────────────────────────

test('payload: only the selected fields, nested by entity; envelope shape + ids', () => {
  const snapshot = { 'appointment.id': 'a1', 'appointment.status': 'scheduled', 'contact.phone': '+573001234567', 'contact.name': 'María', 'service.name': 'Corte' };
  const data = selectData(snapshot, ['appointment.id', 'service.name', 'missing.key']);
  assert.deepEqual(data, { appointment: { id: 'a1' }, service: { name: 'Corte' } });
  assert.ok(!JSON.stringify(data).includes('+573001234567'), 'unselected personal data never leaves');
  const ev = '0f8fad5b-d9cb-469f-a165-70867728950e';
  const dl = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
  const env = buildEnvelope({ eventId: ev, deliveryId: dl, type: 'appointment.created', occurredAt: new Date(Date.UTC(2025, 10, 14, 20)), test: false, client: { id: 'c', name: 'Gallery' }, trigger: { id: 't', name: 'Recordatorio' }, data });
  assert.equal(env.id, 'evt_0f8fad5bd9cb469fa16570867728950e');
  assert.equal(env.delivery_id, 'dlv_7c9e6679742540de944be07fc1f90ae7');
  assert.equal(env.api_version, OUTBOUND_API_VERSION);
  assert.equal(env.occurred_at, '2025-11-14T20:00:00.000Z');
  // jsonb reorders keys; the serializer restores the documented order.
  const scrambled = { data: env.data, test: env.test, type: env.type, id: env.id, client: env.client, trigger: env.trigger, api_version: env.api_version, delivery_id: env.delivery_id, occurred_at: env.occurred_at };
  assert.deepEqual(Object.keys(JSON.parse(serializeEnvelope(scrambled))), ['id', 'delivery_id', 'type', 'api_version', 'occurred_at', 'test', 'client', 'trigger', 'data']);
  const resent = withDeliveryId(env as unknown as Record<string, unknown>, '9b2d0000-0000-4000-8000-000000000000');
  assert.equal(resent.delivery_id, 'dlv_9b2d0000000040008000000000000000');
  assert.equal(resent.id, env.id, 'same event id on a resend');
  assert.equal(parsePublicId('dlv', env.delivery_id), dl);
  assert.equal(parsePublicId('dlv', dl), dl);
  assert.equal(parsePublicId('dlv', 'dlv_xyz'), null);
  assert.equal(publicId('evt', ev), env.id);
});

// ── retry ─────────────────────────────────────────────────────────────────────

const resp = (status: number, body = '', retryAfter: string | null = null) => ({ kind: 'response' as const, status, body, retryAfter, latencyMs: 5 });

test('classification: 2xx success (+ string external_id), 408/429/5xx/timeout/connection retry, 3xx + other 4xx fail', () => {
  const s = classifyAttempt(resp(200, '{"external_id":"wamid.1"}'));
  assert.equal(s.kind, 'success');
  assert.equal(s.kind === 'success' && s.externalId, 'wamid.1');
  assert.equal(classifyAttempt(resp(204)).kind, 'success');
  const nonString = classifyAttempt(resp(200, '{"external_id":123}'));
  assert.equal(nonString.kind === 'success' && nonString.externalId, null);
  assert.equal(classifyAttempt(resp(200, 'not json')).kind, 'success');
  for (const c of [408, 429, 500, 502, 503, 504]) assert.equal(classifyAttempt(resp(c)).kind, 'retry', String(c));
  assert.equal(classifyAttempt({ kind: 'error', error: 'timeout', latencyMs: 10000 }).kind, 'retry');
  assert.equal(classifyAttempt({ kind: 'error', error: 'connection', latencyMs: 1 }).kind, 'retry');
  for (const c of [301, 302, 307, 308]) {
    const r = classifyAttempt(resp(c));
    assert.equal(r.kind, 'fail');
    assert.equal(r.kind === 'fail' && r.error, 'La dirección redirige; usa la URL final.');
  }
  for (const c of [400, 401, 403, 404, 410, 422]) assert.equal(classifyAttempt(resp(c)).kind, 'fail', String(c));
  const long = classifyAttempt(resp(500, 'y'.repeat(5000)));
  assert.equal(long.excerpt?.length, 2048, 'stored excerpt capped at 2 KB');
});

test('Retry-After: seconds or HTTP date, capped at 1 h; invalid ignored', () => {
  const now = new Date(Date.UTC(2025, 0, 1));
  assert.equal(parseRetryAfter('120', now), 120_000);
  assert.equal(parseRetryAfter('99999', now), 3_600_000);
  assert.equal(parseRetryAfter(new Date(now.getTime() + 90_000).toUTCString(), now), 90_000);
  assert.equal(parseRetryAfter('garbage', now), null);
  assert.equal(parseRetryAfter(null, now), null);
  const r = classifyAttempt(resp(429, '', '45'), now);
  assert.equal(r.kind === 'retry' && r.retryAfterMs, 45_000);
});

test('backoff: 30s, 2m, 10m, 30m, 1h, 3h, 6h, then 6h; jitter within ±20%', () => {
  const mid = () => 0.5;
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 8, 12].map((n) => backoffMs(n, mid)), [30e3, 120e3, 600e3, 1800e3, 3600e3, 10800e3, 21600e3, 21600e3, 21600e3]);
  assert.equal(RETRY_SCHEDULE_MS.length, 7);
  assert.equal(backoffMs(1, () => 0), 24_000);
  assert.equal(backoffMs(1, () => 1), 36_000);
});

// ── local time (America/Bogota, server-side) ──────────────────────────────────

const TZ = 'America/Bogota';
const bog = (y: number, mo: number, d: number, h: number, mi = 0) => zonedPartsToUtc(y, mo, d, h, mi, TZ);

test('local time in America/Bogota: date, time, text, ISO with offset', () => {
  const t = bog(2025, 11, 14, 15); // a Friday, 3 p.m.
  assert.equal(localDate(t, TZ), 'viernes 14 de noviembre');
  assert.equal(localTime(t, TZ), '3:00 p. m.');
  assert.equal(localText(t, TZ), 'viernes 14 de noviembre a las 3:00 p. m.');
  assert.equal(isoWithOffset(t, TZ), '2025-11-14T15:00:00-05:00');
  assert.equal(t.toISOString(), '2025-11-14T20:00:00.000Z');
});

test('local time edge cases: noon is 12:00 p. m., midnight is 12:00 a. m. of the NEW day, one o\'clock is "a la"', () => {
  const noon = bog(2025, 11, 14, 12);
  assert.equal(localTime(noon, TZ), '12:00 p. m.');
  const midnight = bog(2025, 11, 15, 0);
  assert.equal(localTime(midnight, TZ), '12:00 a. m.');
  assert.equal(localDate(midnight, TZ), 'sábado 15 de noviembre', 'the local day, not the UTC one');
  assert.equal(isoWithOffset(midnight, TZ), '2025-11-15T00:00:00-05:00');
  const late = bog(2025, 11, 14, 23, 59);
  assert.equal(localText(late, TZ), 'viernes 14 de noviembre a las 11:59 p. m.');
  assert.equal(isoWithOffset(late, TZ), '2025-11-14T23:59:00-05:00', 'still Friday locally though Saturday in UTC');
  assert.equal(localText(bog(2025, 11, 14, 13, 5), TZ), 'viernes 14 de noviembre a la 1:05 p. m.');
  assert.equal(localText(bog(2025, 11, 14, 1), TZ), 'viernes 14 de noviembre a la 1:00 a. m.');
  assert.equal(localDate(bog(2025, 1, 1, 9), TZ), 'miércoles 1 de enero');
  // A DST zone keeps the right offset on each side of the change.
  assert.equal(isoWithOffset(new Date(Date.UTC(2025, 0, 15, 17)), 'America/New_York'), '2025-01-15T12:00:00-05:00');
  assert.equal(isoWithOffset(new Date(Date.UTC(2025, 6, 15, 16)), 'America/New_York'), '2025-07-15T12:00:00-04:00');
  assert.equal(isoWithOffset(new Date(Date.UTC(2025, 6, 15, 16)), 'Asia/Kolkata'), '2025-07-15T21:30:00+05:30');
});

// ── mappings ──────────────────────────────────────────────────────────────────

test('source / channel / cancelled_by mappings', () => {
  assert.equal(sourceForOrigin('n8n'), 'bot');
  assert.equal(sourceForOrigin('public'), 'booking_page');
  assert.equal(sourceForOrigin('internal'), 'agenda');
  assert.equal(sourceForOrigin('walk_in'), 'agenda');
  assert.equal(sourceForOrigin('import'), 'import');
  assert.equal(sourceForActor('n8n'), 'bot');
  assert.equal(sourceForActor('agent'), 'agenda');
  assert.equal(sourceForActor('public'), 'booking_page');
  assert.equal(sourceForActor('system'), 'system');
  assert.equal(cancelledByFor('public'), 'client');
  assert.equal(cancelledByFor('agent'), 'business');
  assert.equal(cancelledByFor('n8n'), 'bot');
  assert.equal(bookingChannelOf('n8n', true), 'whatsapp');
  assert.equal(bookingChannelOf('n8n', false), 'api');
  assert.equal(bookingChannelOf('public', false), 'booking_page');
  assert.equal(bookingChannelOf('internal', false), 'agenda');
  assert.equal(bookingChannelOf('walk_in', false), 'walk_in');
});
