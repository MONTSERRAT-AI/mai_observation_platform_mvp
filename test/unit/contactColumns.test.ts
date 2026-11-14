import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { OPTIONAL_COLUMNS, parseColumns } from '../../web/lib/contactColumns.js';

/**
 * The Contacts table column model. The contract that matters for the redesign:
 * `?cols=` is PRESENTATIONAL ONLY — it can pick which optional columns render and
 * nothing else. It never reaches a query, so it can never change which rows come
 * back or what a value says.
 */

test('absent / empty / junk input yields no optional columns', () => {
  assert.deepEqual(parseColumns(undefined), []);
  assert.deepEqual(parseColumns(null), []);
  assert.deepEqual(parseColumns(''), []);
  assert.deepEqual(parseColumns(',,,'), []);
  assert.deepEqual(parseColumns('nope,alsonope'), []);
});

test('known keys are kept; unknown ones are dropped rather than breaking the table', () => {
  assert.deepEqual(parseColumns('visits'), ['visits']);
  // §6: barbero now precedes visits in the canonical order (the identity set leads).
  assert.deepEqual(parseColumns('visits,barbero'), ['barbero', 'visits']);
  // A hand-edited URL mixing real and bogus keys must not desync header/rows.
  assert.deepEqual(parseColumns('visits,haxx,barbero'), ['barbero', 'visits']);
});

test('output is deduplicated and in the CANONICAL order, whatever the URL order', () => {
  // Header cells and row cells are both built from this list, so a URL-dependent
  // order would misalign the two.
  assert.deepEqual(parseColumns('visits,barbero'), ['barbero', 'visits']);
  assert.deepEqual(parseColumns('visits,visits,visits'), ['visits']);
  assert.deepEqual(parseColumns('created,consent,visits,nextAppt'), ['nextAppt', 'visits', 'consent', 'created']);
  // §6 default view, scrambled in the URL, emits in identity-first canonical order.
  assert.deepEqual(parseColumns('pipeline,autorizacion,barbero,preferredChannel,stage'), [
    'stage', 'preferredChannel', 'barbero', 'autorizacion', 'pipeline',
  ]);
});

test('whitespace around keys is tolerated', () => {
  assert.deepEqual(parseColumns(' visits , barbero '), ['barbero', 'visits']);
});

test('the REQUIRED columns are not part of the optional set (they can never be hidden)', () => {
  // The spine is now the OPERATIONAL one — NAME · EMAIL · PHONE · LAST VISIT ·
  // USUAL BARBER · APPTS · OPEN TASKS — and the Columns menu must not be able to
  // switch any of it off. (Channel, stage and next-appt moved INTO the optional set
  // in the same change: they are the CRM-generic view, one toggle away.)
  const optional = new Set<string>(OPTIONAL_COLUMNS.map((c) => c.key));
  for (const required of ['name', 'email', 'phone', 'lastVisit', 'usualBarber', 'appts']) {
    assert.equal(optional.has(required), false, `${required} is not togglable`);
  }
  // …and the ones that moved really are togglable. (§5 retired the owner + openTasks columns.)
  for (const movable of ['channel', 'stage', 'nextAppt', 'barbero']) {
    assert.equal(optional.has(movable), true, `${movable} is togglable`);
  }
});
