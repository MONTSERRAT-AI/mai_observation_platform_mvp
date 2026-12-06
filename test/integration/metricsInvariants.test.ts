import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { query } from '../../src/db/client.js';
import { getOrCreateConversation } from '../../src/db/repositories/handoff.js';
import {
  appointmentOutcomes,
  appointmentTotals,
  bridgeResiduals,
  cohortMoney,
  countBridge,
  moneyBridge,
  sumOutcomes,
  type OutcomeRow,
} from '../../src/db/repositories/metrics.js';
import { AUTOMATION_ORIGINS } from '../../src/metrics/sql.js';
import { resolveMetricsPeriod } from '../../src/metrics/period.js';
import { zonedPartsToUtc } from '../../src/scheduling/timezone.js';
import { cleanupTenant, closeDb, seedScenario, seedWorkflow, type Scenario } from './fixtures.js';

/**
 * data-2 — the metrics-layer INVARIANTS (docs/data/metrics.md §4) on a hand-built month, with the
 * expected numbers written out so each identity is checked against real values, not only against
 * itself:
 *   1. cobrado on any universe = Σ non-voided payments of that universe;
 *   2. citas = atendidas + no llegaron + sin cerrar + próximas (by appointment date, no cancelled);
 *   3. Σ by service = Σ by professional = Σ by source = Σ by day = total, for every field;
 *   4. the Ventas ↔ Pipeline and Ventas ↔ Valor money bridges and the citas ↔ reservas count bridge
 *      close at 0, term by term;
 *   5. a voided payment and test data (a «TEST» contact, a test-ad sale) never count anywhere.
 */

const TZ = 'America/Bogota';
const bog = (m: number, d: number, h = 10) => zonedPartsToUtc(2026, m, d, h, 0, TZ);
const NOW = new Date('2026-11-20T15:00:00Z'); // 20 Nov 10:00 Bogotá
const NOV = resolveMetricsPeriod({ period: '2026-11' }, NOW, TZ).window!;
const OCT = resolveMetricsPeriod({ period: '2026-10' }, NOW, TZ).window!;

let s: Scenario;
const tenants: string[] = [];
after(async () => {
  for (const t of tenants) await cleanupTenant(t);
  await closeDb();
});
const one = async <T>(sql: string, params: unknown[]): Promise<T> => (await query<T>(sql, params)).rows[0];

