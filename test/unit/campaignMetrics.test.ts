import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { dataQualityNotice, fmtMoney, fmtPct, fmtRoas, lastClosedMonthKey, metricsRow, safeDiv, sumRows } from '../../web/lib/campaignMetrics.js';
import { zonedPartsToUtc } from '../../src/scheduling/timezone.js';

const TZ = 'America/Bogota';
const bog = (m: number, d: number, h = 12) => zonedPartsToUtc(2026, m, d, h, 0, TZ);
const cohort = (o: Partial<{ leads: number; paid: number; ventas: string }>) => ({
  campaign_id: 'c', week: null, leads: o.leads ?? 0, reached_qualified: 0, reached_booked: 0, reached_attended: 0,
  reached_paid: o.paid ?? 0, ventas: o.ventas ?? '0', sin_respuesta: 0, dejaron_de_responder: 0,
});

test('ratios: division by zero → null → "—"; costs unknown without spend', () => {
  assert.equal(safeDiv(5, 0), null);
  assert.equal(fmtMoney(null), '—');
  assert.equal(fmtRoas(null), '—');
  assert.equal(fmtPct(1, 0), '—');
  assert.equal(fmtRoas(2), '2,0×');
  assert.equal(fmtMoney(253333.33), '$253.333');
  const r = metricsRow(cohort({ leads: 4, paid: 0, ventas: '0' }), 400000, true);
  assert.deepEqual(r.money, { spend: 400000, ventas: 0, costPerLead: 100000, costPerPaid: null, roas: 0 });
  const noSpend = metricsRow(cohort({ leads: 4, paid: 1, ventas: '50000' }), 0, true);
  assert.deepEqual(noSpend.money, { spend: 0, ventas: 50000, costPerLead: null, costPerPaid: null, roas: null });
});

test('money is ABSENT (not zeroed) without the money permission', () => {
  const r = metricsRow(cohort({ leads: 4, paid: 1, ventas: '50000' }), 100, false);
  assert.equal('money' in r, false);
  assert.equal('money' in sumRows([r], false), false);
});

test('totals recompute ratios from sums (never average the ratios)', () => {
  const a = metricsRow(cohort({ leads: 1, paid: 1, ventas: '300' }), 100, true); // roas 3
  const b = metricsRow(cohort({ leads: 9, paid: 0, ventas: '0' }), 900, true); // roas 0
  assert.equal(sumRows([a, b], true).money?.roas, 0.3);
  assert.equal(sumRows([a, b], true).money?.costPerLead, 100);
});

test('default period: the last closed month in the business timezone', () => {
  assert.equal(lastClosedMonthKey(new Date('2026-11-11T12:00:00Z'), TZ), '2026-10');
  assert.equal(lastClosedMonthKey(new Date('2027-01-01T03:00:00Z'), TZ), '2026-11', '31 Dec 22:00 Bogotá is still December');
  assert.equal(lastClosedMonthKey(new Date('2027-01-15T12:00:00Z'), TZ), '2026-12');
});

test('instrumentation banner: the latest incomplete signal names the date; none after it', () => {
  const dates = { attribution: bog(10, 17, 9), bot_qualification: bog(10, 20, 11), payments: bog(10, 23, 10) };
  const oct = dataQualityNotice(dates, bog(10, 1, 0).toISOString(), TZ);
  assert.equal(oct?.title, 'Datos incompletos antes del 23 oct');
  assert.equal(oct?.items.length, 3);
  const from21 = dataQualityNotice(dates, bog(10, 21, 0).toISOString(), TZ);
  assert.equal(from21?.title, 'Datos incompletos antes del 23 oct');
  assert.equal(from21?.items.length, 1, 'only payments is still incomplete');
  assert.equal(dataQualityNotice(dates, bog(10, 23, 0).toISOString(), TZ), null, 'a period starting on the 23rd is complete');
  assert.equal(dataQualityNotice(dates, undefined, TZ)?.title, 'Datos incompletos antes del 23 oct', '"Todo" reaches back before');
  assert.equal(dataQualityNotice({ ...dates, bot_qualification: null }, bog(10, 23, 0).toISOString(), TZ), null, 'a bot that never qualified is not a gap');
  assert.equal(dataQualityNotice({ ...dates, attribution: null }, bog(11, 1, 0).toISOString(), TZ)?.items[0], 'Aún no se registra el origen de los leads (atribución de anuncios).');
});
