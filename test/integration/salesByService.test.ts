import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { resolve as resolvePath } from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, before, mock, test } from 'node:test';
import { query } from '../../src/db/client.js';
import { setClientModuleEnabled } from '../../src/db/repositories/clientModules.js';
import { zonedPartsToUtc } from '../../src/scheduling/timezone.js';
import { cleanupTenant, closeDb, seedContact, seedMember, seedProduct, seedScenario, type Scenario } from './fixtures.js';

/**
 * PHASE 4 §3 — «Qué se vende», through the real repo + the page loader (stubbed session, real scope).
 * Proves: appointments by start in the Bogotá month, cancelled never counted as a booking, no-shows,
 * cobrado = SERVICE lines of the RECORDED payment (a voided one never counts), ticket = cobrado ÷ paid,
 * products by product × seller, test contact excluded — and the matrix: money only for agency/Dueño,
 * Setter counts only, Staff only its own rows (no money), cross-client / module-off refused.
 */
let CURRENT: { id: string; email: string } | null = null;
mock.module('../../web/lib/session.ts', {
  namedExports: { getServerSession: async () => (CURRENT ? { user: { id: CURRENT.id, email: CURRENT.email }, session: {} } : null) },
});
const reqFromWeb = createRequire(pathToFileURL(resolvePath(process.cwd(), 'web/lib/access.ts')));
const urlOf = (spec: string) => pathToFileURL(reqFromWeb.resolve(spec)).href;
mock.module(urlOf('next/navigation'), { namedExports: { redirect: () => { throw new Error('redirect'); }, notFound: () => { throw new Error('notFound'); } } });
mock.module(urlOf('next/headers'), { namedExports: { headers: async () => new Headers(), cookies: async () => ({ get: () => undefined, getAll: () => [] }) } });
mock.module(urlOf('next/cache'), { namedExports: { revalidatePath: () => {}, revalidateTag: () => {} } });
const asUser = (id: string) => { CURRENT = { id, email: `${id.slice(0, 8)}@test.local` }; };

const { loadSalesView } = await import('../../web/lib/salesData.js');

const TZ = 'America/Bogota';
const bog = (m: number, d: number, h: number) => zonedPartsToUtc(2026, m, d, h, 0, TZ);
const NOW = new Date('2026-11-11T15:00:00Z');
const OCT = { period: '2026-10' };

let fx: Scenario & { agency: string; owner: string; setter: string; staffAna: string };
const tenants: string[] = [];
after(async () => {
  for (const t of tenants) await cleanupTenant(t);
  await closeDb();
});
const one = async <T>(sql: string, params: unknown[]): Promise<T> => (await query<T>(sql, params)).rows[0];

