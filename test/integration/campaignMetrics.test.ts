import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { resolve as resolvePath } from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, before, mock, test } from 'node:test';
import { query } from '../../src/db/client.js';
import { getOrCreateConversation } from '../../src/db/repositories/handoff.js';
import { getCohortFunnel } from '../../src/db/repositories/pipeline.js';
import { campaignCohorts, campaignSpendInWindow } from '../../src/db/repositories/campaignMetrics.js';
import { zonedPartsToUtc } from '../../src/scheduling/timezone.js';
import { cleanupTenant, closeDb, seedMember, seedScenario, seedWorkflow, type Scenario } from './fixtures.js';

/**
 * PHASE 4 §2 — campaign ROI on a FIXTURE, through the real repo + the page loaders (stubbed session,
 * real scope). Proves: cohort by OWN origin (not the contact's first touch), Bogotá month
 * boundaries, test data excluded, ventas = recorded payments only (a voided one never counts),
 * spend prorated by week share, CPL / CPP / ROAS, division by zero → null ("—"), "% sin respuesta"
 * vs "dejaron de responder", the instrumentation banner, and the money strip for a Setter.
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

const { loadCampaignComparison, loadCampaignResults } = await import('../../web/lib/campaignResultsData.js');

const TZ = 'America/Bogota';
/** A Bogotá wall-clock instant. */
const bog = (y: number, m: number, d: number, h = 12, min = 0) => zonedPartsToUtc(y, m, d, h, min, TZ);
const NOW = new Date('2026-11-11T15:00:00Z');
const OCT = { fromIso: bog(2026, 10, 1, 0).toISOString(), toIso: bog(2026, 11, 1, 0).toISOString() };

interface Fx extends Scenario {
  campA: string;
  campB: string;
  agency: string;
  owner: string;
  setter: string;
  staff: string;
}
let fx: Fx;
const tenants: string[] = [];
after(async () => {
  for (const t of tenants) await cleanupTenant(t);
  await closeDb();
});

const one = async <T>(sql: string, params: unknown[]): Promise<T> => (await query<T>(sql, params)).rows[0];

