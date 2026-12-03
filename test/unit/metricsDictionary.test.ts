import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { METRIC_LIST, METRICS } from '../../src/metrics/dictionary.js';

/**
 * data-2 — the dictionary's rule: two different metrics never share a name, nor the line that
 * states their universe. Every metric explains what it counts and what it leaves out.
 */
const P = { ofPhrase: 'de noviembre', inPhrase: 'en noviembre' };

test('every metric has a unique name', () => {
  const seen = new Map<string, string>();
  for (const m of METRIC_LIST) {
    const key = m.label.trim().toLocaleLowerCase('es');
    assert.ok(!seen.has(key), `«${m.label}» is used by both ${seen.get(key)} and ${m.id}`);
    seen.set(key, m.id);
  }
});

test('every metric has a unique universe line, its definition and its screens', () => {
  const lines = new Set<string>();
  for (const m of METRIC_LIST) {
    const line = m.line(P);
    assert.ok(!lines.has(line), `${m.id}: line «${line}» repeats another metric's`);
    lines.add(line);
    assert.ok(line.length <= 80, `${m.id}: the line under the value must stay short (${line.length})`);
    for (const k of ['counts', 'excludes', 'universe', 'money'] as const) assert.ok(m[k].trim().length > 0, `${m.id}.${k}`);
    assert.ok(m.screens.length > 0, `${m.id}.screens`);
    assert.equal(METRICS[m.id], m);
  }
});

test('money words: list price is never called «cobrado»; cobrado always says so', () => {
  for (const m of METRIC_LIST) {
    if (/price_snapshot/.test(m.money) && !/estimado/.test(m.money)) assert.ok(!/cobrado/i.test(m.label), `${m.id} is list price, its name must not say cobrado`);
  }
  assert.match(METRICS.cobrado_cohorte.line(P), /hasta hoy/);
  assert.match(METRICS.cobrado_servicios.line(P), /cobrado registrado/);
  assert.match(METRICS.reservas_automatizacion.line(P), /^Reservas creadas por el bot o la página en noviembre$/);
});
