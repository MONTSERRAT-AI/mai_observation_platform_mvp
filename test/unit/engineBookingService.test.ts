import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { asksForMenu, offersServices, requestedServicePage, serviceChoice, serviceMenu, type ServiceRequest } from '../../src/engine/bookingService.js';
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

test('preserve catalog order, include the fourth service without inventing its price', () => {
  const more = [...catalog, { name: 'Perfilado', duration_min: 20, price_label: null }];
  assert.match(serviceMenu(more), /\* Perfilado \| 20 min \| Precio por confirmar/);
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

test('all eleven bookable services appear once in order even if the model suggests three', () => {
  const list = Array.from({ length: 11 }, (_, n) => ({ ...catalog[0], name: 'Servicio ' + (n + 1) }));
  const menu = serviceMenu(list, 'Hola, ¿qué te gustaría hacerte? Tenemos tres opciones.');
  assert.deepEqual(menu.split('\n').filter(x => x.startsWith('* ')),
    list.map(s => '* ' + s.name + ' | 45 min | $35.000'));
  assert.doesNotMatch(menu, /tres opciones|página/);
  assert.ok(offersServices('Hola\n* Uno | 45 min | $35.000\n* Dos | 20 min | $20.000'));
  assert.ok(!offersServices('Tu cita\n* Uno | 45 min | $35.000'));
});

test('oversize catalogs page by whole rows without omissions or repeated services', () => {
  const list = Array.from({ length: 280 }, (_, n) => ({ ...catalog[0], name: 'Servicio de prueba ' + n }));
  const rows: string[] = [];
  let page = 1;
  for (;;) {
    const text = serviceMenu(list, '', page);
    assert.ok(text.length <= 4096);
    rows.push(...text.split('\n').filter(x => x.startsWith('* ')));
    const more = /«([^»]+)»/.exec(text);
    if (!more) break;
    assert.ok(asksForMenu(more[1]));
    assert.equal(requestedServicePage(more[1]), ++page);
    assert.ok(page < 10);
  }
  assert.ok(page > 2);
  assert.deepEqual(rows, list.map(s => '* ' + s.name + ' | 45 min | $35.000'));
  assert.equal(requestedServicePage('Reservar servicio 2'), undefined);
  assert.equal(requestedServicePage('Servicios pagina 2'), 2);
  assert.equal(serviceMenu(list, '', 999), serviceMenu(list));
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

const proposal = 'Tenemos Corte clásico por $35.000. Dura 45 minutos. ¿Te reviso horarios para el Corte clásico mañana?';
const invitation = 'Listo, cancelé tu cita del lunes a las 10 con Alex. ¿Te gustaría reagendar tu Corte clásico para otro momento?';
const offered = (current: string, history: ServiceRequest['history'] = [bot(proposal)], list = catalog) =>
  serviceChoice({ history, current, reminderChange: false }, list.map(s => s.name), list);

test('a short yes selects one verified offer, including the day or time in the reply', () => {
  assert.ok(!offersServices(proposal, catalog));
  for (const yes of ['Sí, dale', 'Sí porfa', 'Siii', 'Sí, para el sábado', 'De una', '👍', 'Sí\nmañana a las 3 p. m.']) {
    assert.deepEqual(offered(yes), { ...chosen(0), offer: 'availability', justAccepted: true }, yes);
  }
  assert.deepEqual(offered('Sí', [bot(proposal.replaceAll('Corte clásico', 'Corte'))],
    [{ ...catalog[0], name: 'Corte' }, catalog[2]]), { kind: 'chosen', name: 'Corte', offer: 'availability', justAccepted: true });
});

test('no implicit choice from a menu, other question, different site, stale price or duration', () => {
  for (const text of [serviceMenu(catalog), '¿Corte clásico?', proposal.replace('45', '60'),
    proposal.replace('35.000', '36.000'), proposal.replace('Corte clásico por', 'Corte clásico o Arreglo de barba por'),
    proposal.replace('Corte clásico por', 'Corte clásico o barba por'), proposal.replace('reviso horarios', 'cuento más'),
    proposal + ' ¿Tienes otra cita?', proposal.replace('por $35.000', ''), proposal.replace('45 minutos', 'poco')]) {
    assert.deepEqual(offered('Sí', [bot(text)]), missing, text);
  }
  assert.deepEqual(offered('Sí', [bot(proposal)], catalog.slice(1)), missing);
  assert.deepEqual(offered('Sí', [bot(invitation)], catalog.slice(1)), missing);
  assert.deepEqual(offered('Sí', [bot(proposal)], [...catalog, catalog[0]]), missing);
});

test('only the immediate response accepts an offer and the customer may change their mind', () => {
  for (const message of ['No, gracias', 'Sí pero no', '¿Sí?', 'Sí, cancela', 'Sí\nNo', 'Gracias', 'Sí, ¿cuánto cuesta?']) {
    assert.deepEqual(offered(message), missing, message);
  }
  assert.deepEqual(offered('Mejor barba'), chosen(1));
  assert.deepEqual(offered('Sí', [bot(proposal), bot('¿Eres cliente?')]), missing);
  assert.deepEqual(offered('Sí', [bot(proposal), user('No')]), missing);
  const history = [bot(proposal), user('Dale'), bot('¿Qué día?')];
  assert.deepEqual(offered('Mañana', history), { ...chosen(0), offer: 'availability', justAccepted: false });
  assert.deepEqual(offered('Arreglo de barba', history), chosen(1));
  assert.deepEqual(offered('Otra cita', history), missing);
  assert.deepEqual(offered('Sí', [...history, bot('Tu cita quedó agendada')]), missing);
  assert.deepEqual(offered('Sí', [...history, { sender: 'human_agent', text: '¿Sigo?' }]), missing);
});

test('the invitation starts a new booking only after acceptance, without reviving earlier choices', () => {
  const history = [user('Arreglo de barba'), bot(invitation)];
  assert.deepEqual(offered('No gracias', history), missing);
  for (const yes of ['Sí', 'Sí, quiero reagendar', 'Reagendemos', 'Sí, para el lunes']) {
    assert.deepEqual(offered(yes, history), { ...chosen(0), offer: 'rebook', justAccepted: true });
  }
  assert.deepEqual(offered('El viernes', [...history, user('Sí'), bot('¿Para qué día quieres reservar Corte clásico?')]),
    { ...chosen(0), offer: 'rebook', justAccepted: false });
  assert.deepEqual(offered('Sí', [bot('¿Te gustaría reagendar tu Corte clásico para otro momento?')]), missing);
  assert.deepEqual(serviceChoice({ current: 'Sí', history, reminderChange: true }, names, catalog), { kind: 'move' });
});