before(async () => {
  const s = await seedScenario({ enableCampaigns: true, enableScheduling: true });
  tenants.push(s.tenantId);
  const wf = `wf-${randomUUID()}`;
  await seedWorkflow(s.tenantId, s.clientId, wf);
  const campA = (await one<{ id: string }>(`INSERT INTO campaigns (tenant_id, client_id, name) VALUES ($1,$2,'Campaña A') RETURNING id`, [s.tenantId, s.clientId])).id;
  const campB = (await one<{ id: string }>(`INSERT INTO campaigns (tenant_id, client_id, name) VALUES ($1,$2,'Campaña B') RETURNING id`, [s.tenantId, s.clientId])).id;
  const mkAd = async (ext: string, campaign: string | null) =>
    (await one<{ id: string }>(`INSERT INTO ads (tenant_id, client_id, platform, source_type, external_id, campaign_id) VALUES ($1,$2,'meta','ad',$3,$4) RETURNING id`, [s.tenantId, s.clientId, ext, campaign])).id;
  const adA = await mkAd(`A-${randomUUID().slice(0, 8)}`, campA);
  const adB = await mkAd(`B-${randomUUID().slice(0, 8)}`, campB);
  const adNone = await mkAd(`N-${randomUUID().slice(0, 8)}`, null);
  const adTest = await mkAd(`TEST-${randomUUID().slice(0, 8)}`, campA);

  /** A contact + conversation + a touch on `ad` at `at`; returns ids. */
  const mkLead = async (name: string, ad: string, at: Date) => {
    const ct = (await one<{ id: string }>(`INSERT INTO contacts (tenant_id, client_id, channel, channel_user_id, name) VALUES ($1,$2,'test',$3,$4) RETURNING id`, [s.tenantId, s.clientId, `wa:${randomUUID().slice(0, 10)}`, name])).id;
    const conv = await getOrCreateConversation(s.tenantId, wf, `co-${randomUUID()}`);
    const msg = (await one<{ id: string }>(`INSERT INTO handoff_messages (tenant_id, conversation_id, sender, status, text, occurred_at, created_at) VALUES ($1,$2,'user','received','hola',$3,$3) RETURNING id`, [s.tenantId, conv.id, at])).id;
    const touch = (await one<{ id: string }>(`INSERT INTO attribution_touches (tenant_id, client_id, contact_id, conversation_id, message_id, ad_id, occurred_at) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`, [s.tenantId, s.clientId, ct, conv.id, msg, ad, at])).id;
    await query(`UPDATE contacts SET first_touch_id=$2 WHERE id=$1`, [ct, touch]);
    return { ct, conv: conv.id, touch };
  };
  const addTouch = async (lead: { ct: string; conv: string }, ad: string, at: Date) => {
    const msg = (await one<{ id: string }>(`INSERT INTO handoff_messages (tenant_id, conversation_id, sender, status, text, occurred_at, created_at) VALUES ($1,$2,'user','received','otra vez',$3,$3) RETURNING id`, [s.tenantId, lead.conv, at])).id;
    return (await one<{ id: string }>(`INSERT INTO attribution_touches (tenant_id, client_id, contact_id, conversation_id, message_id, ad_id, occurred_at) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`, [s.tenantId, s.clientId, lead.ct, lead.conv, msg, ad, at])).id;
  };
  const mkOpp = async (lead: { ct: string; conv: string }, originTouch: string | null, f: { lead: Date; q?: Date; b?: Date; a?: Date; p?: Date; status?: string; qualifiedBy?: string }) => {
    const status = f.status ?? 'open';
    return (await one<{ id: string }>(
      `INSERT INTO opportunities (tenant_id, client_id, contact_id, conversation_id, status, stage, lead_at, qualified_at, booked_at, attended_at, paid_at, origin_touch_id, qualified_by, closed_at, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$7) RETURNING id`,
      [s.tenantId, s.clientId, lead.ct, lead.conv, status, f.p ? 'paid' : f.a ? 'attended' : f.b ? 'booked' : f.q ? 'qualified' : 'lead',
        f.lead, f.q ?? null, f.b ?? null, f.a ?? null, f.p ?? null, originTouch, f.qualifiedBy ?? null, status === 'open' ? null : f.lead],
    )).id;
  };
  const mkAppt = async (opp: string, at: Date, status: string) =>
    (await one<{ id: string }>(
      `INSERT INTO appointments (tenant_id, client_id, site_id, staff_id, service_id, start_at, service_end_at, blocked_from, blocked_until, service_name_snapshot, duration_min_snapshot, price_snapshot, buffer_before_min_snapshot, buffer_after_min_snapshot, status, origin, created_by_type, opportunity_id)
       VALUES ($1,$2,$3,$4,$5,$6,$6::timestamptz + interval '1 hour',$6,$6::timestamptz + interval '1 hour','Haircut',60,'2000000',0,0,$7,'internal','system',$8) RETURNING id`,
      [s.tenantId, s.clientId, s.siteId, s.staffA, s.serviceHaircut, at, status, opp],
    )).id;

  // 1) A — paid. A recorded payment of 1.520.000 + an older VOIDED one of 999.999 (never counts).
  const l1 = await mkLead('Uno', adA, bog(2026, 10, 5));
  const o1 = await mkOpp(l1, l1.touch, { lead: bog(2026, 10, 5), q: bog(2026, 10, 5, 13), b: bog(2026, 10, 6), a: bog(2026, 10, 8), p: bog(2026, 10, 8, 14), status: 'won', qualifiedBy: 'bot' });
  const ap1 = await mkAppt(o1, bog(2026, 10, 8), 'completed');
  await query(`INSERT INTO payments (tenant_id, client_id, appointment_id, method_key, total, recorded_by, status, voided_at, voided_by, void_reason) VALUES ($1,$2,$3,'efectivo','999999','seed','voided',now(),'seed','error')`, [s.tenantId, s.clientId, ap1]);
  await query(`INSERT INTO payments (tenant_id, client_id, appointment_id, method_key, total, recorded_by) VALUES ($1,$2,$3,'efectivo','1520000','seed')`, [s.tenantId, s.clientId, ap1]);

  // 2) A — opened 31 Oct 21:00 Bogotá (= 1 Nov 02:00 UTC): OCTOBER. Qualified, the customer spoke last.
  const l2 = await mkLead('Dos', adA, bog(2026, 10, 31, 21));
  await mkOpp(l2, l2.touch, { lead: bog(2026, 10, 31, 21), q: bog(2026, 10, 31, 21, 30) });

  // 3) A — opened 1 Nov 01:00 Bogotá: NOVEMBER, outside October.
  const l3 = await mkLead('Tres', adA, bog(2026, 11, 1, 1));
  await mkOpp(l3, l3.touch, { lead: bog(2026, 11, 1, 1) });

  // 4) Contact first-touched by B, but THIS sale's own origin is A → counts for A. Attended, unpaid.
  const l4 = await mkLead('Cuatro', adB, bog(2026, 9, 1));
  const t4 = await addTouch(l4, adA, bog(2026, 10, 12));
  const o4 = await mkOpp(l4, t4, { lead: bog(2026, 10, 12), b: bog(2026, 10, 13), a: bog(2026, 10, 14), status: 'won' });
  await mkAppt(o4, bog(2026, 10, 14), 'completed');

  // 5) Contact first-touched by A, this sale's own origin B → counts for B. The BOT spoke last 3 days ago.
  const l5 = await mkLead('Cinco', adA, bog(2026, 9, 2));
  const t5 = await addTouch(l5, adB, bog(2026, 10, 20));
  await mkOpp(l5, t5, { lead: bog(2026, 10, 20) });
  await query(`INSERT INTO handoff_messages (tenant_id, conversation_id, sender, status, text, occurred_at, created_at) VALUES ($1,$2,'bot','sent','¿Te agendo?',$3,$3)`, [s.tenantId, l5.conv, new Date(Date.now() - 3 * 86400000)]);

  // 6) A TEST ad on campaign A, and 7) a contact literally named "TEST" on A — both excluded.
  const l6 = await mkLead('Seis', adTest, bog(2026, 10, 9));
  await mkOpp(l6, l6.touch, { lead: bog(2026, 10, 9) });
  const l7 = await mkLead('TEST', adA, bog(2026, 10, 9));
  await mkOpp(l7, l7.touch, { lead: bog(2026, 10, 9) });

  // 8) An ad with no campaign → the "Anuncios sin campaña" row.
  const l8 = await mkLead('Ocho', adNone, bog(2026, 10, 15));
  await mkOpp(l8, l8.touch, { lead: bog(2026, 10, 15) });

  // Spend on A: 28 sep week (4/7 in Oct) 700.000 → 400.000; 12 oct week 300.000; 26 oct week (6/7)
  // 70.000 → 60.000; 2 nov week 500.000 → 0; a DELETED 5 oct entry never counts. Total Oct = 760.000.
  const spend = async (camp: string, week: string, amount: string, deleted = false) =>
    query(`INSERT INTO campaign_spend_entries (tenant_id, client_id, campaign_id, week_start, amount, created_by, deleted_at, deleted_by) VALUES ($1,$2,$3,$4,$5,'seed',$6,$7)`,
      [s.tenantId, s.clientId, camp, week, amount, deleted ? new Date() : null, deleted ? 'seed' : null]);
  await spend(campA, '2026-09-28', '700000');
  await spend(campA, '2026-10-12', '300000');
  await spend(campA, '2026-10-26', '70000');
  await spend(campA, '2026-11-02', '500000');
  await spend(campA, '2026-10-05', '999999', true);

  // Instrumentation: attribution 17 oct, payments 23 oct (bot qualification = opp 1, 5 oct).
  await query(`INSERT INTO attribution_settings (tenant_id, client_id, tracking_started_at) VALUES ($1,$2,$3) ON CONFLICT (tenant_id, client_id) DO UPDATE SET tracking_started_at = EXCLUDED.tracking_started_at`, [s.tenantId, s.clientId, bog(2026, 10, 17, 9)]);
  await query(`INSERT INTO payment_settings (tenant_id, client_id, payments_tracking_started_at) VALUES ($1,$2,$3) ON CONFLICT (tenant_id, client_id) DO UPDATE SET payments_tracking_started_at = EXCLUDED.payments_tracking_started_at`, [s.tenantId, s.clientId, bog(2026, 10, 23, 10)]);

  const agency = await seedMember(s.tenantId, { role: 'owner' });
  const owner = await seedMember(s.tenantId, { role: 'member', clientId: s.clientId, clientRole: 'owner' });
  const setter = await seedMember(s.tenantId, { role: 'member', clientId: s.clientId, clientRole: 'setter' });
  const staff = randomUUID();
  await query(`INSERT INTO "user" (id, name, email, "emailVerified") VALUES ($1,'Staff',$2,true)`, [staff, `${staff.slice(0, 8)}@test.local`]);
  await query(`INSERT INTO tenant_members (tenant_id, user_id, role, member_client_id, client_role, scheduling_site_id, scheduling_staff_id) VALUES ($1,$2,'member',$3,'staff',$4,$5)`, [s.tenantId, staff, s.clientId, s.siteId, s.staffA]);
  fx = { ...s, campA, campB, agency, owner, setter, staff };
});

