import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { arrivalWindow, asksException, choice, reportsDelay } from '../../src/engine/lateArrivalRules.js';
import { parseProfilePayload } from '../../src/agentProfile/schema.js';
import { GALLERY_V1_PAYLOAD } from '../../src/agentProfile/galleryV1.js';

const minute = 60_000;
test('grace is tenant-specific, optional and measured from the scheduled start, including the last minute', () => {
  for (const n of [0, 5, 10, 15, undefined]) assert.ok(parseProfilePayload({ ...GALLERY_V1_PAYLOAD, late_grace_minutes: n }).ok);
  for (const n of [-1, 0.5, '10']) assert.equal(parseProfilePayload({ ...GALLERY_V1_PAYLOAD, late_grace_minutes: n }).ok, false);
  for (const n of [5, 10, 11, 30]) {
    const w = arrivalWindow('Llego ' + n + ' minutos tarde', 0, 3 * minute, 10);
    assert.equal(w.within, n <= 10);
    assert.equal(w.cutoff, 10 * minute);
  }
  assert.equal(arrivalWindow('Me demoro 10 minutos', 0, 3 * minute, 10).within, false);
  assert.equal(arrivalWindow('Llego 10 minutos tarde', 0, 0, 5).within, false);
  assert.equal(arrivalWindow('Voy tarde', 0, 10 * minute + 1, 10).within, false);
  assert.equal(arrivalWindow('Voy tarde', 0, 3 * minute, 10).known, false);
});

test('arrival intent is distinct from asking for an afternoon booking', () => {
  for (const text of ['Me demoro un poco, ¿todavía puedo ir?', 'Voy un poco tarde', 'Llego 10 minutos tarde', 'Voy a llegar tarde', 'Me retrasé', 'Llego en 15 minutos', 'Buenas tardes, me demoro un poco']) {
    assert.ok(reportsDelay(text), text);
  }
  for (const text of ['Buenas tardes', 'Quiero cita por la tarde', '¿Hay algo más tarde?', 'No voy a llegar tarde', '¿Cuánto demora un corte?']) {
    assert.equal(reportsDelay(text), false, text);
  }
  assert.ok(asksException('Voy tarde, ¿pueden hacer una excepción?'));
});

test('only an unambiguous selection of an offered hour authorizes a move', () => {
  const times = ['10:30', '11:00'];
  for (const s of ['1', 'La primera', 'A las 10:30', 'Sí, la primera por favor']) assert.equal(choice(s, times), 0, s);
  for (const s of ['2', 'la segunda', '11:00 a. m.']) assert.equal(choice(s, times), 1, s);
  for (const s of ['sí', '12:00', '10:30 o 11:00', 'no la primera', '1, pero espera', '10:30 pm', '¿la primera?']) assert.equal(choice(s, times), 'clarify', s);
  assert.equal(choice('No, gracias', times), 'keep');
  assert.equal(choice('10:30', ['10:30', '10:30']), 'clarify');
  assert.equal(choice('2', ['10:30']), 'clarify');
});
