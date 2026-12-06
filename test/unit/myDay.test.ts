import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { apptFichaHref, completeLabel, myDayStateOf, nextActions, nextAppointment, planMyDay } from '../../web/lib/myDay.js';
import { memberLandingPath } from '../../web/lib/landing.js';
import { myDayPeriod } from '../../src/metrics/period.js';

/**
 * fase-4b — «Mi día» (docs/ux/my-day.md): the next appointment, «Sin cerrar» first, the completion
 * action's name, the day and its reference, the landing, and the loader's own-only contract.
 * The real-data checks are in test/integration/myDay.test.ts.
 */

const at = (hhmm: string) => `2024-11-22T${hhmm}:00.000Z`;
const ms = (hhmm: string) => Date.parse(at(hhmm));
const A = (id: string, status: string, start: string, end: string) => ({ id, status, start_at: at(start), service_end_at: at(end) });

test('the next appointment: live, not ended, earliest start — one in progress counts', () => {
  const day = [
    A('done', 'completed', '09:00', '09:30'),
    A('late', 'scheduled', '10:00', '10:30'), // ended, unclosed: not next
    A('later', 'confirmed', '16:00', '16:30'),
    A('now', 'confirmed', '14:50', '15:20'), // in progress at 15:00
    A('gone', 'cancelled', '15:10', '15:40'),
    A('miss', 'no_show', '15:30', '16:00'),
  ];
  assert.equal(nextAppointment(day, ms('15:00'))?.id, 'now');
  assert.equal(nextAppointment(day, ms('15:20'))?.id, 'later', 'its end is exclusive: at 15:20 it has ended');
  assert.equal(nextAppointment(day, ms('16:30')), null, 'none left today');
  assert.equal(nextAppointment([], ms('15:00')), null);
  // Ties at the same start: the id decides, so the card never flickers between refreshes.
  const tie = [A('b', 'scheduled', '16:00', '16:30'), A('a', 'confirmed', '16:00', '16:30')];
  assert.equal(nextAppointment(tie, ms('15:00'))?.id, 'a');
});

test('the list: «Sin cerrar» first in time order, then every other one in time order, the next excluded', () => {
  const day = [
    A('p17', 'confirmed', '17:00', '17:30'),
    A('u12', 'confirmed', '12:00', '12:30'),
    A('c09', 'completed', '09:00', '09:30'),
    A('u11', 'scheduled', '11:00', '11:30'),
    A('x14', 'cancelled', '14:00', '14:30'),
    A('n15', 'scheduled', '15:00', '15:45'),
  ];
  const plan = planMyDay(day, ms('15:10'));
  assert.equal(plan.next?.id, 'n15');
  assert.deepEqual(plan.unclosed.map((a) => a.id), ['u11', 'u12']);
  assert.deepEqual(plan.rest.map((a) => a.id), ['c09', 'x14', 'p17']);
  assert.equal(plan.unclosed.length + plan.rest.length + 1, day.length, 'every appointment appears exactly once');
  assert.deepEqual([myDayStateOf(day[3], ms('15:10')), myDayStateOf(day[0], ms('15:10')), myDayStateOf(day[2], ms('15:10'))], ['unclosed', 'confirmed', 'completed']);
});

test('«Completar…» only once it started, only for who may close it; its name follows payments.record', () => {
  const a = A('n', 'confirmed', '15:00', '15:30');
  assert.deepEqual(nextActions(a, ms('14:59'), { modify: true }), { complete: false }, 'before its time: only «Abrir cita»');
  assert.deepEqual(nextActions(a, ms('15:00'), { modify: true }), { complete: true });
  assert.deepEqual(nextActions(a, ms('15:10'), { modify: false }), { complete: false }, 'not in his reach: no write offered');
  assert.deepEqual(nextActions({ ...a, status: 'completed' }, ms('15:10'), { modify: true }), { complete: false });
  assert.equal(completeLabel(true), 'Completar y cobrar');
  assert.equal(completeLabel(false), 'Marcar completada', 'without payments.record the same button only completes (ficha-system.md)');
  assert.equal(apptFichaHref('c1', { id: 'a1' }, '2024-11-22'), '/clients/c1/scheduling/agenda?date=2024-11-22&appt=a1');
});

test('the day: today in the site’s timezone, compared with the same weekday last week (a reference)', () => {
  // 23 Nov 2024 02:00 UTC is still Friday 22 in Bogotá.
  const p = myDayPeriod(new Date('2024-11-23T02:00:00Z'), 'America/Bogota');
  assert.equal(p.window?.fromDay, '2024-11-22');
  assert.equal(p.window?.fromIso, '2024-11-22T05:00:00.000Z', 'local midnight');
  assert.equal(p.compare?.fromDay, '2024-11-15', 'the previous Friday, not yesterday');
  assert.equal(p.compare?.label, 'El viernes pasado');
  assert.equal(p.inProgress, true, 'today is in progress: a reference, never a %');
  assert.equal(p.kind, 'day');
  assert.equal(myDayPeriod(new Date('2024-11-25T15:00:00Z'), 'America/Bogota').compare?.label, 'El lunes pasado');
});

test('a professional lands on «Mi día»; without performance.own, on its agenda; the owner is unchanged', () => {
  assert.equal(memberLandingPath('c1', { staffBound: true, permissions: ['agenda.view', 'agenda.book', 'performance.own'] }), '/clients/c1/scheduling/mi-dia');
  assert.equal(memberLandingPath('c1', { staffBound: true, permissions: ['agenda.view', 'agenda.book'] }), '/clients/c1/scheduling/agenda');
  assert.equal(memberLandingPath('c1', { staffBound: false, permissions: ['analytics.view', 'agenda.view'] }), '/clients/c1/analytics');
});

test('the loader reads only his own staff id and is never a team screen (source contract)', () => {
  const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const src = strip(readFileSync(new URL('../../web/lib/myDayData.ts', import.meta.url), 'utf8'));
  assert.match(src, /import "server-only"/);
  assert.match(src, /canTeam: false/, '«Mi día» never opens the team mode');
  assert.match(src, /access\.mode !== "own"/, 'only a bound professional');
  assert.match(src, /myDayTotals\(\{[^}]*staffId[^}]*\}\)/, 'the tiles: his staff id in SQL');
  assert.match(src, /listAgendaRange\(tenantId, \{[^}]*staffId[^}]*\}\)/, 'the list: his column only');
  for (const field of ['primary_identity: null', 'guest_phone: null', 'guest_email: null', 'source_conversation_id: null'])
    assert.ok(src.includes(field), `a professional never receives ${field.split(':')[0]}`);
  assert.ok(!/commission/i.test(src), 'no commissions');
  const action = strip(readFileSync(new URL('../../web/lib/myDayActions.ts', import.meta.url), 'utf8'));
  assert.match(action, /return loadMyDayView\(clientId\)/, 'the refresh is the same gate and the same reads as the page');
});
