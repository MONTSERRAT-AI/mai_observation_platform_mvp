import { strict as assert } from 'node:assert';
import { test, after, afterEach } from 'node:test';
import { dom } from './support/dom.js';
import { buildAppointmentFicha } from '../../web/lib/ficha/build.js';
import { AGENCY_VIEWER } from '../../web/lib/ficha/reviewVariants.js';
import { NOW, appointmentRaw } from './support/fichaFixtures.js';

/**
 * fase-2 A in happy-dom: the status tag says each state in words with its semantic tone, the
 * static mascot carries «Agendada por MAI», the colour picker offers exactly the palette as radios,
 * and the appointment ficha shows the service colour dot.
 */
const d = await dom();
const { StateTag, AutomationMark } = await import('../../web/components/scheduling/agenda/StateTag.js');
const { ServiceColorPicker } = await import('../../web/components/scheduling/services/ServiceColorPicker.js');
const { AppointmentFicha } = await import('../../web/components/ficha/AppointmentFicha.js');
const { SERVICE_COLORS } = await import('../../src/scheduling/serviceColors.js');
after(() => d.cleanup());
afterEach(() => d.cleanup());

test('the status tag: one word per state, in its tone', async () => {
  const want: Array<[string, string, string]> = [
    ['scheduled', 'Sin confirmar', 'neutral'],
    ['confirmed', 'Confirmada', 'neutral'],
    ['completed', 'Completada', 'ok'],
    ['cancelled', 'Cancelada', 'danger'],
    ['no_show', 'No asistió', 'danger'],
    ['unclosed', 'Sin cerrar', 'warn'],
  ];
  for (const [state, label, tone] of want) {
    const host = await d.render(d.h(StateTag, { state }));
    const tag = host.querySelector(`[data-state-tag="${state}"]`)!;
    assert.ok(tag, state);
    assert.equal(d.textOf(tag), label);
    assert.equal(tag.getAttribute('data-tone'), tone, `${state} is ${tone}`);
    assert.equal(tag.getAttribute('title'), label, 'the word is the tooltip too (a narrow block keeps only a dot)');
    assert.equal(tag.getAttribute('aria-hidden'), 'true', 'the block\'s accessible name says it once');
  }
});

test('the automation mark: the static mascot with «Agendada por MAI»', async () => {
  const host = await d.render(d.h(AutomationMark, {}));
  const mark = host.querySelector('[data-automation-mark]')!;
  assert.equal(mark.getAttribute('title'), 'Agendada por MAI');
  const mascot = mark.querySelector('[data-mai-mascot]')!;
  assert.ok(mascot, 'the Inbox bot indicator\'s artwork');
  assert.equal(mascot.hasAttribute('data-animated'), false, 'no animation');
});

test('the colour picker: the 12 palette colours as named radios; picking one reports it', async () => {
  const got: string[] = [];
  const host = await d.render(d.h(ServiceColorPicker, { name: 'c', value: 'blue', onChange: (c: string) => got.push(c) }));
  const radios = [...host.querySelectorAll('input[type="radio"]')] as HTMLInputElement[];
  assert.deepEqual(radios.map((r) => r.value), [...SERVICE_COLORS]);
  assert.equal(radios.find((r) => r.checked)?.value, 'blue');
  assert.deepEqual(radios.slice(0, 3).map((r) => r.getAttribute('aria-label')), ['Azul', 'Naranja', 'Violeta']);
  assert.equal(host.querySelector('input[type="color"]'), null, 'no free colour picker');
  radios[2].click();
  assert.deepEqual(got, ['violet']);
});

test('the appointment ficha shows its service colour dot', async () => {
  const view = buildAppointmentFicha(appointmentRaw({ serviceColor: 'teal' }), AGENCY_VIEWER, NOW);
  assert.equal(view.serviceColor, 'teal');
  const host = await d.render(d.h(AppointmentFicha, { view, presentation: 'embedded', onIntent: () => {} }));
  const dot = host.querySelector('[data-service-dot]')!;
  assert.equal(dot.getAttribute('data-service-dot'), 'teal');
  assert.ok(dot.parentElement!.className.includes('u-svc-teal'), 'painted from the palette token');
  // Without a stored colour (a deleted service), the family its name suggests — as on the Agenda.
  assert.equal(buildAppointmentFicha(appointmentRaw({ serviceName: 'Barba', serviceColor: null }), AGENCY_VIEWER, NOW).serviceColor, 'orange');
});
