import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import {
  canAdvance,
  filterOptions,
  firstBlockingStep,
  initialState,
  stepForServerError,
  stepperReducer,
  testKey,
  testPassed,
  testStale,
  toCreateInput,
  toUpdateInput,
  visibleFilterKeys,
  REASON,
  type StepperAction,
  type StepperState,
} from '../../web/lib/outbound/stepper.js';
import type { DeliveryView, OutboundCatalog, RegistryEvent, TriggerView } from '../../web/lib/outbound/types.js';

/** hooks-2 — the stepper's pure state: reachability, validation reasons, test staleness, and the
 *  exact create / update bodies. */

const CREATED: Pick<RegistryEvent, 'type' | 'default_fields' | 'filter_keys'> = {
  type: 'appointment.created',
  default_fields: ['appointment.id', 'appointment.starts_at'],
  filter_keys: ['booking_channel', 'service_id', 'staff_id', 'site_id'],
};
const ESCALATED: Pick<RegistryEvent, 'type' | 'default_fields' | 'filter_keys'> = {
  type: 'conversation.escalated',
  default_fields: ['conversation.id'],
  filter_keys: [],
};
const catalog: OutboundCatalog = {
  services: [
    { id: 's2', name: 'Barba', active: false },
    { id: 's1', name: 'Corte', active: true },
  ],
  staff: [],
  sites: [{ id: 'x1', name: 'Centro', active: true }],
};
const run = (s: StepperState, ...actions: StepperAction[]) => actions.reduce(stepperReducer, s);
const delivery = (status: 'succeeded' | 'failed') => ({ id: 'dlv_1', status, last_status_code: status === 'succeeded' ? 200 : 500 }) as DeliveryView;

test('initial create state: step 1, nothing reachable beyond, blocked with a reason', () => {
  const s = initialState();
  assert.equal(s.step, 1);
  assert.equal(s.reach, 1);
  assert.deepEqual(canAdvance(1, s), { ok: false, reason: REASON.event });
  assert.equal(run(s, { type: 'next' }).step, 1, 'next is refused');
  assert.equal(run(s, { type: 'goTo', step: 3 }).step, 1, 'unreached step refused');
});

test('selecting an event sets default fields and the default name; walking advances reach', () => {
  let s = run(initialState(), { type: 'selectEvent', event: CREATED });
  assert.deepEqual(s.fields, CREATED.default_fields);
  assert.equal(s.name, 'Cita creada');
  s = run(s, { type: 'next' }, { type: 'next' });
  assert.equal(s.step, 3);
  assert.equal(s.reach, 3);
  assert.deepEqual(canAdvance(3, s), { ok: false, reason: REASON.destination });
  s = run(s, { type: 'selectDestination', id: 'd1', name: 'n8n' });
  assert.equal(s.name, 'Cita creada → n8n');
  s = run(s, { type: 'next' }, { type: 'back' }, { type: 'back' });
  assert.equal(s.step, 2);
  assert.equal(s.reach, 4);
  assert.equal(run(s, { type: 'goTo', step: 4 }).step, 4);
  assert.equal(run(s, { type: 'clearDestination' }).destinationId, null);
});

test('changing the event drops filters it does not offer, resets fields and reach', () => {
  let s = run(initialState(), { type: 'selectEvent', event: CREATED }, { type: 'toggleFilter', key: 'booking_channel', value: 'whatsapp' }, { type: 'next' }, { type: 'next' }, { type: 'back' }, { type: 'back' });
  assert.equal(s.reach, 3);
  s = run(s, { type: 'selectEvent', event: ESCALATED });
  assert.deepEqual(s.filters, {});
  assert.deepEqual(s.fields, ['conversation.id']);
  assert.equal(s.reach, 1);
});

test('filters toggle on/off; empty key is removed (= any)', () => {
  let s = run(initialState(), { type: 'selectEvent', event: CREATED });
  s = run(s, { type: 'toggleFilter', key: 'booking_channel', value: 'whatsapp' }, { type: 'toggleFilter', key: 'service_id', value: 's1' });
  assert.deepEqual(s.filters, { booking_channel: ['whatsapp'], service_id: ['s1'] });
  s = run(s, { type: 'toggleFilter', key: 'booking_channel', value: 'whatsapp' }, { type: 'clearFilter', key: 'service_id' });
  assert.deepEqual(s.filters, {});
});

test('fields: at least one required; name 1–120', () => {
  let s = run(initialState(), { type: 'selectEvent', event: CREATED }, { type: 'setFields', fields: [] });
  assert.deepEqual(canAdvance(4, s), { ok: false, reason: REASON.fields });
  s = run(s, { type: 'toggleField', key: 'appointment.id' });
  assert.deepEqual(canAdvance(4, s), { ok: true });
  assert.deepEqual(canAdvance(5, run(s, { type: 'setName', name: '   ' })), { ok: false, reason: REASON.name });
  assert.deepEqual(canAdvance(5, run(s, { type: 'setName', name: 'x'.repeat(121) })), { ok: false, reason: REASON.name });
  assert.deepEqual(firstBlockingStep(s), { step: 3, reason: REASON.destination });
});

test('a typed name is never overwritten by the default', () => {
  const s = run(initialState(), { type: 'selectEvent', event: CREATED }, { type: 'setName', name: 'Mi flujo' }, { type: 'selectDestination', id: 'd1', name: 'Make' });
  assert.equal(s.name, 'Mi flujo');
});