before(async () => {
  s = await seedScenario({ enableScheduling: true, enableCrm: true, enableCampaigns: true });
  tenants.push(s.tenantId);
  await query(`INSERT INTO payment_settings (tenant_id, client_id, payments_tracking_started_at) VALUES ($1,$2,$3)`, [s.tenantId, s.clientId, bog(10, 23, 9)]);
  const wf = `wf-${randomUUID()}`;
  await seedWorkflow(s.tenantId, s.clientId, wf);
  const testAd = (await one<{ id: string }>(`INSERT INTO ads (tenant_id, client_id, platform, source_type, external_id) VALUES ($1,$2,'meta','ad',$3) RETURNING id`, [s.tenantId, s.clientId, `TEST-${randomUUID().slice(0, 8)}`])).id;

  const contact = async (name: string, testAdTouch = false) => {
    const ct = (await one<{ id: string }>(`INSERT INTO contacts (tenant_id, client_id, channel, channel_user_id, name) VALUES ($1,$2,'test',$3,$4) RETURNING id`, [s.tenantId, s.clientId, `wa:${randomUUID().slice(0, 10)}`, name])).id;
    if (testAdTouch) {
      const conv = await getOrCreateConversation(s.tenantId, wf, `co-${randomUUID()}`);
      const msg = (await one<{ id: string }>(`INSERT INTO handoff_messages (tenant_id, conversation_id, sender, status, text, occurred_at, created_at) VALUES ($1,$2,'user','received','hola',$3,$3) RETURNING id`, [s.tenantId, conv.id, bog(11, 2)])).id;
      const touch = (await one<{ id: string }>(`INSERT INTO attribution_touches (tenant_id, client_id, contact_id, conversation_id, message_id, ad_id, occurred_at) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`, [s.tenantId, s.clientId, ct, conv.id, msg, testAd, bog(11, 2)])).id;
      await query(`UPDATE contacts SET first_touch_id = $2 WHERE id = $1`, [ct, touch]);
    }
    return ct;
  };
  const opp = async (ct: string, lead: Date, stage: string, status = 'open') =>
    (await one<{ id: string }>(
      `INSERT INTO opportunities (tenant_id, client_id, contact_id, status, stage, lead_at, booked_at, attended_at, paid_at, lost_reason, closed_at, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$6,$7,$8,$9,$10,$6) RETURNING id`,
      [s.tenantId, s.clientId, ct, status, stage, lead,
        ['attended', 'paid'].includes(stage) ? lead : null, stage === 'paid' ? lead : null,
        status === 'lost' ? 'no_asistio' : null, status === 'open' ? null : lead],
    )).id;
  const appt = async (o: { start: Date; created: Date; origin: string; status: string; contact?: string | null; opp?: string | null; price?: number | null; service?: string; staff?: string }) =>
    (await one<{ id: string }>(
      `INSERT INTO appointments (tenant_id, client_id, site_id, staff_id, service_id, contact_id, opportunity_id, start_at, service_end_at, blocked_from, blocked_until,
                                 service_name_snapshot, duration_min_snapshot, price_snapshot, buffer_before_min_snapshot, buffer_after_min_snapshot, status, origin, created_by_type, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8::timestamptz + interval '30 minutes',$8,$8::timestamptz + interval '30 minutes','snap',30,$9,0,0,$10,$11,$12,$13) RETURNING id`,
      [s.tenantId, s.clientId, s.siteId, o.staff ?? s.staffA, o.service ?? s.serviceHaircut, o.contact ?? null, o.opp ?? null, o.start, o.price === undefined ? 50000 : o.price, o.status, o.origin,
        o.origin === 'n8n' ? 'n8n' : o.origin === 'public' ? 'public' : 'agent', o.created],
    )).id;
  const pay = async (apptId: string, service: number, product = 0, voided = false) => {
    const p = (await one<{ id: string }>(
      `INSERT INTO payments (tenant_id, client_id, appointment_id, method_key, total, recorded_by, status, voided_at, voided_by, void_reason)
       VALUES ($1,$2,$3,'efectivo',$4,'seed',$5,$6,$7,$8) RETURNING id`,
      [s.tenantId, s.clientId, apptId, service + product, voided ? 'voided' : 'recorded', voided ? new Date() : null, voided ? 'seed' : null, voided ? 'error' : null],
    )).id;
    const line = (kind: string, total: number) =>
      query(`INSERT INTO payment_lines (tenant_id, client_id, payment_id, kind, service_id, staff_id, description, quantity, unit_list_price, unit_charged, line_total)
             VALUES ($1,$2,$3,$4,$5,$6,'x',1,$7,$7,$7)`, [s.tenantId, s.clientId, p, kind, kind === 'service' ? s.serviceHaircut : null, s.staffA, total]);
    await line('service', service);
    if (product) await line('product', product);
  };

  const [c1, c2, c3, c5, c6, c7, c9, c13] = await Promise.all(['Uno', 'Dos', 'Tres', 'Cinco', 'Seis', 'Siete', 'Nueve', 'Trece'].map((n) => contact(n)));
  const cTest = await contact('test ');
  const cAd = await contact('Anuncio de prueba', true);

  const o1 = await opp(c1, bog(11, 1), 'paid', 'won');
  const o2 = await opp(c2, bog(10, 27), 'paid', 'won'); // October cohort
  const o3 = await opp(c5, bog(11, 3), 'booked', 'lost');
  const o4 = await opp(c6, bog(11, 4), 'booked');
  const o5 = await opp(c7, bog(11, 15), 'booked');
  const o6 = await opp(c9, bog(11, 18), 'booked');
  const o7 = await opp(cAd, bog(11, 2), 'paid', 'won'); // test ad → excluded
  const o9 = await opp(c13, bog(11, 6), 'attended', 'won'); // has a payment but is not in Pagó

  // #1 bot, attended, paid 50k + 10k product; a 2nd visit (#12) of the same sale paid 45k after a VOIDED 77k.
  await pay(await appt({ start: bog(11, 5), created: bog(11, 2), origin: 'n8n', status: 'completed', contact: c1, opp: o1 }), 50000, 10000);
  const a12 = await appt({ start: bog(11, 13), created: bog(11, 10), origin: 'n8n', status: 'completed', contact: c1, opp: o1, service: s.serviceBeard, staff: s.staffB });
  await pay(a12, 77000, 0, true);
  await pay(a12, 45000);
  // #2 page, attended Nov 6, booked in October by an October sale: paid 40k.
  await pay(await appt({ start: bog(11, 6), created: bog(10, 28), origin: 'public', status: 'completed', contact: c2, opp: o2 }), 40000);
  // #3 agenda, no sale: paid 30k. #4 walk-in, no contact: paid 20k.
  await pay(await appt({ start: bog(11, 7), created: bog(11, 7, 8), origin: 'internal', status: 'completed', contact: c3, staff: s.staffB }), 30000);
  await pay(await appt({ start: bog(11, 8), created: bog(11, 8, 8), origin: 'walk_in', status: 'completed', contact: null }), 20000);
  // #5 no-show; #6 past and nobody closed it (sin cerrar, 70k list); #7 upcoming (60k list); #8 cancelled.
  await appt({ start: bog(11, 9), created: bog(11, 6), origin: 'n8n', status: 'no_show', contact: c5, opp: o3 });
  await appt({ start: bog(11, 10), created: bog(11, 7), origin: 'public', status: 'scheduled', contact: c6, opp: o4, price: 70000 });
  await appt({ start: bog(11, 25), created: bog(11, 15), origin: 'n8n', status: 'confirmed', contact: c7, opp: o5, price: 60000, service: s.serviceColor });
  await appt({ start: bog(11, 12), created: bog(11, 5), origin: 'n8n', status: 'cancelled', contact: c7 });
  // #9 booked by the page in November for December (55k list).
  await appt({ start: bog(12, 3), created: bog(11, 18), origin: 'public', status: 'scheduled', contact: c9, opp: o6, price: 55000 });
  // #10 a «TEST» contact (any spacing/case) and #11 a test-ad sale: excluded everywhere.
  await pay(await appt({ start: bog(11, 11), created: bog(11, 1), origin: 'internal', status: 'completed', contact: cTest }), 99000);
  await pay(await appt({ start: bog(11, 12, 15), created: bog(11, 2), origin: 'n8n', status: 'completed', contact: cAd, opp: o7 }), 88000);
  // #13 agenda visit of a November sale that is still in Asistió although it has a payment: 25k.
  await pay(await appt({ start: bog(11, 14), created: bog(11, 6), origin: 'internal', status: 'completed', contact: c13, opp: o9 }), 25000);
  // #14 bot, attended in October BEFORE the payment-tracking start (23 Oct): no charge possible (35k list).
  await appt({ start: bog(10, 20), created: bog(10, 15), origin: 'n8n', status: 'completed', contact: c3, price: 35000 });
});

