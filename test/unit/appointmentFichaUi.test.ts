import { strict as assert } from 'node:assert';
import { test, after, afterEach } from 'node:test';
import { dom } from './support/dom.js';
import { buildAppointmentFicha } from '../../web/lib/ficha/build.js';
import { AGENCY_VIEWER, SETTER_NO_MONEY_VIEWER } from '../../web/lib/ficha/reviewVariants.js';
import { NOW, appointmentRaw, hoursFromNow } from './support/fichaFixtures.js';

/**
 * ux-4 B — the appointment ficha's new behaviours in happy-dom: the time-passed notice as ONE line
 * with Completada · Inasistencia inline, cancel with its optional reasons, the host's row controls
 * (the Agenda's own edit rules), the editor under its row, and «Guardando» while a change saves.
 */
const d = await dom();
const { AppointmentFicha } = await import('../../web/components/ficha/AppointmentFicha.js');
after(() => d.cleanup());
afterEach(() => d.cleanup());

test('the «Sin cerrar» notice (D3) is one line with Completar y cobrar · Inasistencia; Inasistencia asks first', async () => {
  const view = buildAppointmentFicha(appointmentRaw({ startAt: hoursFromNow(-3), endAt: hoursFromNow(-2) }), AGENCY_VIEWER, NOW);
  const got: unknown[] = [];
  await d.render(d.h(AppointmentFicha, { view, presentation: 'embedded', onIntent: (i: unknown) => got.push(i) }));
  const notice = document.querySelector('[data-ficha-notice]')!;
  assert.ok(d.textOf(notice).startsWith('Sin cerrar: ya terminó y nadie marcó qué pasó.'));
  assert.equal(d.textOf(document.querySelector('[data-ficha-chip="appt-status"]')!), 'Sin cerrar', 'the header chip says it');
  assert.deepEqual(d.all('button', notice).map((b) => d.textOf(b)), ['Completar y cobrar', 'Inasistencia']);
  await d.click(d.getButton('Completar y cobrar', notice));
  assert.deepEqual(got, [{ type: 'appointment', action: 'status', value: 'completed' }]);
  await d.click(d.getButton('Inasistencia', notice));
  const dialog = document.querySelector('[role="alertdialog"]')!;
  assert.match(d.textOf(dialog), /la venta se marca perdida con el motivo «No asistió»/);
  assert.equal(got.length, 1, 'nothing happens before confirming');
  await d.click(d.getButton('Marcar inasistencia', dialog));
  assert.deepEqual(got[1], { type: 'appointment', action: 'no_show' });
});

test('«Cancelar cita» says nobody is told and sends the reason picked', async () => {
  const view = buildAppointmentFicha(appointmentRaw(), AGENCY_VIEWER, NOW);
  const got: unknown[] = [];
  await d.render(d.h(AppointmentFicha, { view, presentation: 'embedded', onIntent: (i: unknown) => got.push(i) }));
  await d.click(d.getButton('Más acciones'));
  await d.click(d.getButton('Cancelar cita'));
  const dialog = document.querySelector('[role="alertdialog"]')!;
  assert.match(d.textOf(dialog), /No se le avisa a nadie, salvo que una automatización del negocio lo haga\./);
  assert.deepEqual(d.all('[role="radio"]', dialog).map((r) => d.textOf(r)), ['Cliente canceló', 'Reprogramará', 'Profesional no disponible', 'Otro']);
  await d.click(d.getButton('Reprogramará', dialog));
  await d.click(d.getButton('Cancelar cita', dialog));
  assert.deepEqual(got, [{ type: 'appointment', action: 'cancel', value: 'Reprogramará' }]);
});

test('the host decides each row\'s control and opens its editor under the row', async () => {
  const view = buildAppointmentFicha(appointmentRaw(), AGENCY_VIEWER, NOW);
  let opened = '';
  await d.render(
    d.h(AppointmentFicha, {
      view,
      presentation: 'embedded',
      rowEdit: { when: { label: 'Cambiar', onEdit: () => (opened = 'when') }, service: { label: 'Anular cobro y cambiar', onEdit: () => (opened = 'service') }, staff: null },
      editor: { row: 'service', node: d.h('div', { 'data-editor': 'service' }, 'Editor de servicio') },
    }),
  );
  assert.equal(d.findButton('Cambiar profesional'), null, 'a row the host closed has no control');
  await d.click(d.getButton('Anular cobro y cambiar servicio'));
  assert.equal(opened, 'service');
  const rows = d.all('[data-ficha-section="appointment"] dl > *');
  const serviceRow = rows.findIndex((r) => d.textOf(r).startsWith('Servicio'));
  assert.equal(rows[serviceRow + 1]?.getAttribute('data-editor'), 'service', 'the editor opens right under its row');
});

test('while a change saves the primary waits and the change is announced', async () => {
  const view = buildAppointmentFicha(appointmentRaw(), AGENCY_VIEWER, NOW);
  await d.render(d.h(AppointmentFicha, { view, presentation: 'embedded', pending: true }));
  const primary = d.getButton('Guardando…', document.querySelector('[data-ficha-footer]')!);
  assert.equal(primary.disabled, true);
  assert.ok(d.all('[role="status"]').some((s) => d.textOf(s) === 'Guardando…'));
  assert.ok(d.all('[data-state-control] [role="radio"]').filter((r) => r.getAttribute('aria-checked') === 'false').every((r) => (r as HTMLButtonElement).disabled));
});

test('a future appointment says in words why «Completada» waits; no Cobro without payments.view', async () => {
  const view = buildAppointmentFicha(appointmentRaw(), SETTER_NO_MONEY_VIEWER, NOW);
  await d.render(d.h(AppointmentFicha, { view, presentation: 'embedded' }));
  assert.ok(d.textOf(document.body).includes('Completada se habilita cuando empiece la cita.'));
  assert.equal(document.querySelector('[data-ficha-section="payment"]'), null);
  assert.equal(/tel:|Llamar/.test(document.body.innerHTML), false, 'MAI does not call');
});
