import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { normalizeProductFormPrice, normalizeProductPrice, normalizeProductPriceInput } from '../../web/lib/catalogValidation.js';
import { amountInput } from '../../web/lib/chargeDraft.js';
import { priceLabelCOP } from '../../web/lib/money.js';

test('human product input: plain pesos, Colombian thousands and currency prefix agree', () => {
  for (const input of ['12000', '12.000', '$12.000', '$ 12.000', ' 12.000 ']) {
    assert.deepEqual(normalizeProductFormPrice(input), { ok: true, value: 12000 }, input);
    assert.deepEqual(normalizeProductPriceInput(input, 'cop'), { ok: true, value: 12000 }, 'server form contract');
  }
  for (const [input, amount] of [['12.000,50', 12000.5], ['12,5', 12.5], ['1.234.567,89', 1234567.89], ['0,01', 0.01]] as const) {
    assert.deepEqual(normalizeProductFormPrice(input), { ok: true, value: amount });
  }
});
test('invalid grouping, foreign formats and ambiguous decimals are rejected with an actionable example', () => {
  for (const input of ['12.50', '12.34,50', '12,000', '1,000.50', '1.23.000', '12000.50', '12..000', '$$12.000', '12 000', '1e3', '0x10', '-12.000', 'Infinity']) {
    const result = normalizeProductFormPrice(input);
    assert.equal(result.ok, false, input);
    if (!result.ok) assert.match(result.error, /12\.000,50/, input);
    assert.deepEqual(normalizeProductPriceInput(input, 'cop'), result, 'same client and server rejection');
  }
  for (const input of ['', '0', '0,00', '100.000.000']) assert.equal(normalizeProductFormPrice(input).ok, false, input);
  assert.deepEqual(normalizeProductFormPrice('99.999.999,99'), { ok: true, value: 99999999.99 });
});
test('API contracts and stored decimal values retain their meaning; localization is explicit', () => {
  for (const input of [12000, '12000', '12000.50', '12.000', 12.5]) {
    assert.deepEqual(normalizeProductPriceInput(input), normalizeProductPrice(input));
  }
  assert.deepEqual(normalizeProductPriceInput('12.000'), { ok: true, value: 12 });
  assert.deepEqual(normalizeProductPriceInput('12000.50'), { ok: true, value: 12000.5 });
  assert.equal(normalizeProductPriceInput(12000, 'cop').ok, false);
  assert.equal(normalizeProductPriceInput('12000', 'invalid').ok, false);
  for (const stored of ['12000.00', '12000.50', '12.50', '0.01']) {
    const parsed = normalizeProductFormPrice(amountInput(stored));
    assert.deepEqual(parsed, { ok: true, value: Number(stored) }, `edit without reinterpreting ${stored}`);
  }
  const parsed = normalizeProductFormPrice('$12.000');
  assert.ok(parsed.ok);
  assert.equal(priceLabelCOP(parsed.value), '$12.000');
});
