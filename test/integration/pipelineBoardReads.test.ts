import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { query } from '../../src/db/client.js';
import { cleanupTenant, closeDb, seedContact, seedScenario, seedWorkflow } from './fixtures.js';
import { getOrCreateConversation } from '../../src/db/repositories/handoff.js';
import {
  SIN_RESPUESTA_HOURS,
  readPipelinePage,
  getCohortFunnel,
  getInboxContactPipeline,
  listAwaitingBusinessReply,
  listBoardOpportunities,
  listContactOpportunities,
  listNeedsFollowup,
} from '../../src/db/repositories/pipeline.js';

/**
 * PL-2 §8 — the board / queue / inbox / contact READS. Test-ad origins are excluded by default; the
 * awaiting-reply queue lists exactly the opportunities whose customer spoke last; isolation holds.
 */
const tenants: string[] = [];
const users: string[] = [];
after(async () => {
  for (const t of tenants) await cleanupTenant(t);
  if (users.length) await query(`DELETE FROM "user" WHERE id = ANY($1::text[])`, [users]);
  await closeDb();
});
const one = async <T>(sql: string, p: unknown[]): Promise<T> => (await query<T>(sql, p)).rows[0];

async function fixture() {
  const s = await seedScenario({ enableCrm: true, enableCampaigns: true });
  tenants.push(s.tenantId);
  const wfRef = `wf-${randomUUID().slice(0, 8)}`;
  await seedWorkflow(s.tenantId, s.clientId, wfRef);
  return { ...s, wfRef };
}
type F = Awaited<ReturnType<typeof fixture>>;

const mkContact = (s: F) => seedContact(s.tenantId, s.clientId, { channelUserId: `wa:${randomUUID().slice(0, 8)}` });
async function mkAd(s: F, opts: { test?: boolean; name?: string; campaignId?: string | null } = {}): Promise<string> {
  const r = await one<{ id: string }>(
    `INSERT INTO ads (tenant_id, client_id, platform, source_type, external_id, name, campaign_id) VALUES ($1,$2,'meta','ad',$3,$4,$5) RETURNING id`,
    [s.tenantId, s.clientId, opts.test ? `TEST-${randomUUID().slice(0, 8)}` : `ext-${randomUUID().slice(0, 8)}`, opts.name ?? null, opts.campaignId ?? null],
  );
  return r.id;
}
async function mkConv(s: F, contactId: string): Promise<string> {
  const c = await getOrCreateConversation(s.tenantId, s.wfRef, `co-${randomUUID()}`);
  await query(`UPDATE conversations SET contact_id = $2 WHERE id = $1`, [c.id, contactId]);
  return c.id;
}
async function mkMsg(s: F, conv: string, sender: 'user' | 'bot', agoHours: number): Promise<string> {
  const r = await one<{ id: string }>(
    `INSERT INTO handoff_messages (tenant_id, conversation_id, sender, status, text, content_type, occurred_at, created_at)
       VALUES ($1,$2,$3,$4,'m','text', now() - make_interval(hours => $5::int), now() - make_interval(hours => $5::int)) RETURNING id`,
    [s.tenantId, conv, sender, sender === 'user' ? 'received' : 'sent', agoHours],
  );
  return r.id;
}
/** Give a contact an ad ORIGIN: a touch on `adId`, set as first_touch + origin_kind=meta_ad. */
async function setAdOrigin(s: F, contactId: string, conv: string, adId: string): Promise<void> {
  const msg = await mkMsg(s, conv, 'user', 72);
  const t = await one<{ id: string }>(
    `INSERT INTO attribution_touches (tenant_id, client_id, contact_id, conversation_id, message_id, ad_id, occurred_at)
       VALUES ($1,$2,$3,$4,$5,$6, now() - interval '72 hours') RETURNING id`,
    [s.tenantId, s.clientId, contactId, conv, msg, adId],
  );
  await query(`UPDATE contacts SET origin_kind='meta_ad', first_touch_id=$1 WHERE id=$2`, [t.id, contactId]);
}
/** A later touch on `adId` for the same contact — NOT set as first_touch. Returns the touch id. */
async function addTouch(s: F, contactId: string, conv: string, adId: string): Promise<string> {
  const msg = await mkMsg(s, conv, 'user', 24);
  const t = await one<{ id: string }>(
    `INSERT INTO attribution_touches (tenant_id, client_id, contact_id, conversation_id, message_id, ad_id, occurred_at)
       VALUES ($1,$2,$3,$4,$5,$6, now() - interval '24 hours') RETURNING id`,
    [s.tenantId, s.clientId, contactId, conv, msg, adId],
  );
  return t.id;
}
async function seedOpp(s: F, o: { contactId: string; conv?: string | null; stage?: string; status?: string }): Promise<string> {
  const r = await one<{ id: string }>(
    `INSERT INTO opportunities (tenant_id, client_id, contact_id, conversation_id, status, stage, lead_at, booked_at)
       VALUES ($1,$2,$3,$4,$5,$6, now(), CASE WHEN $6 IN ('booked','attended') THEN now() ELSE NULL END) RETURNING id`,
    [s.tenantId, s.clientId, o.contactId, o.conv ?? null, o.status ?? 'open', o.stage ?? 'lead'],
  );
  return r.id;
}

