import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { nameEvidence, recentMessages, verifiedName } from '../../src/engine/bookingName.js';

const user = (text: string) => ({ sender: 'user' as const, text });
const bot = (text: string) => ({ sender: 'bot' as const, text });
const question = bot('¿Me dices tu nombre para la reserva?');

for (const [text, proposed, result] of [
  ['Soy Álex, quiero un corte', 'alex', 'Álex'],
  ['hola me llamo luis', 'Luis', 'luis'],
  ['Me dicen Lucho', 'Lucho', 'Lucho'],
  ['A nombre de Ana María', 'Ana María', 'Ana María'],
  ['Mi nombre es Jhoan', 'Jhoan', 'Jhoan'],
  ['Soy Sol', 'Sol Luna', null],
  ['Con Tomás mañana', 'Tomás', null],
  ['sí', 'Alex', null],
  ['Soy nueva', 'Nueva', null],
  ['Mi nombre es Luis', 'Luis2', null],
  ['Saluda a Alex', 'Alex', null],
  ['No soy Ana', 'Ana', null],
  ['Soy yo', 'Yo', null],
  ['mi nombre: Diego', 'Diego', 'Diego'],
  ['soy José Luis, agenda con Julio', 'José Luis', 'José Luis'],
] as const) {
  test('name evidence: ' + text, () => {
    assert.equal(verifiedName(proposed, nameEvidence([], [text]), null, false), result);
  });
}

test('the customer, not the proposed name or an affirmative answer, supplies the name', () => {
  const proposal = bot('¿Te agendo a nombre de Sol?');
  for (const text of ['Sí', 'sí, por favor', 'dale', 'ok', 'gracias', 'mañana', 'con Sol']) {
    assert.equal(verifiedName('Sol', nameEvidence([proposal], [text]), null, false), null);
    assert.equal(verifiedName(text, nameEvidence([question], [text]), null, false), null);
  }
  assert.equal(verifiedName('Ana', nameEvidence([question], ['Ana']), null, false), 'Ana');
  assert.equal(verifiedName('Ana', nameEvidence([question, user('Ana'), bot('¿Te sirve a las 3?')], ['Sí']), null, false), 'Ana');
  const burst = nameEvidence([], ['Sí', 'Ana']);
  assert.equal(verifiedName('Ana', burst, null, false), 'Ana');
  assert.equal(verifiedName('Ana', nameEvidence([bot('Ana'), user('Sí')], ['ok']), null, false), null);
});

test('latest correction outranks old messages and a returning contact', () => {
  const evidence = nameEvidence([user('Me llamo Leo')], ['Perdón, mi nombre es Teo']);
  assert.equal(verifiedName('Leo', evidence, 'Leo', false), null);
  assert.equal(verifiedName('Teo', evidence, 'Leo', false), 'Teo');
  assert.equal(verifiedName('Leo', nameEvidence([], ['Sí']), 'Leo', false), 'Leo');
  assert.equal(verifiedName('Alex', nameEvidence([], ['Sí']), 'Leo', false), null);
});

test('a separate attendee needs their own name, not the writer or their history', () => {
  const history = [user('Soy Ana'), user('La cita es para mi hijo')];
  const pending = nameEvidence(history, ['Sí']);
  assert.equal(verifiedName('Ana', pending, 'Ana', true), null);
  assert.equal(verifiedName('Ana', nameEvidence([], ['Soy Ana']), 'Ana', true), null);
  const answer = nameEvidence([...history, bot('¿Me dices el nombre de la persona que va a asistir?')], ['Nico']);
  assert.equal(verifiedName('Nico', answer, 'Ana', true), 'Nico');
  assert.equal(verifiedName('Nico', nameEvidence([], ['Es para mi hijo, se llama Nico']), 'Ana', true), 'Nico');
});

test('a previous guest cannot carry over across a new conversation or a truncated correction', () => {
  const now = new Date();
  const row = (hours: number, truncated = false) => ({
    ...user('Es para mi hijo, se llama Leo'), id: String(hours), text_truncated: truncated,
    recorded_at: new Date(+now - hours * 3600000).toISOString(), occurred_at: now.toISOString(),
  });
  assert.deepEqual(recentMessages([row(13)], now), []);
  assert.deepEqual(recentMessages([row(13), row(8), row(1)], now), [row(13), row(8), row(1)]);
  assert.deepEqual(recentMessages([row(4), row(2, true), row(1)], now), [row(1)]);
});

test('a guest label or casual mention cannot authorize renaming the writer', () => {
  const guest = nameEvidence([], ['A nombre de Camilo']);
  assert.equal(verifiedName('Camilo', guest, null, true), 'Camilo');
  assert.equal(guest.writerDeclaration, false);
  assert.equal(nameEvidence([question], ['Carolina']).writerDeclaration, true);
  assert.equal(nameEvidence([question], ['Sí', 'Carolina']).writerDeclaration, true);
  assert.equal(nameEvidence([question], ['Sí']).declared, undefined);
  assert.equal(nameEvidence([], ['Mi nombre es Jose']).writerDeclaration, true);
  assert.equal(verifiedName('Ana', nameEvidence([], ['Ese no es mi nombre']), 'Ana', false), null);
});