test('a successful test counts only while destination/event/fields are unchanged', () => {
  let s = run(initialState(), { type: 'selectEvent', event: CREATED }, { type: 'selectDestination', id: 'd1', name: 'n8n' });
  assert.equal(testPassed(s), false);
  s = run(s, { type: 'testDone', delivery: delivery('failed'), key: testKey(s) });
  assert.equal(testPassed(s), false);
  s = run(s, { type: 'testDone', delivery: delivery('succeeded'), key: testKey(s) });
  assert.equal(testPassed(s), true);
  assert.equal(testPassed(run(s, { type: 'setName', name: 'otro' })), true, 'name does not matter');
  const changed = run(s, { type: 'toggleField', key: 'contact.name' });
  assert.equal(testPassed(changed), false);
  assert.equal(testStale(changed), true);
  assert.equal(testPassed(run(s, { type: 'selectDestination', id: 'd2', name: 'Make' })), false);
});

test('a test result is keyed to what was SENT, not to the state when the reply lands', () => {
  const sent = run(initialState(), { type: 'selectEvent', event: CREATED }, { type: 'selectDestination', id: 'd1', name: 'n8n' });
  const key = testKey(sent);
  // The owner switches destination while the test of d1 is in flight; the success arrives after.
  const moved = run(sent, { type: 'selectDestination', id: 'd2', name: 'Make' });
  const s = run(moved, { type: 'testDone', delivery: delivery('succeeded'), key });
  assert.equal(s.lastTest?.key, key);
  assert.equal(testPassed(s), false, 'd2 was never tested');
  assert.equal(testStale(s), true);
  // Going back to d1 makes the result count again.
  assert.equal(testPassed(run(s, { type: 'selectDestination', id: 'd1', name: 'n8n' })), true);
});

test('create body: trimmed name, clean filters, enabled true', () => {
  const s = run(
    initialState(),
    { type: 'selectEvent', event: CREATED },
    { type: 'toggleFilter', key: 'booking_channel', value: 'whatsapp' },
    { type: 'selectDestination', id: 'd1', name: 'n8n' },
    { type: 'setName', name: '  Mi flujo  ' },
  );
  assert.deepEqual(toCreateInput(s), {
    name: 'Mi flujo',
    event_type: 'appointment.created',
    destination_id: 'd1',
    fields: ['appointment.id', 'appointment.starts_at'],
    filters: { booking_channel: ['whatsapp'] },
    enabled: true,
  });
});

const TRIGGER: TriggerView = {
  id: 't1',
  name: 'Cita creada → n8n',
  enabled: true,
  kind: 'event',
  event_type: 'appointment.created',
  filters: { booking_channel: ['whatsapp'], junk: 3 },
  fields: ['appointment.id'],
  destination_id: 'd1',
  template_key: null,
  created_at: '2026-11-01T00:00:00Z',
  updated_at: '2026-11-01T00:00:00Z',
} as TriggerView;

test('edit: loads the trigger, all steps reachable, event fixed, PATCH has no event_type/enabled', () => {
  let s = initialState('edit', TRIGGER, 'n8n');
  assert.equal(s.mode, 'edit');
  assert.equal(s.reach, 5);
  assert.deepEqual(s.filters, { booking_channel: ['whatsapp'] });
  assert.equal(s.name, TRIGGER.name);
  assert.equal(run(s, { type: 'selectEvent', event: ESCALATED }).eventType, 'appointment.created');
  assert.equal(run(s, { type: 'goTo', step: 5 }).step, 5);
  s = run(s, { type: 'toggleFilter', key: 'booking_channel', value: 'whatsapp' });
  const body = toUpdateInput(s);
  assert.deepEqual(body, { name: TRIGGER.name, destination_id: 'd1', fields: ['appointment.id'], filters: {}, whatsapp_template: null });
  assert.ok(!('event_type' in body) && !('enabled' in body));
});

test('server errors point back at their step', () => {
  assert.equal(stepForServerError('Hay un servicio en los filtros que no es de este negocio.'), 2);
  assert.equal(stepForServerError('Dato desconocido para este evento: x'), 4);
  assert.equal(stepForServerError('Ese destino no existe en este negocio.'), 3);
  assert.equal(stepForServerError('Escribe un nombre (hasta 120 caracteres).'), 5);
  assert.equal(stepForServerError('Elige un evento de la lista.'), 1);
  assert.equal(stepForServerError('Puedes tener hasta 50 disparadores.'), null);
});

test('filter options: active first, inactive marked and last, unknown saved values kept', () => {
  const opts = filterOptions('service_id', null, catalog, ['gone']);
  assert.deepEqual(
    opts.map((o) => o.label),
    ['Corte', 'Barba (inactivo)', 'Uno que ya no existe'],
  );
  const ch = filterOptions('booking_channel', { booking_channels: ['whatsapp', 'agenda'] }, catalog);
  assert.deepEqual(ch.map((o) => o.label), ['WhatsApp', 'Agenda']);
});

test('«Sede» hides with ≤1 site unless one is selected', () => {
  assert.deepEqual(visibleFilterKeys(CREATED, catalog, {}), ['booking_channel', 'service_id', 'staff_id']);
  assert.deepEqual(visibleFilterKeys(CREATED, catalog, { site_id: ['x1'] }), CREATED.filter_keys);
  assert.deepEqual(visibleFilterKeys(ESCALATED, catalog, {}), []);
});