test('listBoardOpportunities: excludes test-ad origins by default; honors origin + campaign filters', async () => {
  const s = await fixture();
  const camp = await one<{ id: string }>(`INSERT INTO campaigns (tenant_id, client_id, name) VALUES ($1,$2,'Camp') RETURNING id`, [s.tenantId, s.clientId]);
  const realAd = await mkAd(s, { name: 'Real', campaignId: camp.id });
  const testAd = await mkAd(s, { test: true });

  const a = await mkContact(s); await setAdOrigin(s, a, await mkConv(s, a), realAd); await seedOpp(s, { contactId: a, stage: 'lead' });
  const b = await mkContact(s); await setAdOrigin(s, b, await mkConv(s, b), testAd); await seedOpp(s, { contactId: b, stage: 'lead' });
  const d = await mkContact(s); await seedOpp(s, { contactId: d, stage: 'booked' }); // organic

  const idsOf = (rows: Array<{ contact_id: string }>) => rows.map((r) => r.contact_id).sort();
  const def = await listBoardOpportunities(s.tenantId, s.clientId);
  assert.deepEqual(idsOf(def), [a, d].sort(), 'test-ad origin (b) excluded by default');
  const withTest = await listBoardOpportunities(s.tenantId, s.clientId, { includeTest: true });
  assert.deepEqual(idsOf(withTest), [a, b, d].sort(), 'includeTest brings back the test-ad origin');
  const byOrigin = await listBoardOpportunities(s.tenantId, s.clientId, { originKinds: ['meta_ad', 'meta_post'] });
  assert.deepEqual(idsOf(byOrigin), [a].sort(), 'origin filter = the ad contact (b still excluded as test)');
  const byCampaign = await listBoardOpportunities(s.tenantId, s.clientId, { campaignId: camp.id });
  assert.deepEqual(idsOf(byCampaign), [a].sort());
  const lost = await listBoardOpportunities(s.tenantId, s.clientId, { status: 'lost' });
  assert.equal(lost.length, 0);
});