test('§2 cohort by OWN origin + Bogotá month + test exclusion; parity with the pipeline strip', async () => {
  const rows = await campaignCohorts(fx.tenantId, fx.clientId, OCT);
  const a = rows.find((r) => r.campaign_id === fx.campA)!;
  const b = rows.find((r) => r.campaign_id === fx.campB)!;
  const none = rows.find((r) => r.campaign_id === null)!;
  assert.deepEqual(
    { leads: a.leads, q: a.reached_qualified, b: a.reached_booked, at: a.reached_attended, p: a.reached_paid },
    { leads: 3, q: 3, b: 2, at: 2, p: 1 },
    'A = opps 1, 2 (31 Oct 21:00 Bogotá) and 4 (own origin A); not 3 (November), 6 (test ad), 7 (TEST contact)',
  );
  assert.equal(b.leads, 1, 'B = opp 5 (own origin B, though first-touched by A)');
  assert.equal(none.leads, 1);
  assert.equal(a.ventas, '1520000.00', 'ventas = the RECORDED payment only (the voided 999.999 is ignored)');
  assert.equal(b.ventas, '0');
  assert.equal(a.sin_respuesta, 1, 'opp 2: not booked, the customer spoke last');
  assert.equal(a.dejaron_de_responder, 0);
  assert.equal(b.dejaron_de_responder, 1, 'opp 5: not booked, the bot spoke last 3 days ago');
  assert.equal(b.sin_respuesta, 0);

  // Same rule as the pipeline strip: identical reached-counts for the campaign facet.
  const strip = await getCohortFunnel(fx.tenantId, fx.clientId, { campaignId: fx.campA }, OCT.fromIso, OCT.toIso);
  assert.deepEqual(
    [strip.cohort, strip.reached_qualified, strip.reached_booked, strip.reached_attended, strip.reached_paid],
    [a.leads, a.reached_qualified, a.reached_booked, a.reached_attended, a.reached_paid],
  );
});