before(async () => {
  const s = await seedScenario({ enableScheduling: true, enableCatalog: true });
  tenants.push(s.tenantId);
  const product = await seedProduct(s.tenantId, s.clientId, { name: 'Cera', price: 15000 });
  const testContact = await seedContact(s.tenantId, s.clientId, { name: 'TEST' });
  const contact = await seedContact(s.tenantId, s.clientId, { name: 'Cliente' });

  const appt = async (staff: string, service: string, at: Date, status: string, contactId: string | null = contact) =>
    (await one<{ id: string }>(
      `INSERT INTO appointments (tenant_id, client_id, site_id, staff_id, service_id, contact_id, start_at, service_end_at, blocked_from, blocked_until, service_name_snapshot, duration_min_snapshot, price_snapshot, buffer_before_min_snapshot, buffer_after_min_snapshot, status, origin, created_by_type)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$7::timestamptz + interval '30 minutes',$7,$7::timestamptz + interval '30 minutes','snap',30,'50000',0,0,$8,'internal','system') RETURNING id`,
      [s.tenantId, s.clientId, s.siteId, staff, service, contactId, at, status],
    )).id;
  const pay = async (apptId: string, lines: Array<{ kind: 'service' | 'product'; total: number; qty?: number; staff: string; service?: string; product?: string }>, voided = false) => {
    const total = lines.reduce((t, l) => t + l.total, 0);
    const p = (await one<{ id: string }>(
      `INSERT INTO payments (tenant_id, client_id, appointment_id, method_key, total, recorded_by, status, voided_at, voided_by, void_reason)
       VALUES ($1,$2,$3,'efectivo',$4,'seed',$5,$6,$7,$8) RETURNING id`,
      [s.tenantId, s.clientId, apptId, total, voided ? 'voided' : 'recorded', voided ? new Date() : null, voided ? 'seed' : null, voided ? 'error' : null],
    )).id;
    for (const l of lines) {
      const qty = l.qty ?? 1;
      await query(
        `INSERT INTO payment_lines (tenant_id, client_id, payment_id, kind, service_id, product_id, staff_id, description, quantity, unit_list_price, unit_charged, line_total)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$10,$11)`,
        [s.tenantId, s.clientId, p, l.kind, l.service ?? null, l.product ?? null, l.staff, l.kind === 'service' ? 'Haircut' : 'Cera', qty, l.total / qty, l.total],
      );
    }
  };
  const H = s.serviceHaircut;
  // Ana (staffA) — Haircut ×: paid 50.000 + 2 Cera (30.000); paid 40.000 after a VOIDED 99.999; a no-show;
  // a CANCELLED one (not a booking); 31 Oct 21:00 Bogotá paid 60.000 (October); 1 Nov 01:00 (November).
  const a1 = await appt(s.staffA, H, bog(10, 5, 10), 'completed');
  await pay(a1, [{ kind: 'service', total: 50000, staff: s.staffA, service: H }, { kind: 'product', total: 30000, qty: 2, staff: s.staffA, product }]);
  const a2 = await appt(s.staffA, H, bog(10, 6, 10), 'completed');
  await pay(a2, [{ kind: 'service', total: 99999, staff: s.staffA, service: H }], true);
  await pay(a2, [{ kind: 'service', total: 40000, staff: s.staffA, service: H }]);
  await appt(s.staffA, H, bog(10, 7, 10), 'no_show');
  await appt(s.staffA, H, bog(10, 8, 10), 'cancelled');
  const a5 = await appt(s.staffA, H, bog(10, 31, 21), 'completed');
  await pay(a5, [{ kind: 'service', total: 60000, staff: s.staffA, service: H }]);
  await appt(s.staffA, H, bog(11, 1, 1), 'completed');
  // A TEST contact's appointment is excluded.
  const at = await appt(s.staffA, H, bog(10, 9, 10), 'completed', testContact);
  await pay(at, [{ kind: 'service', total: 777777, staff: s.staffA, service: H }]);
  // Beto (staffB) — Haircut paid 45.000 + 1 Cera (15.000) sold by Beto; Color booked, not attended.
  const b1 = await appt(s.staffB, H, bog(10, 10, 10), 'completed');
  await pay(b1, [{ kind: 'service', total: 45000, staff: s.staffB, service: H }, { kind: 'product', total: 15000, staff: s.staffB, product }]);
  await appt(s.staffB, s.serviceColor, bog(10, 12, 10), 'scheduled');

  const agency = await seedMember(s.tenantId, { role: 'owner' });
  const owner = await seedMember(s.tenantId, { role: 'member', clientId: s.clientId, clientRole: 'owner' });
  const setter = await seedMember(s.tenantId, { role: 'member', clientId: s.clientId, clientRole: 'setter' });
  const staffAna = randomUUID();
  await query(`INSERT INTO "user" (id, name, email, "emailVerified") VALUES ($1,'Ana login',$2,true)`, [staffAna, `${staffAna.slice(0, 8)}@test.local`]);
  await query(`INSERT INTO tenant_members (tenant_id, user_id, role, member_client_id, client_role, scheduling_site_id, scheduling_staff_id) VALUES ($1,$2,'member',$3,'staff',$4,$5)`, [s.tenantId, staffAna, s.clientId, s.siteId, s.staffA]);
  fx = { ...s, agency, owner, setter, staffAna };
});

