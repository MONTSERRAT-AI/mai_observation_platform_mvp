import { strict as assert } from 'node:assert';
import { test, after, afterEach } from 'node:test';
import { dom } from './support/dom.js';
import { buildAppointmentFicha, buildPersonFicha } from '../../web/lib/ficha/build.js';
import { AGENCY_VIEWER, SETTER_NO_MONEY_VIEWER, SETTER_VIEWER } from '../../web/lib/ficha/reviewVariants.js';
import { NOW, appointmentRaw, personRaw } from './support/fichaFixtures.js';

/**
 * ux-2 — the ficha components in happy-dom: the identity header, the quick actions, the staff
 * avatar, the shared chips, the sale progress, the footer's two-button rule + overflow, and the
 * in-ficha confirmation for «Cancelar cita».
 */
const d = await dom();
const { PersonFicha } = await import('../../web/components/ficha/PersonFicha.js');
const { AppointmentFicha } = await import('../../web/components/ficha/AppointmentFicha.js');
const { NewAppointmentDemo } = await import('../../web/components/ficha/review/NewAppointmentDemo.js');
const { StaffAvatar } = await import('../../web/components/ficha/Avatars.js');
const { FichaFooter } = await import('../../web/components/ficha/FichaShell.js');
after(() => d.cleanup());
afterEach(() => d.cleanup());

const q = (sel: string, root: ParentNode = document) => root.querySelector<HTMLElement>(sel);

test('person ficha without a conversation: «Conversación» first, disabled, with the reason as tooltip', async () => {
  const view = buildPersonFicha({ ...personRaw(), conversationId: null, messages: [] }, SETTER_VIEWER, 'contactos', NOW);
  await d.render(d.h(PersonFicha, { view, presentation: 'embedded' }));
  const tiles = d.all('[data-quick-action]');
  assert.deepEqual(tiles.map((a) => a.getAttribute('data-quick-action')), ['conversation', 'book', 'record']);
  const conv = tiles[0];
  assert.equal(conv.tagName, 'SPAN', 'not a link');
  assert.equal(conv.getAttribute('href'), null);
  assert.equal(conv.getAttribute('aria-disabled'), 'true');
  assert.equal(conv.getAttribute('role'), 'link');
  assert.equal(conv.getAttribute('tabindex'), '0', 'still reachable by keyboard, to learn why');
  assert.equal(conv.getAttribute('title'), 'Esta persona aún no ha escrito por WhatsApp');
  assert.equal(conv.getAttribute('aria-label'), 'Abrir conversación. Esta persona aún no ha escrito por WhatsApp');
  assert.match(d.textOf(conv), /^Conversación$/);
  assert.equal(tiles[1].tagName, 'A', 'the others stay links');
});

test('person ficha: identity header (name, ONE identity line, shared chips) and quick actions in order', async () => {
  const view = buildPersonFicha(personRaw(), SETTER_VIEWER, 'inbox', NOW);
  await d.render(d.h(PersonFicha, { view, presentation: 'embedded' }));
  assert.equal(d.textOf(q('[data-ficha-person] h2')), 'Laura Gómez');
  assert.equal(d.all('[data-ficha-identity-line]').length, 1);
  assert.equal(d.textOf(q('[data-ficha-identity-line]')), '+57 300 1234567');
  assert.equal(d.textOf(q('[data-ficha-chip="client-type"]')), 'Recurrente');
  const origin = q('[data-origin-chip]')!;
  assert.match(d.textOf(origin), /^Anuncio\s*· Promo corte$/);
  assert.equal(origin.getAttribute('title'), 'Origen: Anuncio de Meta · Promo corte · Noviembre', 'full text on hover');
  assert.deepEqual(d.all('[data-quick-action]').map((a) => a.getAttribute('data-quick-action')), ['conversation', 'book', 'record']);
  assert.equal(q('[data-quick-action="conversation"]')!.getAttribute('href'), '/clients/c1/inbox?c=conv1');
  assert.equal(document.querySelector('a[href^="tel:"]'), null, 'MAI does not call');
  assert.doesNotMatch(d.textOf(q('[data-ficha-person]')), /Llamar/);
  // Inbox order: Próxima cita, Venta, Notas, Etiquetas — nothing else.
  assert.deepEqual(d.all('[data-ficha-section]').map((s) => s.getAttribute('data-ficha-section')), ['next', 'sale', 'notes', 'tags']);
  assert.ok(!document.body.innerHTML.includes('CO.STGC'), 'no raw channel id anywhere in the markup');
});