test('B-03: a sale is attributed by its OWN origin touch, not the contact first touch', async () => {
  const s = await fixture();
  const campA = await one<{ id: string }>(`INSERT INTO campaigns (tenant_id, client_id, name) VALUES ($1,$2,'Camp A') RETURNING id`, [s.tenantId, s.clientId]);
  const campB = await one<{ id: string }>(`INSERT INTO campaigns (tenant_id, client_id, name) VALUES ($1,$2,'Camp B') RETURNING id`, [s.tenantId, s.clientId]);
  const adA = await mkAd(s, { name: 'Ad A', campaignId: campA.id });
  const adB = await mkAd(s, { name: 'Ad B', campaignId: campB.id });

  // Returning customer: first touch was ad A; the NEW sale came from ad B.
  const c = await mkContact(s);
  const conv = await mkConv(s, c);
  await setAdOrigin(s, c, conv, adA); // contact.first_touch_id → ad A
  const touchB = await addTouch(s, c, conv, adB);
  const opp = await seedOpp(s, { contactId: c, conv, stage: 'booked' });
  await query(`UPDATE opportunities SET origin_touch_id=$1 WHERE id=$2`, [touchB, opp]);

  const ids = (rows: Array<{ contact_id: string }>) => rows.map((r) => r.contact_id);
  // The sale counts for ad B (its own origin) — NOT ad A (merely the contact's first touch).
  assert.deepEqual(ids(await listBoardOpportunities(s.tenantId, s.clientId, { adId: adB })), [c], 'ad B (sale origin) matches');
  assert.deepEqual(ids(await listBoardOpportunities(s.tenantId, s.clientId, { adId: adA })), [], 'ad A (contact first touch only) does not');
  assert.deepEqual(ids(await listBoardOpportunities(s.tenantId, s.clientId, { campaignId: campB.id })), [c], 'campaign B matches');
  assert.deepEqual(ids(await listBoardOpportunities(s.tenantId, s.clientId, { campaignId: campA.id })), [], 'campaign A does not');

  const compactB = await readPipelinePage(s.tenantId, s.clientId, { adId: adB, campaignId: campB.id });
  assert.equal(compactB.summary.total, 1);
  assert.deepEqual(ids(compactB.rows), [c]);
  assert.equal((await readPipelinePage(s.tenantId, s.clientId, { adId: adA })).summary.total, 0);

  // The board card shows the SALE's own ad + campaign + a coherent meta_ad origin.
  const [card] = await listBoardOpportunities(s.tenantId, s.clientId);
  assert.equal(card.ad_name, 'Ad B');
  assert.equal(card.campaign_name, 'Camp B');
  assert.equal(card.origin_kind, 'meta_ad');

  // The cohort funnel attributes the same way.
  assert.equal((await getCohortFunnel(s.tenantId, s.clientId, { adId: adB })).cohort, 1, 'cohort counts the sale under ad B');
  assert.equal((await getCohortFunnel(s.tenantId, s.clientId, { adId: adA })).cohort, 0, 'not under ad A');

  // Fallback (reported by QB5): a sale with NO own origin uses the contact's first touch, as before.
  const c2 = await mkContact(s);
  const conv2 = await mkConv(s, c2);
  await setAdOrigin(s, c2, conv2, adA); // first touch ad A, sale has no origin_touch_id
  await seedOpp(s, { contactId: c2, conv: conv2, stage: 'lead' });
  assert.deepEqual(ids(await listBoardOpportunities(s.tenantId, s.clientId, { adId: adA })), [c2], 'no-own-origin sale falls back to the contact first touch (ad A)');
});

test('listAwaitingBusinessReply: exactly the open lead/qualified sales whose customer spoke last', async () => {
  const s = await fixture();
  // E: customer spoke last → listed.
  const e = await mkContact(s); const ce = await mkConv(s, e); await mkMsg(s, ce, 'bot', 10); await mkMsg(s, ce, 'user', 5); await seedOpp(s, { contactId: e, conv: ce, stage: 'lead' });
  // F: business spoke last → not listed.
  const f = await mkContact(s); const cf = await mkConv(s, f); await mkMsg(s, cf, 'user', 10); await mkMsg(s, cf, 'bot', 5); await seedOpp(s, { contactId: f, conv: cf, stage: 'qualified' });
  // G: booked (never in the queue) even though the customer spoke last.
  const g = await mkContact(s); const cg = await mkConv(s, g); await mkMsg(s, cg, 'user', 5); await seedOpp(s, { contactId: g, conv: cg, stage: 'booked' });

  const rows = await listAwaitingBusinessReply(s.tenantId, s.clientId);
  assert.deepEqual(rows.map((r) => r.contact_id), [e], 'only E');
});

