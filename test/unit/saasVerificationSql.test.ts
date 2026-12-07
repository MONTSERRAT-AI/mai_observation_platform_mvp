import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { ownerColumnCheckSql, ownerEqualitySql } from '../../src/scripts/ownerEqualitySql.js';

/**
 * saas-2.3 — the read-only verification queries in scripts/saas/ are GENERATED from the live
 * conversation-owner resolver. A committed file that no longer matches its generator would verify
 * an old rule, so this fails until it is regenerated (see scripts/saas/README.md).
 */
const read = (f: string) => readFileSync(new URL(`../../scripts/saas/${f}`, import.meta.url), 'utf8');

test('owner-equality-check.sql matches the generator', () => {
  assert.equal(read('owner-equality-check.sql'), ownerEqualitySql());
});

test('owner-column-check.sql matches the generator', () => {
  assert.equal(read('owner-column-check.sql'), ownerColumnCheckSql());
});

test('both checks are read-only end to end', () => {
  for (const f of ['owner-equality-check.sql', 'owner-column-check.sql']) {
    const sql = read(f);
    assert.match(sql, /^BEGIN READ ONLY;$/m, f);
    assert.match(sql.trimEnd(), /ROLLBACK;$/, f);
    assert.doesNotMatch(sql, /\b(INSERT|UPDATE|DELETE|TRUNCATE|ALTER|DROP|CREATE|GRANT)\b/i, f);
  }
});
