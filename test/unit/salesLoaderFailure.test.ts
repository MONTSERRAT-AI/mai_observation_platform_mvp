import { strict as assert } from 'node:assert';
import { after, beforeEach, test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { build } from 'esbuild';

const temp = await mkdtemp(join(tmpdir(), 'sales-loader-'));
const outfile = join(temp, 'loader.cjs');
const g = globalThis as typeof globalThis & { __salesAllowed: boolean; __salesStaff: boolean; __salesMoney: boolean; __salesConfigFails: boolean; __salesReads: unknown[][] };
const modules: Record<string, string> = {
  'server-only': '',
  access: 'export function can(){return globalThis.__salesMoney} export function isSchedulingStaff(){return globalThis.__salesStaff}',
  clientModuleAccess: `export async function resolveClientModuleContext(){return globalThis.__salesAllowed?{ok:true,context:{scope:{tenantId:'tenant',schedulingStaffId:'own'},client:{id:'client'}}}:{ok:false}}`,
  pipeline: `export async function getClientTimezone(){if(globalThis.__salesConfigFails) throw Error('configuration unavailable');return 'America/Bogota'}`,
  staff: `export async function listStaff(){return [{id:'own',name:'Ana'},{id:'other',name:'Other person'}]}`,
  salesByService: `export async function salesByServiceStaff(...args){globalThis.__salesReads.push(args);throw Error('read unavailable')} export async function productSales(){return []} export async function productSalesSummary(){return {rows:[],payments:0}} export async function earliestAppointmentAt(){return null} export async function hasUnallocatedRecordedPayments(){return false}`,
};
await build({ entryPoints: [resolve('web/lib/salesData.ts')], outfile, bundle: true, platform: 'node', format: 'cjs', plugins: [{ name: 'real-loader-read-boundaries', setup(b) {
  b.onResolve({ filter: /(?:server-only|access|clientModuleAccess|pipeline|staff|salesByService)(?:\.js)?$/ }, (args) => {
    const name = args.path.split('/').at(-1)!.replace(/\.js$/, '');
    return name in modules ? { path: name, namespace: 'sales-boundary' } : undefined;
  });
  b.onLoad({ filter: /.*/, namespace: 'sales-boundary' }, (args) => ({ contents: modules[args.path] }));
} }] });
const { loadSalesView } = createRequire(import.meta.url)(outfile) as typeof import('../../web/lib/salesData.js');
after(async () => { await rm(temp, { recursive: true, force: true }); });
beforeEach(() => { g.__salesAllowed = true; g.__salesStaff = false; g.__salesMoney = true; g.__salesConfigFails = false; g.__salesReads = []; });

test('a data read failure after real authorization returns unavailable data, never a fabricated saved calculation', async () => {
  // Inject an old fixed clock: this verifies preserved period scope without depending on real now.
  const result = await loadSalesView('client', { period: '2020-10', pro: 'other' }, new Date('2020-11-19T15:00:00Z'));
  assert.ok(result.ok); if (!result.ok) return;
  assert.equal(result.state, 'error'); assert.equal(result.dataUnavailable, true);
  assert.equal(result.selectedPro, 'other'); assert.equal(result.period.key, '2020-10');
  assert.equal(result.services.length, 0); assert.equal('money' in result.servicesTotal, false);
  assert.equal(result.updatedLabel, undefined); assert.equal(result.referenceExample, undefined);
});

test('failed Staff reads preserve own-only scope and remove every money value; forged professional filters cannot widen it', async () => {
  g.__salesStaff = true; g.__salesMoney = false;
  const result = await loadSalesView('client', { pro: 'other' });
  assert.ok(result.ok); if (!result.ok) return;
  assert.equal(result.selectedPro, 'own');
  assert.deepEqual(result.professionals, [{ id: 'own', name: 'Ana' }]);
  assert.equal(g.__salesReads[0][3], 'own');
  for (const forbidden of ['Other person', '"other"', '"money"', '"cobrado"', '"ticket"']) assert.equal(JSON.stringify(result).includes(forbidden), false, forbidden);
});

test('an unavailable configuration does not prevent the honest error panel, while failed authorization still refuses access before reads', async () => {
  g.__salesConfigFails = true;
  const unavailable = await loadSalesView('client', {});
  assert.ok(unavailable.ok && unavailable.dataUnavailable);
  if (unavailable.ok) assert.match(unavailable.periodDescription!, /No se pudo consultar/);
  g.__salesAllowed = false;
  assert.deepEqual(await loadSalesView('other-client', {}), { ok: false });
  assert.equal(g.__salesReads.length, 0);
});