const FIELDS: Array<keyof OutcomeRow> = ['booked', 'attended', 'no_show', 'unclosed', 'upcoming', 'cancelled', 'with_cancelled', 'unclosed_list_price', 'upcoming_list_price', 'collected_total', 'collected_services', 'collected_products', 'paid_visits', 'attended_untracked', 'attended_untracked_list_price'];
const pickFields = (r: OutcomeRow) => Object.fromEntries(FIELDS.map((k) => [k, r[k]]));

test('November by appointment date: the five states and cobrado, with exact values', async () => {
  const t = await appointmentTotals(s.tenantId, s.clientId, NOV, NOW, { basis: 'start' });
  assert.deepEqual(
    { booked: t.booked, attended: t.attended, no_show: t.no_show, unclosed: t.unclosed, upcoming: t.upcoming, cancelled: t.cancelled },
    { booked: 9, attended: 6, no_show: 1, unclosed: 1, upcoming: 1, cancelled: 1 },
  );
  assert.equal(t.booked, t.attended + t.no_show + t.unclosed + t.upcoming, 'citas = atendidas + no llegaron + sin cerrar + próximas');
  assert.equal(t.unclosed_list_price, 70000, 'sin cerrar keeps its list price apart');
  assert.equal(t.upcoming_list_price, 60000);
  assert.deepEqual(
    { total: t.collected_total, services: t.collected_services, products: t.collected_products, paid: t.paid_visits },
    { total: 220000, services: 210000, products: 10000, paid: 6 },
    'voided 77k, TEST 99k and the test-ad 88k never count',
  );
});

test('cobrado = Σ non-voided payments of the universe (independent query)', async () => {
  const t = await appointmentTotals(s.tenantId, s.clientId, NOV, NOW, { basis: 'start' });
  const ind = await one<{ total: string }>(
    `SELECT COALESCE(SUM(p.total), 0)::text AS total
       FROM payments p JOIN appointments a ON a.id = p.appointment_id
       LEFT JOIN contacts c ON c.id = a.contact_id
      WHERE p.tenant_id = $1 AND p.voided_at IS NULL AND a.start_at >= $2 AND a.start_at < $3
        AND (c.name IS NULL OR lower(trim(c.name)) <> 'test') AND c.name IS DISTINCT FROM 'Anuncio de prueba'`,
    [s.tenantId, NOV.fromIso, NOV.toIso],
  );
  assert.equal(t.collected_total, Number(ind.total));
  assert.equal(t.collected_services + t.collected_products, t.collected_total, 'services + products = Σ payments.total (fully allocated)');
});

