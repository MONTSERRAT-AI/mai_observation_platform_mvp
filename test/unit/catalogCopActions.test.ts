import { strict as assert } from 'node:assert';
import { test, after, beforeEach } from 'node:test';
import { build } from 'esbuild';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';

// Run the real server actions and validation; replace auth, repository writes and cache
// invalidation so regression cases never need a database or touch real products.
const temp = await mkdtemp(join(tmpdir(), 'catalog-cop-tests-'));
const globals = globalThis as any;
const written: any[] = [];
globals.__catalogWrites = written;
await build({
  entryPoints: [resolve('web/lib/catalogActions.ts')], outfile: join(temp, 'actions.cjs'), bundle: true,
  platform: 'node', format: 'cjs', tsconfig: resolve('web/tsconfig.json'),
  plugins: [{ name: 'isolated-catalog', setup(b) {
    b.onResolve({ filter: /^(next\/cache|\.\/access|\.\/clientModuleAccess|@worker\/db\/repositories\/catalog\/products.js)$/ }, args => ({ path: args.path, namespace: 'catalog-stub' }));
    b.onLoad({ filter: /.*/, namespace: 'catalog-stub' }, ({ path }) => ({ contents:
      path === 'next/cache' ? 'export const revalidatePath = () => {};' :
      path === './access' ? 'export const NO_PERMISSION = "Sin permiso";' :
      path === './clientModuleAccess' ? 'export const resolveClientModuleContext = async () => ({ok:true,context:{scope:{tenantId:"synthetic-tenant"}}});' :
      `export const createProduct = async input => {globalThis.__catalogWrites.push(input); return {id:'test-product'}};
       export const updateProduct = async (tenantId,clientId,id,patch) => {globalThis.__catalogWrites.push({tenantId,clientId,id,...patch}); return {id}};
       export const archiveProduct = async () => true; export const restoreProduct = async () => true; export const setProductStock = async () => true;`,
    }));
  }}],
});
const actions = createRequire(import.meta.url)(join(temp, 'actions.cjs'));
beforeEach(() => { written.length = 0; });
after(async () => { delete globals.__catalogWrites; await rm(temp, { recursive: true, force: true }); });

test('real create/update actions validate localized product form input before persistence', async () => {
  for (const price of ['12000', '12.000', '$12.000']) {
    assert.equal((await actions.createProductAction({ clientId: 'synthetic-client', name: 'Producto de prueba', price, priceFormat: 'cop' })).ok, true);
    assert.equal(written.at(-1).price, 12000);
    assert.equal((await actions.updateProductAction('synthetic-client', 'test-product', { price, priceFormat: 'cop' })).ok, true);
    assert.equal(written.at(-1).price, 12000);
  }
});
test('invalid and ambiguous localized formats cause no write', async () => {
  for (const price of ['12.50', '12.34,50', '12,000', '100.000.000']) {
    assert.equal((await actions.createProductAction({ clientId: 'synthetic-client', name: 'Producto de prueba', price, priceFormat: 'cop' })).ok, false);
    assert.equal((await actions.updateProductAction('synthetic-client', 'test-product', { price, priceFormat: 'cop' })).ok, false);
  }
  assert.equal(written.length, 0);
});
test('legacy decimal callers and edits without a price keep the previous contract', async () => {
  assert.equal((await actions.createProductAction({ clientId: 'synthetic-client', name: 'Producto de prueba', price: '12000.50' })).ok, true);
  assert.equal(written.at(-1).price, 12000.5);
  await actions.updateProductAction('synthetic-client', 'test-product', { name: 'Solo cambia el nombre' });
  assert.ok(!('price' in written.at(-1)));
});