test('§2 spend prorated by Monday–Sunday week share; deleted entries never count', async () => {
  const total = await campaignSpendInWindow(fx.tenantId, fx.clientId, TZ, OCT);
  assert.deepEqual(total.map((r) => [r.campaign_id, r.in_window]), [[fx.campA, '760000.00']]);
  const weeks = await campaignSpendInWindow(fx.tenantId, fx.clientId, TZ, OCT, { campaignId: fx.campA, byWeek: true });
  assert.deepEqual(weeks.map((r) => [r.week, r.amount, r.in_window]), [
    ['2026-09-28', '700000.00', '400000.00'],
    ['2026-10-12', '300000.00', '300000.00'],
    ['2026-10-26', '70000.00', '60000.00'],
  ]);
});

test('§2 loader (owner): ROI math, "—" on division by zero, weekly table, banner', async () => {
  asUser(fx.owner);
  const cmp = await loadCampaignComparison(fx.clientId, { period: '2026-10' }, NOW);
  assert.ok(cmp.ok);
  if (!cmp.ok) return;
  assert.equal(cmp.canMoney, true);
  const a = cmp.rows.find((r) => r.id === fx.campA)!.m;
  assert.deepEqual(a.money, { spend: 760000, ventas: 1520000, costPerLead: 760000 / 3, costPerPaid: 760000, roas: 2 });
  const b = cmp.rows.find((r) => r.id === fx.campB)!.m;
  assert.deepEqual(b.money, { spend: 0, ventas: 0, costPerLead: null, costPerPaid: null, roas: null }, 'no spend / no payers → null, shown as —');
  assert.ok(cmp.rows.some((r) => r.id === null && r.m.leads === 1), 'ads without campaign get their own row');
  assert.equal(cmp.total.leads, 5);
  assert.equal(cmp.total.money?.roas, 2, 'the total ratio is recomputed from sums');
  assert.equal(cmp.dataQuality?.title, 'Datos incompletos antes del 23 oct');
  assert.equal(cmp.dataQuality?.items.length, 3, 'attribution (17 oct), bot qualification (5 oct) and payments (23 oct) all start inside October');

  // data-2 / D2: default period = the CURRENT calendar month (November, seen on 11 Nov), compared
  // with the previous one — whose total is exactly October's.
  const def = await loadCampaignComparison(fx.clientId, {}, NOW);
  assert.ok(def.ok && def.period.key === 'this_month' && def.period.fromIso === OCT.toIso);
  assert.equal(def.ok && def.compare?.label, 'Oct 2026');
  assert.equal(def.ok && def.compare?.total.leads, cmp.total.leads, 'the comparison is the October cohort');
  assert.equal(def.ok && def.compare?.total.money?.roas, cmp.total.money?.roas);

  // A period that starts after the instrumentation was complete has no banner.
  const late = await loadCampaignComparison(fx.clientId, { period: 'custom', from: '2026-10-23', to: '2026-10-31' }, NOW);
  assert.ok(late.ok);
  assert.equal(late.ok && late.dataQuality, null);

  const one = await loadCampaignResults(fx.clientId, fx.campA, { period: '2026-10' }, NOW);
  assert.ok(one.ok);
  if (!one.ok) return;
  assert.equal(one.total.money?.roas, 2);
  assert.deepEqual(one.weeks.map((w) => w.week), ['2026-10-26', '2026-10-19', '2026-10-12', '2026-10-05', '2026-09-28'], 'every Mon–Sun week touching October, newest first');
  const byWeek = new Map(one.weeks.map((w) => [w.week, w]));
  assert.equal(byWeek.get('2026-09-28')!.share, 0.57);
  assert.equal(byWeek.get('2026-09-28')!.m.money?.spend, 400000);
  assert.equal(byWeek.get('2026-10-05')!.m.leads, 1);
  assert.equal(byWeek.get('2026-10-05')!.m.money?.ventas, 1520000);
  assert.equal(byWeek.get('2026-10-26')!.m.leads, 1, 'the 31 Oct 21:00 lead sits in the week of 26 oct');
  assert.equal(byWeek.get('2026-10-19')!.m.money?.roas, null, 'a week with no spend → ROAS —');
});

