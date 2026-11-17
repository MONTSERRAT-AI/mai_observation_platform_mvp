import { strict as assert } from 'node:assert';
import { after, test } from 'node:test';
import { createProduct, getProductById, listProducts, updateProduct } from '../../src/db/repositories/catalog/products.js';
import { normalizeProductPriceInput } from '../../web/lib/catalogValidation.js';
import { amountInput } from '../../web/lib/chargeDraft.js';
import { priceLabelCOP } from '../../web/lib/money.js';
import { cleanupTenant, closeDb, seedScenario } from './fixtures.js';

// Real PostgreSQL round trips for the same shared normalizer used by the form's
// server actions. The test runner's env.ts must select the existing LOCAL test DB.
// No migrations, external delivery or product data outside the synthetic tenant.
after(closeDb);

test('human COP product prices persist and read back as the intended pesos and cents', async () => {
  const s = await seedScenario({ enableCatalog: true });
  try {
    for (const [index, raw] of ['12000', '12.000', '$12.000'].entries()) {
      const parsed = normalizeProductPriceInput(raw, 'cop');
      assert.ok(parsed.ok);
      const product = await createProduct({ tenantId: s.tenantId, clientId: s.clientId, name: `COP test product ${index}`, price: parsed.value });
      const read = await getProductById(s.tenantId, s.clientId, product.id);
      assert.equal(read?.price, '12000.00', raw);
      assert.equal(priceLabelCOP(read?.price), '$12.000', raw);

      const cents = normalizeProductPriceInput('12.000,50', 'cop');
      assert.ok(cents.ok);
      await updateProduct(s.tenantId, s.clientId, product.id, { price: cents.value });
      const updated = await getProductById(s.tenantId, s.clientId, product.id);
      assert.equal(updated?.price, '12000.50');
      assert.equal(priceLabelCOP(updated?.price), '$12.000,50');
    }
    assert.equal((await listProducts(s.tenantId, s.clientId)).length, 3);
  } finally {
    await cleanupTenant(s.tenantId);
  }
});

test('existing API decimal prices survive unrelated edits and human-form round trips', async () => {
  const s = await seedScenario({ enableCatalog: true });
  try {
    for (const [index, [raw, expected]] of ([
      [12000.5, '12000.50'], ['12000.50', '12000.50'], ['12.000', '12.00'], ['0.01', '0.01'],
    ] as const).entries()) {
      const parsed = normalizeProductPriceInput(raw);
      assert.ok(parsed.ok);
      const product = await createProduct({ tenantId: s.tenantId, clientId: s.clientId, name: `API price test product ${index}`, price: parsed.value });
      await updateProduct(s.tenantId, s.clientId, product.id, { description: 'Only the description changes' });
      const unchanged = await getProductById(s.tenantId, s.clientId, product.id);
      assert.equal(unchanged?.price, expected);

      const fromForm = normalizeProductPriceInput(amountInput(unchanged!.price), 'cop');
      assert.ok(fromForm.ok);
      await updateProduct(s.tenantId, s.clientId, product.id, { price: fromForm.value });
      assert.equal((await getProductById(s.tenantId, s.clientId, product.id))?.price, expected);
      assert.equal(await getProductById(s.tenantId, s.otherClientId, product.id), null);
    }
  } finally {
    await cleanupTenant(s.tenantId);
  }
});
