import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { asksForMenu, offersServices, serviceChoice, serviceMenu, type ServiceRequest } from '../../src/engine/bookingService.js';
import { priceLabelCOP } from '../../src/tools/lib/money.js';

const catalog = [
  { name: 'Corte clásico', duration_min: 45, price_label: priceLabelCOP('35000') },
  { name: 'Arreglo de barba', duration_min: 30, price_label: priceLabelCOP('25000') },
  { name: 'Corte + barba', duration_min: 75, price_label: priceLabelCOP('55000') },
];
const names = catalog.map(s => s.name);
const user = (text: string) => ({ sender: 'user' as const, text });
const bot = (text: string) => ({ sender: 'bot' as const, text });
const choose = (current: string, history: ServiceRequest['history'] = [], list = names) =>
  serviceChoice({ history, current, reminderChange: false }, list);
const missing = { kind: 'missing' };
const chosen = (index: number) => ({ kind: 'chosen', name: names[index] });

test('WhatsApp: each option carries the site duration and complete COP price', () => {
  assert.equal(serviceMenu(catalog), [
    'Tenemos:',
    '* Corte clásico | 45 min | $35.000',
    '* Arreglo de barba | 30 min | $25.000',
    '* Corte + barba | 75 min | $55.000',
    '',
    '¿Qué servicio quieres reservar?',
  ].join('\n'));
});

test('preserve catalog order, offer up to three, list all on request, never invent a price', () => {
  const more = [...catalog, { name: 'Perfilado', duration_min: 20, price_label: null }];
  assert.equal(serviceMenu(more), serviceMenu(catalog));
  assert.match(serviceMenu(more, true), /\* Perfilado \| 20 min \| Precio por confirmar/);
  assert.doesNotMatch(serviceMenu([]), /Tenemos|\$/);
  assert.ok(asksForMenu('¿Qué servicios tienen?'));
  assert.ok(asksForMenu('Muéstrame el menú'));
  assert.ok(offersServices('Tenemos corte, barba y otros servicios.'));
  assert.ok(offersServices('¿Qué te quieres hacer?'));
  assert.ok(offersServices('¿Para qué servicio?'));
  assert.ok(offersServices('¿Qué te gustaría hacerte?'));
  assert.ok(offersServices('Tenemos corte, barba y más opciones.'));
  assert.ok(asksForMenu('Servicios'));
  assert.ok(offersServices('Ofrecemos Corte clásico y más.', catalog));
  assert.ok(!offersServices('¿Qué día te sirve para el corte?'));
});

test('short forms require a single standalone service, even with a combo on the menu', () => {
  assert.deepEqual(choose('Quiero un corte para hoy'), chosen(0));
  assert.deepEqual(choose('Solo barba'), chosen(1));
  assert.deepEqual(choose('corte', [], [...names, 'Corte infantil']), missing);
  assert.deepEqual(choose('barba', [], [names[2]]), missing);
  assert.deepEqual(choose('corte', [], ['Corte infantil']), missing);
  assert.deepEqual(choose('Corte', [], ['Corte', 'CORTE']), missing);
  assert.deepEqual(choose('¿Me pueden cortar hoy?'), missing);
});

test('keep the exact combination, including changes in the same burst', () => {
  assert.deepEqual(choose('Corte + barba'), chosen(2));
  assert.deepEqual(choose('Corte clásico\nMejor corte y barba'), chosen(2));
  assert.deepEqual(choose('Corte o barba'), missing);
  assert.deepEqual(choose('Corte y barba', [], names.slice(0, 2)), missing);
  assert.deepEqual(choose('CORTE CLASICO'), chosen(0));
});

test('the model cannot supply the service through suggestions or an unrelated old booking', () => {
  assert.deepEqual(choose('Sí', [bot('¿Corte clásico?')]), missing);
  assert.deepEqual(choose('Quiero una cita hoy', [user('Corte clásico'), bot('¡Quedó agendada!')]), missing);
  assert.deepEqual(choose('Lo de siempre', [user('Barba')]), missing);
  assert.deepEqual(choose('Quiero una cita para hoy', [user('Barba')]), missing);
  assert.deepEqual(choose('No', [user('Barba')]), missing);
  assert.deepEqual(choose('Quiero una cita para hoy', [user('Corte'), user('Hola')]), missing);
  assert.deepEqual(choose('Una nueva cita mañana', [user('Barba')]), missing);
  assert.deepEqual(choose('Sí', [user('Corte'), bot(serviceMenu(catalog))]), missing);
});

test('rejections and price questions are not selections', () => {
  for (const msg of ['No pedí corte', 'Corte no', 'No te pedí corte', 'Cancela mi corte', 'No quiero barba', '¿Cuánto cuesta el corte?', '¿Qué incluye corte + barba?']) {
    assert.deepEqual(choose(msg, [user('Corte')]), missing);
  }
});

test('a real choice survives follow-ups but can be changed', () => {
  const history = [user('Quiero corte'), bot('¿Qué día?'), user('El viernes'), bot('¿Te sirve a las 3?')];
  assert.deepEqual(choose('Sí', history), chosen(0));
  assert.deepEqual(choose('Mejor barba', history), chosen(1));
  assert.deepEqual(choose('Soy Lucas', [...history, user('Mejor barba'), bot('¿Tu nombre?')]), chosen(1));
});

test('a move is separate from a new appointment', () => {
  assert.deepEqual(choose('¿Puedo mover mi cita?'), { kind: 'move' });
  assert.deepEqual(serviceChoice({ current: 'Corte', history: [], reminderChange: true }, names), { kind: 'move' });
});