test('getInboxContactPipeline: ad origin + opportunity stage; listContactOpportunities newest first', async () => {
  const s = await fixture();
  const camp = await one<{ id: string }>(`INSERT INTO campaigns (tenant_id, client_id, name) VALUES ($1,$2,'Presentación') RETURNING id`, [s.tenantId, s.clientId]);
  const ad = await mkAd(s, { name: 'Factos Falla', campaignId: camp.id });
  const c = await mkContact(s);
  const conv = await mkConv(s, c);
  await setAdOrigin(s, c, conv, ad);
  await seedOpp(s, { contactId: c, conv, stage: 'lead' });

  const p = await getInboxContactPipeline(s.tenantId, s.clientId, c);
  assert.ok(p);
  assert.equal(p!.origin_kind, 'meta_ad');
  assert.equal(p!.ad_name, 'Factos Falla');
  assert.equal(p!.campaign_name, 'Presentación');
  assert.equal(p!.ad_is_test, false);
  assert.equal(p!.opp_stage, 'lead');

  // Two opportunities (an older closed one + the current) → newest first.
  await query(`UPDATE opportunities SET status='lost', lost_reason='no_respondio', closed_at=now() - interval '40 days', created_at=now() - interval '45 days' WHERE contact_id=$1`, [c]);
  await seedOpp(s, { contactId: c, conv, stage: 'lead' });
  const opps = await listContactOpportunities(s.tenantId, s.clientId, c);
  assert.equal(opps.length, 2);
  assert.equal(opps[0].status, 'open', 'newest first = the current open sale');
  assert.equal(opps[1].status, 'lost');
});

test('JP-7 board filters: search (name / phone / @username)', async () => {
  const s = await fixture();
  const c1 = await seedContact(s.tenantId, s.clientId, { name: 'Wilson Cuellar' });
  await query(`UPDATE contacts SET phone_e164='+573001234567', whatsapp_username='wilson99' WHERE id=$1`, [c1]);
  const c2 = await seedContact(s.tenantId, s.clientId, { name: 'Marcela Ruiz' });
  await seedOpp(s, { contactId: c1, stage: 'booked' });
  await seedOpp(s, { contactId: c2, stage: 'lead' });

  const ids = async (f: Parameters<typeof listBoardOpportunities>[2]) => (await listBoardOpportunities(s.tenantId, s.clientId, f)).map((x) => x.contact_id).sort();
  assert.deepEqual(await ids({ search: 'wilson' }), [c1], 'by name');
  assert.deepEqual(await ids({ search: '1234567' }), [c1], 'by phone fragment');
  assert.deepEqual(await ids({ search: 'wilson99' }), [c1], 'by @username');
  assert.deepEqual(await ids({ search: 'zzz-no-match' }), [], 'no match');

  for (const search of ['wilson', '1234567', 'wilson99']) {
    const compact = await readPipelinePage(s.tenantId, s.clientId, { search });
    assert.deepEqual(compact.rows.map(r => r.contact_id), [c1]);
    assert.equal(compact.summary.total, 2, 'local search never changes global cohort size');
  }

  // The JP-7 per-card fields are projected in one query (no N+1). (§5 retired the owner filter.)
  const wilson = (await listBoardOpportunities(s.tenantId, s.clientId, { search: 'wilson' }))[0];
  assert.ok('appt_tz' in wilson && 'last_message_text' in wilson && 'qualification_service' in wilson);
});

