import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { professionalTotals, productSummaryRows, serviceProRows } from '../../web/lib/salesView.js';
import { salesCsv, salesResultRows, salesRowsSorted, salesWithoutMoney } from '../../web/lib/salesResults.js';
import { makeSalesReferenceFixture } from '../../web/lib/salesReferenceFixture.js';

test('the reference data reproduces the service totals and the professional read model has one row per professional', () => {
  const view = makeSalesReferenceFixture('normal', true);
  assert.equal(view.services.length, 8);
  assert.deepEqual(view.servicesTotal, { bookings: 133, attended: 105, noShows: 18, unclosed: 10, upcoming: 0, paid: 61, money: { cobrado: 4260000, ticket: 4260000 / 61 } });
  const rows = salesResultRows(view, 'profesionales');
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((r) => [r.name, r.bookings, r.attended, r.noShows, r.money?.cobrado]), [['Martín', 80, 64, 10, 2600000], ['Lucas', 53, 41, 8, 1660000]]);
  assert.equal(rows[0].services?.length, 4);
});

test('professional totals preserve counts and recompute ticket, with a count-only subservice payload without monetary capability', () => {
  const rows = serviceProRows([
    { service_id: 's1', service_name: 'Corte', staff_id: 'a', staff_name: 'Ana', bookings: 4, attended: 3, no_shows: 1, paid: 2, cobrado: '100000' },
    { service_id: 's2', service_name: 'Color', staff_id: 'a', staff_name: 'Ana', bookings: 2, attended: 1, no_shows: 0, paid: 1, cobrado: '200000' },
  ], true);
  const total = professionalTotals(rows, true)[0];
  assert.deepEqual([total.bookings, total.attended, total.noShows, total.money], [6, 4, 1, { cobrado: 300000, ticket: 100000 }]);
  assert.ok(!JSON.stringify(professionalTotals(rows, false)).includes('money'));
});

test('count-only graph order, shares, detail rows and CSV cannot depend on money, including a reduced QA capability', () => {
  const view = salesWithoutMoney(makeSalesReferenceFixture('normal', true));
  const serialized = JSON.stringify(view);
  for (const hidden of ['"money"', '"cobrado"', '"ticket"', '4260000', '3250000', '140000']) assert.equal(serialized.includes(hidden), false, hidden);
  for (const tab of ['servicios', 'profesionales', 'productos'] as const) {
    const rows = salesResultRows(view, tab);
    assert.ok(rows.every((r) => !('money' in r)));
    const csv = salesCsv(rows, tab, false);
    for (const hidden of ['COP', 'Cobrado', 'Ticket', '$', '4260000', '140000']) assert.equal(csv.includes(hidden), false, hidden);
  }
  const rows = salesResultRows(view, 'servicios');
  // Even a stale metric request cannot rank by a hidden monetary field.
  assert.deepEqual(salesRowsSorted(rows, 'cobrado', false).map((r) => r.key), salesRowsSorted(rows, 'attended', false).map((r) => r.key));
});

test('product summaries use the repository distinct count, and CSV has a real CSV contract and quoted contact-like names', () => {
  const products = productSummaryRows([{ product_id: 'p', product_name: '=Cera; "especial"', quantity: 3, sales: 1, cobrado: '45000' }], true);
  assert.equal(products[0].sales, 1);
  const view = { ...makeSalesReferenceFixture('normal', true), productSummary: products, productPaymentCount: 1 };
  const csv = salesCsv(salesResultRows(view, 'productos'), 'productos', true);
  assert.match(csv, /Cobrado en productos \(COP\)/);
  assert.match(csv, /"'=Cera; ""especial"""/);
  assert.match(csv, /"3";"45000"/);
  assert.match(csv, /"Total";"3";"45000"$/);
});

test('loading, empty, partial and stale-error examples have distinct data availability, and no normal fixture becomes production data', () => {
  assert.equal(makeSalesReferenceFixture('empty', false).services.length, 0);
  assert.equal(makeSalesReferenceFixture('loading', false).services.length, 0);
  assert.equal(makeSalesReferenceFixture('error', false).services.length, 8, 'an update failure retains the previous calculation');
  assert.equal(makeSalesReferenceFixture('partial', false).services.length, 8);
  assert.equal(makeSalesReferenceFixture('normal', false).referenceExample, true);
});
