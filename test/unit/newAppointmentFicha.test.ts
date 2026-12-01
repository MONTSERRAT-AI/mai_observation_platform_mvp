import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { test, after, afterEach } from 'node:test';
import { dom } from './support/dom.js';
import { newAppointmentEmptyReason } from '../../web/lib/rescheduleFlow.js';

/**
 * ux-4 C — «Nueva cita»: the controlled shared ficha (compact client rows with the identity line,
 * one-line services, professionals with photo, only the engine's times, why a day is empty, the
 * summary rows and «Agendar»), the empty-day wording, and that the Agenda hosts it in the dock.
 */
const d = await dom();
const { NewAppointmentFicha } = await import('../../web/components/ficha/NewAppointmentFicha.js');
after(() => d.cleanup());
afterEach(() => d.cleanup());

const noop = () => {};
function props(over: Record<string, unknown> = {}) {
  return {
    presentation: 'embedded' as const,
    title: 'Nueva cita',
    subtitle: 'Sede Centro · mar 1 dic',
    step: 1 as 1 | 2 | 3,
    client: {
      selected: null,
      query: '',
      onQuery: noop,
      listLabel: 'Recientes',
      list: [
        { id: 'c1', name: 'Laura Gómez', identityLine: '+57 300 1234567', initials: 'LG', avatarSeed: 'c1', hint: null },
        { id: 'c2', name: '@solo.usuario', identityLine: null, initials: 'S', avatarSeed: 'c2', hint: null },
      ],
      loading: false,
      empty: null,
      onPick: noop,
      links: [{ label: 'Nuevo cliente', onClick: noop }, { label: '¿Llegó sin cita? Registrar ahora', onClick: noop }],
    },
    services: { query: '', onQuery: noop, selectedId: null, onPick: noop, list: [{ id: 's1', name: 'Corte', durationLabel: '45 min', price: '$45.000' }, { id: 's2', name: 'Barba', durationLabel: '30 min', price: null }] },
    staff: { options: [{ id: '', label: 'Cualquiera', staff: null }, { id: 'st1', label: 'Ana', staff: { id: 'st1', name: 'Ana Ruiz', photoUrl: 'https://cdn.example.com/ana.jpg', initials: 'AR' } }], selectedId: '', onPick: noop },
    days: { label: 'Diciembre 2026', list: [], selected: '', onPick: noop, onPrev: noop, onNext: noop },
    times: { heading: 'Hora libre · 45 min', loading: false, list: [], selected: null, onPick: noop, empty: { text: 'La sede está cerrada este día.' }, timezoneLabel: 'Hora de Bogotá (GMT-5)' },
    summary: [{ label: 'Cliente', value: 'Laura Gómez' }],
    summaryNotes: ['Nada se guarda hasta que confirmes. No se avisa al cliente automáticamente.'],
    footer: { secondary: { label: 'Cancelar', onClick: noop }, primary: { label: 'Continuar', onClick: noop, disabled: true } },
    ...over,
  };
}

test('step 1: compact client rows with the identity line, quiet links, one-line services («A consultar»)', async () => {
  await d.render(d.h(NewAppointmentFicha, props()));
  const rows = d.all('[aria-label="Cliente"] [role="radio"]');
  assert.deepEqual(rows.map((r) => d.textOf(r)), ['LGLaura Gómez+57 300 1234567', 'S@solo.usuario']);
  assert.ok(d.findButton('Nuevo cliente') && d.findButton('¿Llegó sin cita? Registrar ahora'));
  const services = d.all('[aria-label="Servicio"] [role="radio"]').map((r) => d.textOf(r));
  assert.deepEqual(services, ['Corte45 min$45.000', 'Barba30 minA consultar']);
  assert.ok(d.textOf(document.body).includes('Paso 1 de 3'));
  assert.equal(/tel:|Llamar/.test(document.body.innerHTML), false, 'MAI does not call');
});

test('step 2: professionals with photo; no times → the reason, never example times', async () => {
  await d.render(d.h(NewAppointmentFicha, props({ step: 2 })));
  assert.ok(document.querySelector('[aria-label="Profesional"] img[src="https://cdn.example.com/ana.jpg"]'), 'the professional\'s photo');
  assert.equal(d.all('[aria-label="Hora"] [role="radio"]').length, 0);
  assert.equal(d.textOf(document.querySelector('[data-new-appt-empty]')), 'La sede está cerrada este día.');
});

test('step 3: the summary in the row style, then «Agendar»', async () => {
  let booked = 0;
  await d.render(d.h(NewAppointmentFicha, props({ step: 3, footer: { secondary: { label: 'Volver', onClick: noop }, primary: { label: 'Agendar', onClick: () => booked++ } } })));
  assert.ok(document.querySelector('[data-ficha-section="new-confirm"] dl'), 'rows');
  await d.click(d.getButton('Agendar'));
  assert.equal(booked, 1);
});

test('why a day is empty: one shared reason, else nobody free; a chosen professional is named', () => {
  assert.equal(newAppointmentEmptyReason(['site_closed_day', 'site_closure'], null), 'La sede está cerrada este día.');
  assert.equal(newAppointmentEmptyReason(['min_notice', 'min_notice'], null), 'Ya no se puede reservar este día: falta la anticipación mínima de la sede.');
  assert.equal(newAppointmentEmptyReason(['beyond_booking_horizon'], null), 'Esa fecha está fuera del periodo en que se puede reservar.');
  assert.equal(newAppointmentEmptyReason(['booked', 'absence'], null), 'Ningún profesional tiene horas libres este día.');
  assert.equal(newAppointmentEmptyReason(['absence'], 'Ana'), 'Ana está ausente este día.');
  assert.equal(newAppointmentEmptyReason(['off_shift'], 'Ana'), 'Ana no trabaja este día.');
  assert.equal(newAppointmentEmptyReason(['booked'], 'Ana'), 'Ana no tiene horas libres este día.');
  assert.equal(newAppointmentEmptyReason([], 'Ana'), null);
});

test('the Agenda hosts it docked from md, books through the existing chokepoint, and keeps the phone flow', () => {
  const view = readFileSync(new URL('../../web/components/scheduling/AgendaView.tsx', import.meta.url), 'utf8');
  assert.ok(/modal\.mode === "new" && props\.canOperate && !isPhoneWidth \? \(\s*<FichaDock label="Nueva cita" inset="surface">/.test(view), 'docked beside the agenda (md+)');
  assert.ok(view.includes('modal && modal.mode === "new" && props.canOperate && isPhoneWidth ?'), 'the phone keeps its full-screen flow');
  assert.ok(view.includes('<NewAppointmentFicha') && view.includes('const r = await createManualAppointmentAction(props.clientId, {'), 'the shared ficha + the existing booking action');
  assert.ok(view.includes('`/api/scheduling/internal/availability?${params.toString()}`'), 'times from the real availability engine');
  assert.ok(view.includes('explain: "1"') && view.includes('newAppointmentEmptyReason('), 'an empty day asks the engine why');
  assert.ok(!view.includes('w-[532px]'), 'no floating-panel spacer: the dock makes room');
});