test('sale progress: compact horizontal steps, the current one marked; money hidden without payments.view', async () => {
  await d.render(d.h(PersonFicha, { view: buildPersonFicha(personRaw(), SETTER_VIEWER, 'pipeline', NOW), presentation: 'embedded' }));
  const steps = d.all('[data-sale-progress] li');
  assert.equal(steps.length, 5);
  assert.deepEqual(steps.map((s) => s.getAttribute('data-step-state')), ['done', 'skipped', 'current', 'todo', 'todo']);
  assert.equal(q('[data-sale-progress] [aria-current="step"]')!.textContent?.startsWith('Reservó'), true);
  assert.match(d.textOf(q('[data-ficha-section="sale"]')), /\$45\.000/);
  assert.equal(d.all('[data-ficha-section]')[0].getAttribute('data-ficha-section'), 'sale', 'Pipeline: the sale first');
  await d.cleanup();
  await d.render(d.h(PersonFicha, { view: buildPersonFicha(personRaw(), SETTER_NO_MONEY_VIEWER, 'pipeline', NOW), presentation: 'embedded' }));
  assert.ok(!/\$45\.000/.test(d.textOf(q('[data-ficha-section="sale"]'))), 'no amount at all');
});

test('staff avatar: the photo when there is one, the initials otherwise, at the shared sizes', async () => {
  await d.render(d.h('div', null, d.h(StaffAvatar, { staff: { name: 'Juan Pérez', photoUrl: 'https://cdn.example.com/j.jpg', initials: 'JP' }, size: 'md' }), d.h(StaffAvatar, { staff: { name: 'Ana', photoUrl: null, initials: 'A' }, size: 'md' })));
  const img = q('[data-ficha-avatar="staff-photo"]') as HTMLImageElement;
  assert.equal(img.getAttribute('src'), 'https://cdn.example.com/j.jpg');
  assert.equal(img.getAttribute('width'), '32');
  assert.equal(d.textOf(q('[data-ficha-avatar="staff-initials"]')), 'A');
  assert.match(q('[data-ficha-avatar="staff-initials"]')!.className, /size-8/);
});

test('footer: at most two buttons (one primary) plus an overflow menu', async () => {
  let picked = '';
  await d.render(
    d.h(FichaFooter, {
      primary: { label: 'Calificar', onClick: () => (picked = 'q') },
      secondary: { label: 'Marcar perdida', onClick: () => (picked = 'l') },
      overflow: [{ key: 'r', label: 'Reabrir venta', onSelect: () => (picked = 'r') }],
    }),
  );
  assert.deepEqual(d.all('button').map((b) => d.textOf(b) || b.getAttribute('aria-label')), ['Más acciones', 'Marcar perdida', 'Calificar']);
  await d.click(d.getButton('Más acciones'));
  assert.equal(d.all('[role="menuitem"]').length, 1);
  await d.click(d.getButton('Reabrir venta'));
  assert.equal(picked, 'r');
  assert.equal(d.all('[role="menu"]').length, 0, 'the menu closes after a choice');
});