test('Σ by service = Σ by professional = Σ by source = Σ by day = total, every field', async () => {
  const total = await appointmentTotals(s.tenantId, s.clientId, NOV, NOW, { basis: 'start' });
  for (const groupBy of [['service'], ['staff'], ['origin'], ['day'], ['service', 'staff']] as const) {
    const rows = await appointmentOutcomes(s.tenantId, s.clientId, NOV, NOW, { basis: 'start', groupBy: [...groupBy], tz: TZ });
    assert.deepEqual(pickFields(sumOutcomes(rows)), pickFields(total), `by ${groupBy.join('×')}`);
    for (const r of rows) assert.equal(r.booked, r.attended + r.no_show + r.unclosed + r.upcoming, `row identity by ${groupBy.join('×')}`);
  }
});

test('the automation: by creation date (reservas + reservado para después) and by appointment date (cobrado)', async () => {
  const created = await appointmentTotals(s.tenantId, s.clientId, NOV, NOW, { basis: 'created', origins: AUTOMATION_ORIGINS });
  assert.equal(created.with_cancelled, 7, 'reservas creadas por automatización: #1 #5 #6 #7 #8 #9 #12 (cancelled included)');
  assert.equal(created.cancelled, 1);
  assert.equal(created.upcoming_list_price, 115000, 'reservado para después: #7 60k + #9 55k — never mixed with cobrado');
  assert.equal(created.unclosed, 1, '#6 is sin cerrar, not «para después»');
  const dated = await appointmentTotals(s.tenantId, s.clientId, NOV, NOW, { basis: 'start', origins: AUTOMATION_ORIGINS });
  assert.equal(dated.collected_total, 145000, 'valor generado: #1 60k + #2 40k + #12 45k');
  const oct = await appointmentTotals(s.tenantId, s.clientId, OCT, NOW, { basis: 'start', origins: AUTOMATION_ORIGINS });
  assert.deepEqual({ n: oct.attended_untracked, v: oct.attended_untracked_list_price, c: oct.collected_total }, { n: 1, v: 35000, c: 0 }, 'before payment tracking: list price, flagged «estimado»');
});

test('bridges close at 0, term by term (November and October)', async () => {
  const m = await moneyBridge(s.tenantId, s.clientId, NOV);
  assert.deepEqual(
    { byDate: m.byDate, noSale: m.noSale, otherCohort: m.otherCohort, cohortOutsideWindow: m.cohortOutsideWindow, cohortCollected: m.cohortCollected, cohortNotInPaid: m.cohortNotInPaid, pipelinePaid: m.pipelinePaid, team: m.team, automation: m.automation },
    { byDate: 220000, noSale: 50000, otherCohort: 40000, cohortOutsideWindow: 0, cohortCollected: 130000, cohortNotInPaid: 25000, pipelinePaid: 105000, team: 75000, automation: 145000 },
  );
  const c = await countBridge(s.tenantId, s.clientId, NOV);
  assert.deepEqual(c, { citas: 9, team: 3, automationCreatedOutside: 1, automationDatedOutside: 1, automationCancelled: 1, reservasCreadas: 7 });
  assert.deepEqual(bridgeResiduals(m, c), { ventasPipeline: 0, ventasValor: 0, citasReservas: 0 });

  // The bridge's ends are the screens' own numbers.
  const t = await appointmentTotals(s.tenantId, s.clientId, NOV, NOW, { basis: 'start' });
  assert.equal(m.byDateServices, t.collected_services, 'Ventas «cobrado en servicios»');
  assert.equal(m.byDateProducts, t.collected_products, 'Ventas «cobrado en productos»');
  const cm = await cohortMoney(s.tenantId, s.clientId, NOV);
  assert.equal(m.cohortCollected, cm.collected, 'Pipeline/Campañas «Cobrado de las ventas que entraron»');
  assert.equal(m.pipelinePaid, cm.collected_paid_stage);

  const mo = await moneyBridge(s.tenantId, s.clientId, OCT);
  assert.equal(mo.cohortOutsideWindow, 40000, 'the October sale was paid on a November visit');
  assert.deepEqual(bridgeResiduals(mo, await countBridge(s.tenantId, s.clientId, OCT)), { ventasPipeline: 0, ventasValor: 0, citasReservas: 0 });
});

test('cohort money: every stage, products included, test sales excluded', async () => {
  const c = await cohortMoney(s.tenantId, s.clientId, NOV);
  assert.deepEqual(c, { sales: 6, collected: 130000, collected_paid_stage: 105000 }, 'o1 o3 o4 o5 o6 o9 (o7 test, o2 October): 105k + 25k');
});