test('§2/§4 permissions: setter gets counts and NO money anywhere; staff and cross-client refused', async () => {
  asUser(fx.setter);
  const cmp = await loadCampaignComparison(fx.clientId, { period: '2026-10' }, NOW);
  assert.ok(cmp.ok, 'a setter reads results (counts)');
  if (!cmp.ok) return;
  assert.equal(cmp.canMoney, false);
  assert.equal(cmp.rows.find((r) => r.id === fx.campA)!.m.leads, 3);
  const one = await loadCampaignResults(fx.clientId, fx.campA, { period: '2026-10' }, NOW);
  assert.ok(one.ok);
  const payload = JSON.stringify([cmp, one]);
  for (const k of ['"money"', '"spend"', '"ventas"', '"roas"', '1520000', '760000']) assert.ok(!payload.includes(k), `setter payload must not contain ${k}`);

  asUser(fx.staff);
  assert.equal((await loadCampaignComparison(fx.clientId, { period: '2026-10' }, NOW)).ok, false, 'staff: no campaigns access');
  assert.equal((await loadCampaignResults(fx.clientId, fx.campA, {}, NOW)).ok, false);

  asUser(fx.agency);
  assert.equal((await loadCampaignResults(fx.otherClientId, fx.campA, {}, NOW)).ok, false, "a campaign through another client's id is not found");
  const ag = await loadCampaignComparison(fx.clientId, { period: '2026-10' }, NOW);
  assert.ok(ag.ok && ag.canMoney, 'agency sees money');
});