test('appointment ficha: state control first, «Cancelar cita» in the overflow, and it asks before acting', async () => {
  const intents: unknown[] = [];
  const view = buildAppointmentFicha(appointmentRaw(), AGENCY_VIEWER, NOW);
  await d.render(d.h(AppointmentFicha, { view, presentation: 'embedded', onIntent: (i: unknown) => intents.push(i) }));
  const body = q('[data-ficha-body]')!;
  assert.ok(body.firstElementChild!.firstElementChild!.querySelector('[data-state-control]'), 'the state control is the first thing in the body');
  assert.deepEqual(d.all('[data-state-control] [role="radio"]').map((r) => [d.textOf(r), r.getAttribute('aria-checked')]), [['Sin confirmar', 'true'], ['Confirmada', 'false'], ['Completada', 'false']]);
  assert.equal(d.findButton('Cancelar cita'), null, 'not a loose link in the body');
  await d.click(d.getButton('Más acciones'));
  await d.click(d.getButton('Cancelar cita'));
  const dialog = q('[role="alertdialog"]')!;
  assert.equal(d.textOf(dialog.querySelector('h2')), '¿Cancelar esta cita?');
  assert.equal(document.activeElement?.textContent, 'Volver', '«Volver» is focused first');
  assert.equal(intents.length, 0, 'nothing happens before confirming');
  await d.click(d.getButton('Volver'));
  assert.equal(q('[role="alertdialog"]'), null);
  await d.click(d.getButton('Más acciones'));
  await d.click(d.getButton('Cancelar cita'));
  await d.click(d.getButton('Cancelar cita', q('[role="alertdialog"]')!));
  assert.deepEqual(intents, [{ type: 'appointment', action: 'cancel' }]);
  // The person comes after the appointment, with the conversation one click away.
  assert.equal(q('[data-ficha-section="person"] [data-quick-action="conversation"]')!.getAttribute('href'), '/clients/c1/inbox?c=conv1');
});

test('nueva cita: compact searchable services; «Continuar» waits for a client and a service', async () => {
  const view = {
    clientId: 'c1',
    siteName: 'Sede Centro',
    dayLabel: 'Lun 10 mar',
    services: [
      { id: 's1', name: 'Corte clásico', durationLabel: '45 min', price: '$45.000' },
      { id: 's2', name: 'Barba', durationLabel: '30 min', price: null },
    ],
    recentClients: [{ id: 'p1', name: 'Laura Gómez', identityLine: '+57 300 1234567', initials: 'LG', avatarSeed: 'p1', hint: null }],
    staff: [{ id: 'st1', staff: { name: 'Juan Pérez', photoUrl: null, initials: 'JP' } }],
    slots: ['09:00', '09:45'],
    timezoneLabel: 'Hora de Bogotá (GMT-5)',
  };
  // ux-4 C: the ficha is controlled; the review page's demo drives it with this view.
  await d.render(d.h(NewAppointmentDemo, { view }));
  const cont = d.getButton('Continuar');
  assert.equal(cont.disabled, true);
  const services = d.all('[aria-label="Servicio"] [role="radio"]');
  assert.deepEqual(services.map((s) => d.textOf(s)), ['Corte clásico45 min$45.000', 'Barba30 minA consultar'], 'name, duration and price on one line');
  await d.type(d.getField('Buscar servicio'), 'barb');
  assert.equal(d.all('[aria-label="Servicio"] [role="radio"]').length, 1);
  await d.click(d.all('[aria-label="Cliente"] [role="radio"]')[0]);
  await d.click(d.all('[aria-label="Servicio"] [role="radio"]')[0]);
  assert.equal(d.getButton('Continuar').disabled, false);
  await d.click(d.getButton('Continuar'));
  assert.match(d.textOf(document.body), /Paso 2 de 3/);
});

test('both themes render the SAME markup (colour lives in the tokens)', async () => {
  const view = buildPersonFicha(personRaw(), SETTER_VIEWER, 'contactos', NOW);
  await d.render(d.h(PersonFicha, { view, presentation: 'embedded' }));
  const light = document.body.innerHTML;
  await d.cleanup();
  document.documentElement.classList.add('dark');
  await d.render(d.h(PersonFicha, { view, presentation: 'embedded' }));
  assert.equal(document.body.innerHTML.replace(/id="[^"]*"|aria-labelledby="[^"]*"|htmlFor="[^"]*"/g, ''), light.replace(/id="[^"]*"|aria-labelledby="[^"]*"|htmlFor="[^"]*"/g, ''));
  document.documentElement.classList.remove('dark');
});
