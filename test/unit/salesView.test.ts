import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { productRows, serviceProRows, serviceRows, servicesTotal } from '../../web/lib/salesView.js';

const row = (service: string, staff: string, o: { b?: number; a?: number; n?: number; u?: number; paid?: number; cobrado?: string }) => ({
  service_id: service, service_name: service.toUpperCase(), staff_id: staff, staff_name: staff,
  bookings: o.b ?? 0, attended: o.a ?? 0, no_shows: o.n ?? 0, unclosed: o.u ?? 0,
  upcoming: (o.b ?? 0) - (o.a ?? 0) - (o.n ?? 0) - (o.u ?? 0), paid: o.paid ?? 0, cobrado: o.cobrado ?? '0',
});

test('per service rolls up professionals; ticket = cobrado ÷ paid; "—" (null) with no paid visit', () => {
  const rows = [row('h', 'ana', { b: 4, a: 3, n: 1, paid: 3, cobrado: '150000' }), row('h', 'beto', { b: 1, a: 1, paid: 1, cobrado: '45000' }), row('c', 'beto', { b: 1 })];
  const s = serviceRows(rows, true);
  assert.deepEqual(s.find((r) => r.serviceId === 'h'), { serviceId: 'h', service: 'H', bookings: 5, attended: 4, noShows: 1, unclosed: 0, upcoming: 0, paid: 4, money: { cobrado: 195000, ticket: 48750 } });
  assert.deepEqual(s.find((r) => r.serviceId === 'c')!.money, { cobrado: 0, ticket: null });
  assert.deepEqual(servicesTotal(s, true).money, { cobrado: 195000, ticket: 48750 });
  assert.equal(serviceProRows(rows, true).length, 3);
});

test('without the money permission no row carries money', () => {
  const rows = [row('h', 'ana', { b: 1, paid: 1, cobrado: '100' })];
  assert.equal('money' in serviceRows(rows, false)[0], false);
  assert.equal('money' in serviceProRows(rows, false)[0], false);
  assert.equal('money' in servicesTotal(serviceRows(rows, false), false), false);
  const p = productRows([{ product_id: 'p', product_name: 'Cera', seller_id: null, seller_name: null, quantity: 2, sales: 1, cobrado: '30000' }], false);
  assert.deepEqual(p, [{ key: 'p:none', product: 'Cera', sellerId: null, seller: 'Sin vendedor', quantity: 2, sales: 1 }]);
});

test('cancelled-only groups have no sales activity, while a recorded service payment on a cancellation is preserved', () => {
  const rows = [row('cancelled', 'ana', {}), row('paid-cancellation', 'ana', { paid: 1, cobrado: '25000' })];
  for (const canMoney of [true, false]) {
    const services = serviceRows(rows, canMoney);
    assert.deepEqual(services.map((r) => r.serviceId), ['paid-cancellation']);
    assert.deepEqual(serviceProRows(rows, canMoney).map((r) => r.serviceId), ['paid-cancellation']);
    assert.equal(services[0].paid, 1);
    assert.equal(services[0].bookings, 0);
    assert.deepEqual(services[0].money, canMoney ? { cobrado: 25000, ticket: 25000 } : undefined);
  }
  assert.deepEqual(serviceRows([row('cancelled', 'ana', {})], false), [], 'the resulting panel can display its completed-empty state');
});
