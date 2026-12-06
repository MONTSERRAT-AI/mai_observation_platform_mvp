import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { METRIC_LIST } from '../../src/metrics/dictionary.js';

/** data-2 — docs/data/metrics.md is the dictionary's prose: every metric of the code is in it, by name and id. */
const doc = readFileSync(new URL('../../docs/data/metrics.md', import.meta.url), 'utf8');

test('every metric of src/metrics/dictionary.ts is documented with its name and id', () => {
  for (const m of METRIC_LIST) {
    assert.ok(doc.includes(`**${m.label}** (\`${m.id}\`)`), `docs/data/metrics.md is missing «${m.label}» (${m.id})`);
  }
});