/** Seed one opportunity OPENED `openedDaysAgo` days ago, having reached the given stage timestamps. */
async function seedCohortOpp(
  s: F,
  o: { contactId: string; openedDaysAgo: number; reach: { qualified?: boolean; booked?: boolean; attended?: boolean; paid?: boolean }; status?: string; lostReason?: string | null },
): Promise<string> {
  const stage = o.reach.paid ? 'paid' : o.reach.attended ? 'attended' : o.reach.booked ? 'booked' : o.reach.qualified ? 'qualified' : 'lead';
  const r = await one<{ id: string }>(
    `INSERT INTO opportunities (tenant_id, client_id, contact_id, status, stage, created_at, lead_at, qualified_at, booked_at, attended_at, paid_at, closed_at, lost_reason)
       VALUES ($1,$2,$3,$4,$5,
         now() - make_interval(days => $6::int), now() - make_interval(days => $6::int),
         CASE WHEN $7 THEN now() - make_interval(days => $6::int) END,
         CASE WHEN $8 THEN now() - make_interval(days => $6::int) END,
         CASE WHEN $9 THEN now() - make_interval(days => $6::int) END,
         CASE WHEN $10 THEN now() - make_interval(days => $6::int) END,
         CASE WHEN $4 = 'lost' THEN now() - make_interval(days => $6::int) END, $11)
     RETURNING id`,
    [s.tenantId, s.clientId, o.contactId, o.status ?? 'open', stage, o.openedDaysAgo,
      !!o.reach.qualified, !!o.reach.booked, !!o.reach.attended, !!o.reach.paid, o.lostReason ?? null],
  );
  return r.id;
}

test('JP-7b §1 getCohortFunnel: monotonic reached-counts for one group, lost by reason, window + origin filters', async () => {
  const s = await fixture();
  const win = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
  const from = win(40);
  const to = win(10); // a settled window: [40d ago, 10d ago]

  // Five opportunities OPENED ~30 days ago (inside the window), reaching different stages.
  const A = await mkContact(s); await seedCohortOpp(s, { contactId: A, openedDaysAgo: 30, reach: { qualified: true, booked: true, attended: true, paid: true } });
  const B = await mkContact(s); await seedCohortOpp(s, { contactId: B, openedDaysAgo: 30, reach: { qualified: true, booked: true } });
  const C = await mkContact(s); await seedCohortOpp(s, { contactId: C, openedDaysAgo: 30, reach: { qualified: true } });
  const D = await mkContact(s); await seedCohortOpp(s, { contactId: D, openedDaysAgo: 30, reach: {}, status: 'lost', lostReason: 'no_respondio' });
  const E = await mkContact(s); await seedCohortOpp(s, { contactId: E, openedDaysAgo: 30, reach: { qualified: true, booked: true, attended: true }, status: 'lost', lostReason: 'no_asistio' });
  // One opened AFTER the window (5 days ago) → excluded.
  const F2 = await mkContact(s); await seedCohortOpp(s, { contactId: F2, openedDaysAgo: 5, reach: { qualified: true } });

  const c = await getCohortFunnel(s.tenantId, s.clientId, {}, from, to);
  assert.equal(c.cohort, 5, 'only the five opened inside the window (the 5-day-old one excluded)');
  assert.deepEqual(
    [c.cohort, c.reached_qualified, c.reached_booked, c.reached_attended, c.reached_paid],
    [5, 4, 3, 2, 1],
    'reached is monotonic: Lead 5 ≥ Calificado 4 ≥ Reservó 3 ≥ Asistió 2 ≥ Pagó 1',
  );
  assert.equal(c.lost, 2);
  assert.equal(c.lost_no_respondio, 1);
  assert.equal(c.lost_no_asistio, 1);
  // §6 (G-02): the Calificado split partitions reached_qualified exactly (explicit + implicit).
  assert.equal(c.reached_qualified_explicit + c.reached_qualified_implicit, c.reached_qualified, 'explicit + implicit = reached qualified');

  // Origin filter narrows the SAME cohort: give A a real ad origin, filter to meta_ad.
  const realAd = await mkAd(s, { name: 'Camp A' });
  await setAdOrigin(s, A, await mkConv(s, A), realAd);
  const byOrigin = await getCohortFunnel(s.tenantId, s.clientId, { originKinds: ['meta_ad'] }, from, to);
  assert.equal(byOrigin.cohort, 1, 'the origin filter narrows the cohort to the ad contact');
  assert.equal(byOrigin.reached_paid, 1);
});