test('§3 per service: bookings / attended / no-shows / cobrado / ticket (owner)', async () => {
  asUser(fx.owner);
  const v = await loadSalesView(fx.clientId, OCT, NOW);
  assert.ok(v.ok);
  if (!v.ok) return;
  assert.equal(v.canMoney, true);
  const hc = v.services.find((r) => r.serviceId === fx.serviceHaircut)!;
  assert.deepEqual(
    { bookings: hc.bookings, attended: hc.attended, noShows: hc.noShows, paid: hc.paid, money: hc.money },
    { bookings: 5, attended: 4, noShows: 1, paid: 4, money: { cobrado: 195000, ticket: 48750 } },
    'Ana 4 (cancelled + November + TEST excluded) + Beto 1; voided 99.999 and TEST 777.777 never count',
  );
  const color = v.services.find((r) => r.serviceId === fx.serviceColor)!;
  assert.deepEqual({ b: color.bookings, a: color.attended, money: color.money }, { b: 1, a: 0, money: { cobrado: 0, ticket: null } }, 'no paid visits → ticket —');
  assert.deepEqual(v.servicesTotal.money, { cobrado: 195000, ticket: 48750 });

  const ana = v.byProfessional.find((r) => r.staffId === fx.staffA && r.serviceId === fx.serviceHaircut)!;
  assert.deepEqual({ b: ana.bookings, a: ana.attended, n: ana.noShows, money: ana.money }, { b: 4, a: 3, n: 1, money: { cobrado: 150000, ticket: 50000 } });
  const beto = v.byProfessional.find((r) => r.staffId === fx.staffB && r.serviceId === fx.serviceHaircut)!;
  assert.deepEqual({ b: beto.bookings, money: beto.money }, { b: 1, money: { cobrado: 45000, ticket: 45000 } });

  const products = v.products.map((p) => ({ seller: p.sellerId, q: p.quantity, s: p.sales, c: p.money?.cobrado })).sort((a, b) => b.q - a.q);
  assert.deepEqual(products, [{ seller: fx.staffA, q: 2, s: 1, c: 30000 }, { seller: fx.staffB, q: 1, s: 1, c: 15000 }]);

  // The professional filter narrows every table.
  const onlyBeto = await loadSalesView(fx.clientId, { ...OCT, pro: fx.staffB }, NOW);
  assert.ok(onlyBeto.ok);
  assert.deepEqual(onlyBeto.ok && onlyBeto.byProfessional.map((r) => r.staffId).filter((x, i, a) => a.indexOf(x) === i), [fx.staffB]);
  assert.equal(onlyBeto.ok && onlyBeto.products.length, 1);

  // Default = the last closed month.
  const def = await loadSalesView(fx.clientId, {}, NOW);
  assert.ok(def.ok && def.period.key === '2026-10');
});

test('§3/§4 matrix: agency money; setter counts only; staff only its own rows, no money; isolation', async () => {
  asUser(fx.agency);
  const ag = await loadSalesView(fx.clientId, OCT, NOW);
  assert.ok(ag.ok && ag.canMoney);

  asUser(fx.setter);
  const st = await loadSalesView(fx.clientId, OCT, NOW);
  assert.ok(st.ok, 'a setter sees what sells (counts)');
  if (!st.ok) return;
  assert.equal(st.canMoney, false);
  assert.equal(st.services.find((r) => r.serviceId === fx.serviceHaircut)!.bookings, 5);
  const sp = JSON.stringify(st);
  for (const k of ['"money"', '"cobrado"', '"ticket"', '195000', '150000']) assert.ok(!sp.includes(k), `setter payload must not contain ${k}`);

  asUser(fx.staffAna);
  const me = await loadSalesView(fx.clientId, { ...OCT, pro: fx.staffB }, NOW); // a forged filter is ignored
  assert.ok(me.ok);
  if (!me.ok) return;
  assert.equal(me.isStaff, true);
  assert.equal(me.canMoney, false);
  assert.deepEqual(me.professionals.map((p) => p.id), [fx.staffA], 'no other professional is named');
  assert.equal(me.selectedPro, fx.staffA);
  assert.ok(me.byProfessional.every((r) => r.staffId === fx.staffA));
  assert.equal(me.services.find((r) => r.serviceId === fx.serviceHaircut)!.bookings, 4, 'only her own appointments');
  assert.equal(me.services.some((r) => r.serviceId === fx.serviceColor), false, "Beto's Color is not hers");
  assert.ok(me.products.every((p) => p.sellerId === fx.staffA));
  const mp = JSON.stringify(me);
  for (const k of ['"money"', 'Beto', fx.staffB]) assert.ok(!mp.includes(k), `staff payload must not contain ${k}`);

  // Cross-client and module-off are refused.
  asUser(fx.owner);
  assert.equal((await loadSalesView(fx.otherClientId, OCT, NOW)).ok, false, 'owner of A cannot read B');
  await setClientModuleEnabled({ tenantId: fx.tenantId, clientId: fx.clientId, moduleKey: 'scheduling', enabled: false });
  try {
    assert.equal((await loadSalesView(fx.clientId, OCT, NOW)).ok, false, 'scheduling module off → refused');
  } finally {
    await setClientModuleEnabled({ tenantId: fx.tenantId, clientId: fx.clientId, moduleKey: 'scheduling', enabled: true });
  }
});
