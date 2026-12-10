import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { botKey } from '../../src/scheduling/botValues.ts';
import { bookingGridApplies } from '../../src/scheduling/booking.ts';
import { bookingActor } from '../../src/pipeline/engine.ts';
import { cancelledByFor, sourceForActor, sourceForOrigin } from '../../src/outbound/emit.ts';
import { bookingChannelOf } from '../../src/outbound/snapshot.ts';
import { isAutomationOrigin } from '../../src/metrics/state.ts';
import { channelOf, channelTotal, lensFromRows, type Lens } from '../../src/analytics/valueDashboardModel.ts';
import { buildAppointmentFicha } from '../../web/lib/ficha/build.js';
import { AGENCY_VIEWER } from '../../web/lib/ficha/reviewVariants.js';
import { NOW, appointmentRaw } from './support/fichaFixtures.js';

/**
 * saas-3.2 — the in-memory readers of the bot's origin/actor: 'n8n' (history) and 'bot' (the engine)
 * give the SAME answer everywhere, and nothing else is mistaken for the bot. The DB readers are
 * proved on real rows in test/integration/botValuesReaders.test.ts.
 */

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const read = (p: string) => readFileSync(`${ROOT}${p}`, 'utf8');
const BOT = ['n8n', 'bot'] as const;
const NOT_BOT = ['public', 'internal', 'walk_in', 'agent', 'system'] as const;

test('booking grid (bookingGridApplies): both bot values are bound by the grid, like the booking page', () => {
  for (const v of BOT) assert.equal(bookingGridApplies(v), true, v);
  assert.equal(bookingGridApplies('public'), true);
  for (const v of ['internal', 'walk_in', 'agent', 'system'] as const) assert.equal(bookingGridApplies(v), false, v);
});

test('pipeline (bookingActor): both bot values are the bot; a user id still wins', () => {
  for (const v of BOT) assert.deepEqual(bookingActor(v), { kind: 'bot' }, v);
  for (const v of BOT) assert.deepEqual(bookingActor(v, 'u1'), { kind: 'user', userId: 'u1' });
  for (const v of ['agent', 'public', 'system'] as const) assert.deepEqual(bookingActor(v), { kind: 'system' }, v);
});

test('outbound events (sourceForActor / sourceForOrigin / cancelledByFor): both bot values → «bot»', () => {
  for (const v of BOT) {
    assert.equal(sourceForActor(v), 'bot', v);
    assert.equal(sourceForOrigin(v), 'bot', v);
    assert.equal(cancelledByFor(v), 'bot', v);
  }
  assert.deepEqual(['agent', 'public', 'system'].map((v) => sourceForActor(v as never)), ['agenda', 'booking_page', 'system']);
  assert.deepEqual(['public', 'internal', 'walk_in', 'import'].map((v) => sourceForOrigin(v as never)), ['booking_page', 'agenda', 'agenda', 'import']);
  assert.deepEqual(['public', 'agent', 'system'].map((v) => cancelledByFor(v as never)), ['client', 'business', 'system']);
});

test('outbound booking_channel (bookingChannelOf, unchanged): both bot values → whatsapp / api the same way', () => {
  for (const v of BOT) {
    assert.equal(bookingChannelOf(v, true), 'whatsapp', v);
    assert.equal(bookingChannelOf(v, false), 'api', v);
  }
});

test('Agenda mascot (isAutomationOrigin): both bot values and the booking page; never the team', () => {
  for (const v of [...BOT, 'public']) assert.equal(isAutomationOrigin(v), true, v);
  for (const v of ['internal', 'walk_in', null, undefined, '']) assert.equal(isAutomationOrigin(v), false, String(v));
});

test('value dashboard (channelOf / lensFromRows): a mix of n8n and bot rows = the same rows as all n8n', () => {
  for (const v of BOT) assert.equal(channelOf(v), 'bot', v);
  assert.equal(channelOf('public'), 'public');
  for (const v of ['internal', 'walk_in']) assert.equal(channelOf(v), 'team', v);
  const rows = [
    { estado: 'attended', count: 3, withPrice: 2, value: 90000 },
    { estado: 'cancelled', count: 1, withPrice: 1, value: 40000 },
    { estado: 'upcoming', count: 2, withPrice: 2, value: 80000 },
    { estado: 'no_show', count: 1, withPrice: 1, value: 0 },
  ];
  const allN8n: Lens = lensFromRows(rows.map((r) => ({ ...r, canal: 'n8n' })));
  const mixed: Lens = lensFromRows(rows.flatMap((r, i) => (i % 2 === 0 ? [{ ...r, canal: 'n8n' }] : [{ ...r, canal: 'bot' }])));
  // The same total split across BOTH values on the same outcome still sums.
  const split: Lens = lensFromRows([
    { canal: 'n8n', estado: 'attended', count: 1, withPrice: 1, value: 30000 },
    { canal: 'bot', estado: 'attended', count: 2, withPrice: 1, value: 60000 },
    ...rows.slice(1).map((r) => ({ ...r, canal: 'bot' })),
  ]);
  assert.deepEqual(mixed, allN8n);
  assert.deepEqual(split, allN8n);
  assert.equal(channelTotal(allN8n.bot).count, 7);
});

test('appointment ficha «Reservada por» (BOOKED_VIA): both bot values read «Agente de reservas»', () => {
  const via = (origin: string) => buildAppointmentFicha(appointmentRaw({ origin }), AGENCY_VIEWER, NOW).rows.bookedVia;
  assert.equal(via('n8n'), 'Agente de reservas');
  assert.equal(via('bot'), via('n8n'));
  assert.equal(via('public'), 'Reserva en línea');
  assert.equal(via('internal'), 'Mostrador');
  assert.equal(via('walk_in'), 'Atención sin cita');
  for (const v of ['n8n', 'bot', 'public', 'internal', 'walk_in']) assert.doesNotMatch(via(v), /n8n/i, 'never says n8n');
});

test('botKey: the one normalisation behind the label maps (Agenda activity, ficha, Inbox strip)', () => {
  for (const v of BOT) assert.equal(botKey(v), 'bot');
  for (const v of NOT_BOT) assert.equal(botKey(v), v);
  assert.equal(botKey(null), null);
});

test('Agenda activity (ACTIVITY_ACTOR), Inbox strip (inboxData) and the transcript label go through botKey', () => {
  const actions = read('web/lib/schedulingActions.ts');
  assert.match(actions, /const ACTIVITY_ACTOR[^}]*\bbot: "agent"/s, 'the bot is "agent" in the activity list');
  assert.match(actions, /ACTIVITY_ACTOR\[botKey\(e\.actor_type\)\]/);
  const inbox = read('web/lib/inboxData.ts');
  assert.match(inbox, /actorType: botKey\(e\.actor_type\)/);
  // The transcript keeps today's wording for the bot (the verb alone), whichever value the row has.
  const transcript = read('web/components/MessageTranscript.tsx');
  assert.match(transcript, /const who = e\.actorType === "bot" \? null :/);
});