test('JP-7b §7: a contact literally named "TEST" is hidden by default (board + cohort), shown with includeTest', async () => {
  const s = await fixture();
  const real = await seedContact(s.tenantId, s.clientId, { name: 'Wendy Real' });
  const testC = await seedContact(s.tenantId, s.clientId, { name: 'TEST' });
  await seedOpp(s, { contactId: real, stage: 'lead' });
  await seedCohortOpp(s, { contactId: testC, openedDaysAgo: 5, reach: { qualified: true } });

  const names = (rows: Array<{ contact_id: string }>) => rows.map((r) => r.contact_id).sort();
  const def = await listBoardOpportunities(s.tenantId, s.clientId);
  assert.ok(def.some((r) => r.contact_id === real), 'the real contact shows');
  assert.ok(!def.some((r) => r.contact_id === testC), 'the "TEST" contact is hidden by default');
  const withTest = await listBoardOpportunities(s.tenantId, s.clientId, { includeTest: true });
  assert.ok(withTest.some((r) => r.contact_id === testC), 'includeTest brings it back');
  void names;

  // The cohort funnel excludes it too (both opps are in the last-30-days window: the real lead +
  // the TEST one). Default counts only the real one; includeTest counts both.
  const from = new Date(Date.now() - 30 * 86_400_000).toISOString();
  const to = new Date(Date.now() + 86_400_000).toISOString();
  assert.equal((await getCohortFunnel(s.tenantId, s.clientId, {}, from, to)).cohort, 1, 'the TEST opp is excluded; only the real lead counts');
  assert.equal((await getCohortFunnel(s.tenantId, s.clientId, { includeTest: true }, from, to)).cohort, 2, 'includeTest counts the TEST opp too');
});

test('JP-9 tabs: "Te esperan" (customer last) vs "Sin respuesta" (business last ≥ 24 h) are disjoint', () => {
  assert.equal(SIN_RESPUESTA_HOURS, 24, 'the follow-up threshold is a reported constant');
});

test('JP-9 listNeedsFollowup: open lead/qualified where the BUSINESS spoke last ≥ 24 h ago', async () => {
  const s = await fixture();
  // A: customer spoke last → "Te esperan", NOT follow-up.
  const a = await mkContact(s); const ca = await mkConv(s, a); await mkMsg(s, ca, 'bot', 50); await mkMsg(s, ca, 'user', 3); await seedOpp(s, { contactId: a, conv: ca, stage: 'lead' });
  // B: business spoke last 48 h ago → follow-up (≥ 24 h).
  const b = await mkContact(s); const cb = await mkConv(s, b); await mkMsg(s, cb, 'user', 72); await mkMsg(s, cb, 'bot', 48); await seedOpp(s, { contactId: b, conv: cb, stage: 'qualified' });
  // C: business spoke last only 2 h ago → NOT yet (under the threshold).
  const c = await mkContact(s); const cc = await mkConv(s, c); await mkMsg(s, cc, 'user', 5); await mkMsg(s, cc, 'bot', 2); await seedOpp(s, { contactId: c, conv: cc, stage: 'lead' });
  // D: booked (never in either queue) even though the business spoke last 48 h ago.
  const d = await mkContact(s); const cd = await mkConv(s, d); await mkMsg(s, cd, 'bot', 48); await seedOpp(s, { contactId: d, conv: cd, stage: 'booked' });

  const followup = await listNeedsFollowup(s.tenantId, s.clientId);
  assert.deepEqual(followup.map((r) => r.contact_id), [b], 'only B: business last, ≥ 24 h, lead/qualified');
  const teEsperan = await listAwaitingBusinessReply(s.tenantId, s.clientId);
  assert.deepEqual(teEsperan.map((r) => r.contact_id), [a], 'Te esperan is the customer-last set (disjoint from follow-up)');
});

