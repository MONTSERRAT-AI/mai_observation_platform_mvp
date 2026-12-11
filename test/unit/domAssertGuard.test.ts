import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * Guard: never hand `document.activeElement` (a happy-dom element) to an assert.* comparison.
 *
 * When such an assertion FAILS, node:assert renders both values with depth 1000 and custom
 * inspectors off; a happy-dom element reaches the whole window and React tree, so building the
 * message took several GB and the GitHub runner died («The runner has received a shutdown signal»)
 * without naming the test (outboundTriggersTab, 2026-12). Use `await d.expectFocus(el, msg)` from
 * ./support/dom.ts — it compares identity and fails with a one-line description. Comparing a
 * property (`document.activeElement?.textContent`) is fine.
 */
const dir = fileURLToPath(new URL('.', import.meta.url));
const BAD = /assert\.\w+\(\s*document\.activeElement\s*[,)]/;

test('no assert.* comparison receives document.activeElement itself (use d.expectFocus)', () => {
  const offenders: string[] = [];
  for (const f of readdirSync(dir).filter((n) => n.endsWith('.test.ts') && n !== 'domAssertGuard.test.ts')) {
    readFileSync(dir + f, 'utf8')
      .split('\n')
      .forEach((line, i) => {
        if (BAD.test(line)) offenders.push(`${f}:${i + 1}`);
      });
  }
  assert.deepEqual(offenders, []);
});

test('the guard pattern catches the shapes it is meant to', () => {
  assert.ok(BAD.test("  assert.equal(document.activeElement, menuBtn('Dos'), 'x');"));
  assert.ok(BAD.test('assert.strictEqual(document.activeElement , sw)'));
  assert.ok(!BAD.test("assert.equal(document.activeElement?.textContent, 'Volver');"));
  assert.ok(!BAD.test("await d.expectFocus(() => menuBtn('Dos'), 'x');"));
});