test('JP-9b §1 the queues honor the SAME facets + opened window as the board (tab counts move together)', async () => {
  const s = await fixture();
  const camp = await one<{ id: string }>(`INSERT INTO campaigns (tenant_id, client_id, name) VALUES ($1,$2,'Promo') RETURNING id`, [s.tenantId, s.clientId]);
  const ad = await mkAd(s, { name: 'Promo ad', campaignId: camp.id });
  // A — ad origin, customer waiting ("Te esperan").
  const a = await mkContact(s); const ca = await mkConv(s, a); await setAdOrigin(s, a, ca, ad); await mkMsg(s, ca, 'user', 3); await seedOpp(s, { contactId: a, conv: ca, stage: 'lead' });
  // B — organic, customer waiting.
  const b = await mkContact(s); const cb = await mkConv(s, b); await mkMsg(s, cb, 'user', 3); await seedOpp(s, { contactId: b, conv: cb, stage: 'lead' });

  const ids = (rows: Array<{ contact_id: string }>) => rows.map((r) => r.contact_id).sort();
  assert.deepEqual(ids(await listAwaitingBusinessReply(s.tenantId, s.clientId)), [a, b].sort(), 'no filter → both');
  assert.deepEqual(ids(await listAwaitingBusinessReply(s.tenantId, s.clientId, { originKinds: ['meta_ad'] })), [a], 'the origin facet narrows to the ad lead');
  assert.deepEqual(ids(await listAwaitingBusinessReply(s.tenantId, s.clientId, { campaignId: camp.id })), [a], 'the campaign facet narrows to the ad lead');

  const tomorrow = new Date(Date.now() + 86_400_000).toISOString();
  const yesterday = new Date(Date.now() - 86_400_000).toISOString();
  assert.equal((await listAwaitingBusinessReply(s.tenantId, s.clientId, { openedFrom: tomorrow })).length, 0, 'the opened window excludes leads opened before it');
  assert.deepEqual(ids(await listAwaitingBusinessReply(s.tenantId, s.clientId, { openedFrom: yesterday })), [a, b].sort(), 'opened-after-yesterday keeps today\'s leads');

  // "Sin respuesta" (business last ≥ 24 h) respects the window the same way.
  const d = await mkContact(s); const cd = await mkConv(s, d); await mkMsg(s, cd, 'bot', 48); await seedOpp(s, { contactId: d, conv: cd, stage: 'lead' });
  assert.deepEqual((await listNeedsFollowup(s.tenantId, s.clientId)).map((r) => r.contact_id), [d], 'the follow-up lead is listed');
  assert.equal((await listNeedsFollowup(s.tenantId, s.clientId, { openedFrom: tomorrow })).length, 0, 'the opened window applies to the follow-up queue too');
});

test('§5 follow-up: an attended visit BEFORE payments tracking is not payment-tracked (no collect prompt)', async () => {
  const s = await fixture();
  // The client started tracking payments 10 days ago.
  await query(
    `INSERT INTO payment_settings (tenant_id, client_id, payments_tracking_started_at)
       VALUES ($1,$2, now() - interval '10 days')
     ON CONFLICT (tenant_id, client_id) DO UPDATE SET payments_tracking_started_at = EXCLUDED.payments_tracking_started_at`,
    [s.tenantId, s.clientId],
  );
  const mkAttended = async (startAgoDays: number): Promise<string> => {
    const c = await mkContact(s);
    // A won/attended sale whose visit was `startAgoDays` ago (closed_at set — satisfies the won check).
    const opp = (await one<{ id: string }>(
      `INSERT INTO opportunities (tenant_id, client_id, contact_id, status, stage, lead_at, qualified_at, booked_at, attended_at, closed_at)
         VALUES ($1,$2,$3,'won','attended',
           now() - make_interval(days => $4::int), now() - make_interval(days => $4::int),
           now() - make_interval(days => $4::int), now() - make_interval(days => $4::int), now() - make_interval(days => $4::int))
       RETURNING id`,
      [s.tenantId, s.clientId, c, startAgoDays],
    )).id;
    await query(
      `INSERT INTO appointments (tenant_id, client_id, site_id, staff_id, service_id,
          start_at, service_end_at, blocked_from, blocked_until, service_name_snapshot, duration_min_snapshot,
          price_snapshot, buffer_before_min_snapshot, buffer_after_min_snapshot, status, origin, created_by_type, contact_id, opportunity_id)
       VALUES ($1,$2,$3,$4,$5,
          now() - make_interval(days => $6::int), now() - make_interval(days => $6::int) + interval '60 min',
          now() - make_interval(days => $6::int), now() - make_interval(days => $6::int) + interval '60 min',
          'Corte', 60, '50000', 0, 0, 'completed', 'public', 'public', $7, $8)`,
      [s.tenantId, s.clientId, s.siteId, s.staffA, s.serviceHaircut, startAgoDays, c, opp],
    );
    return c;
  };
  const pre = await mkAttended(20);  // before tracking started
  const post = await mkAttended(5);  // after tracking started

  const rows = await listBoardOpportunities(s.tenantId, s.clientId);
  const by = new Map(rows.map((r) => [r.contact_id, r]));
  assert.equal(by.get(pre)!.appt_payment_tracked, false, 'a pre-tracking visit is NOT payment-tracked → no collect prompt');
  assert.equal(by.get(post)!.appt_payment_tracked, true, 'a visit in the tracking era IS payment-tracked');
});

test('opened-at parity: the strip, board, Perdidos and queues place a backfilled sale in the SAME period (lead_at, not row created_at)', async () => {
  const s = await fixture();
  // The lead arrived 40 days ago, but its row was written today (a backfill / late-created sale).
  const mk = async (status: 'open' | 'lost', sender: 'user' | 'bot', agoHours: number): Promise<string> => {
    const c = await mkContact(s); const conv = await mkConv(s, c); await mkMsg(s, conv, sender, agoHours);
    await query(
      `INSERT INTO opportunities (tenant_id, client_id, contact_id, conversation_id, status, stage, lead_at, lost_reason, closed_at, created_at)
         VALUES ($1,$2,$3,$4,$5,'lead', now() - interval '40 days',
                 CASE WHEN $5 = 'lost' THEN 'no_respondio' END, CASE WHEN $5 = 'lost' THEN now() END, now())`,
      [s.tenantId, s.clientId, c, conv, status],
    );
    return c;
  };
  const waiting = await mk('open', 'user', 3);   // "Te esperan"
  const followup = await mk('open', 'bot', 48);  // "Sin respuesta"
  const lost = await mk('lost', 'bot', 48);      // Perdidos

  const iso = (daysAgo: number) => new Date(Date.now() - daysAgo * 86_400_000).toISOString();
  const leadPeriod = { openedFrom: iso(45), openedTo: iso(35) }; // contains lead_at
  const rowPeriod = { openedFrom: iso(1) };                        // contains created_at only
  const ids = (rows: Array<{ contact_id: string }>) => rows.map((r) => r.contact_id).sort();

  for (const [label, w, expectIn] of [['lead period', leadPeriod, true], ['row-created period', rowPeriod, false]] as const) {
    const cohort = await getCohortFunnel(s.tenantId, s.clientId, {}, w.openedFrom, 'openedTo' in w ? w.openedTo : undefined);
    const board = await listBoardOpportunities(s.tenantId, s.clientId, w);
    const lostRows = await listBoardOpportunities(s.tenantId, s.clientId, { ...w, status: 'lost' });
    assert.equal(cohort.cohort, expectIn ? 3 : 0, `${label}: the strip`);
    assert.deepEqual(ids(board), expectIn ? [waiting, followup].sort() : [], `${label}: the board`);
    assert.deepEqual(ids(lostRows), expectIn ? [lost] : [], `${label}: Perdidos`);
    // The invariant the page relies on: strip cohort = board (active) + Perdidos.
    assert.equal(cohort.cohort, board.length + lostRows.length, `${label}: strip = activos + perdidos`);
    assert.deepEqual(ids(await listAwaitingBusinessReply(s.tenantId, s.clientId, w)), expectIn ? [waiting] : [], `${label}: Te esperan`);
    assert.deepEqual(ids(await listNeedsFollowup(s.tenantId, s.clientId, w)), expectIn ? [followup] : [], `${label}: Sin respuesta`);
  }
});
