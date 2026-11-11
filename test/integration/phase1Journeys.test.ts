import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { query } from '../../src/db/client.js';
import { cleanupTenant, closeDb, seedContact, seedScenario, seedWorkflow } from './fixtures.js';
import { getOrCreateConversation } from '../../src/db/repositories/handoff.js';
import type { AppointmentRow } from '../../src/db/repositories/scheduling/appointments.js';
import { openOnInbound, qualifyOpportunity } from '../../src/pipeline/engine.js';
import { pipelineOnAppointmentStatusChanged, pipelineOnBookingCreated, pipelineOnPaymentRecorded } from '../../src/pipeline/hooks.js';
import { getCohortFunnel, getOpenOpportunityForContact, getOpportunityById, listBoardOpportunities } from '../../src/db/repositories/pipeline.js';

/**
 * PHASE 1 §10 — END-TO-END JOURNEYS. Each drives the REAL write paths (openOnInbound → qualify →
 * the booking/completion/payment hooks) and asserts the whole chain at once: the opportunity's
 * stage + timestamps, the board card, the cohort strip split, and the derived "Tipo de cliente".
 * The per-step behaviours (the B-0x fixes, the auto-lost rules, the §5/§6/§7 mechanics) are proven
 * in their own suites; these tie them together as a journey.
 */
const tenants: string[] = [];
after(async () => { for (const t of tenants) await cleanupTenant(t); await closeDb(); });
const one = async <T>(sql: string, p: unknown[]): Promise<T> => (await query<T>(sql, p)).rows[0];

async function fixture() {
  const s = await seedScenario({ enableCrm: true, enableCampaigns: true });
  tenants.push(s.tenantId);
  const wfRef = `wf-${randomUUID().slice(0, 8)}`;
  await seedWorkflow(s.tenantId, s.clientId, wfRef);
  return { ...s, wfRef };
}
type F = Awaited<ReturnType<typeof fixture>>;

const mkContact = (s: F, name = 'Lead') => seedContact(s.tenantId, s.clientId, { name, channelUserId: `wa:${randomUUID().slice(0, 8)}` });
async function mkConv(s: F, contactId: string): Promise<string> {
  const c = await getOrCreateConversation(s.tenantId, s.wfRef, `co-${randomUUID()}`);
  await query(`UPDATE conversations SET contact_id = $2 WHERE id = $1`, [c.id, contactId]);
  return c.id;
}
async function mkMsg(s: F, conv: string, sender: 'user' | 'bot', agoHours = 1): Promise<string> {
  const r = await one<{ id: string }>(
    `INSERT INTO handoff_messages (tenant_id, conversation_id, sender, status, text, content_type, occurred_at, created_at)
       VALUES ($1,$2,$3,$4,'m','text', now() - make_interval(hours => $5::int), now() - make_interval(hours => $5::int)) RETURNING id`,
    [s.tenantId, conv, sender, sender === 'user' ? 'received' : 'sent', agoHours],
  );
  return r.id;
}
async function mkAd(s: F, name: string, opts: { test?: boolean; campaignId?: string | null } = {}): Promise<string> {
  const r = await one<{ id: string }>(
    `INSERT INTO ads (tenant_id, client_id, platform, source_type, external_id, name, campaign_id) VALUES ($1,$2,'meta','ad',$3,$4,$5) RETURNING id`,
    [s.tenantId, s.clientId, opts.test ? `TEST-${randomUUID().slice(0, 8)}` : `ext-${randomUUID().slice(0, 8)}`, name, opts.campaignId ?? null],
  );
  return r.id;
}
async function mkTouch(s: F, contactId: string, conv: string, adId: string, msg: string): Promise<string> {
  const r = await one<{ id: string }>(
    `INSERT INTO attribution_touches (tenant_id, client_id, contact_id, conversation_id, message_id, ad_id, occurred_at)
       VALUES ($1,$2,$3,$4,$5,$6, now()) RETURNING id`,
    [s.tenantId, s.clientId, contactId, conv, msg, adId],
  );
  await query(`UPDATE contacts SET origin_kind='meta_ad', first_touch_id=$1 WHERE id=$2`, [r.id, contactId]);
  return r.id;
}
let slot = 0;
async function seedAppt(s: F, o: { contactId: string; conv: string; status?: string }): Promise<AppointmentRow> {
  const h = 24 + slot++ * 2;
  return one<AppointmentRow>(
    `INSERT INTO appointments (tenant_id, client_id, site_id, staff_id, service_id,
        start_at, service_end_at, blocked_from, blocked_until, service_name_snapshot, duration_min_snapshot,
        price_snapshot, buffer_before_min_snapshot, buffer_after_min_snapshot, status, origin, created_by_type, contact_id, source_conversation_id)
     VALUES ($1,$2,$3,$4,$5,
        now() + make_interval(hours => $8::int), now() + make_interval(hours => $8::int) + interval '60 min',
        now() + make_interval(hours => $8::int), now() + make_interval(hours => $8::int) + interval '60 min',
        'Corte', 60, '50000', 0, 0, $6, 'n8n', 'n8n', $7, $9) RETURNING *`,
    [s.tenantId, s.clientId, s.siteId, s.staffA, s.serviceHaircut, o.status ?? 'scheduled', o.contactId, h, o.conv],
  );
}
const typeOf = async (id: string) => (await one<{ customer_type: string }>(`SELECT customer_type FROM contacts WHERE id=$1`, [id])).customer_type;
// After the booking hook links the appointment, reload it so the row carries its opportunity_id
// (the completion hook no-ops on an unlinked appointment) and the current status.
const reload = (apptId: string) => one<AppointmentRow>(`SELECT * FROM appointments WHERE id=$1`, [apptId]);

test('§10 journey: ad lead → bot qualifies → books → attends → pays (one sale, origin = that ad, type Cliente)', async () => {
  const s = await fixture();
  const campaign = await one<{ id: string }>(`INSERT INTO campaigns (tenant_id, client_id, name) VALUES ($1,$2,'Presentación') RETURNING id`, [s.tenantId, s.clientId]);
  const adA = await mkAd(s, 'Factos Falla', { campaignId: campaign.id });

  const c = await mkContact(s);
  const conv = await mkConv(s, c);
  const msg = await mkMsg(s, conv, 'user');
  await mkTouch(s, c, conv, adA, msg);

  // 1) inbound ad message → LEAD with that ad's origin.
  await openOnInbound({ tenantId: s.tenantId, clientId: s.clientId, contactId: c, conversationId: conv, messageId: msg });
  let opp = (await getOpenOpportunityForContact(s.tenantId, s.clientId, c))!;
  assert.equal(opp.stage, 'lead');
  assert.ok(opp.origin_touch_id, 'the sale captured its own ad origin');

  // 2) bot qualifies with evidence → qualified, EXPLICIT (not implicit).
  await qualifyOpportunity(s.tenantId, s.clientId, opp.id, { service: 'Corte', timeframe: 'esta semana', messageId: msg }, { kind: 'bot' });
  opp = (await getOpportunityById(s.tenantId, s.clientId, opp.id))!;
  assert.equal(opp.stage, 'qualified');
  assert.equal(opp.qualified_implicitly, false, 'explicitly qualified in conversation');

  // 3) books → Reservó.
  const appt = await seedAppt(s, { contactId: c, conv });
  await pipelineOnBookingCreated(appt, 'bot', null);
  opp = (await getOpportunityById(s.tenantId, s.clientId, opp.id))!;
  assert.equal(opp.stage, 'booked');

  // 4) attends → Asistió + won; type becomes Cliente (1 completed visit).
  await query(`UPDATE appointments SET status='completed' WHERE id=$1`, [appt.id]);
  const completed = await reload(appt.id); // now linked to the sale
  await pipelineOnAppointmentStatusChanged(completed, 'completed', 'bot', null);
  opp = (await getOpportunityById(s.tenantId, s.clientId, opp.id))!;
  assert.equal(opp.stage, 'attended');
  assert.equal(opp.status, 'won');
  assert.equal(await typeOf(c), 'cliente', '1 completed visit → Cliente');

  // 5) pays → Pagó.
  await pipelineOnPaymentRecorded(completed, null);
  opp = (await getOpportunityById(s.tenantId, s.clientId, opp.id))!;
  assert.equal(opp.stage, 'paid');
  assert.equal(opp.status, 'won');

  // The board card shows the sale under its own ad + campaign; the cohort (filtered to ad A) counts
  // it all the way to paid, and the Calificado split records it as explicit ("en conversación").
  const [card] = await listBoardOpportunities(s.tenantId, s.clientId);
  assert.equal(card.ad_name, 'Factos Falla');
  assert.equal(card.campaign_name, 'Presentación');
  const f = await getCohortFunnel(s.tenantId, s.clientId, { adId: adA });
  assert.deepEqual(
    [f.cohort, f.reached_qualified, f.reached_booked, f.reached_attended, f.reached_paid],
    [1, 1, 1, 1, 1],
    'the sale reached every stage under ad A',
  );
  assert.equal(f.reached_qualified_explicit, 1, 'counted as explicitly qualified');
  assert.equal(f.reached_qualified_implicit, 0);
});

test('§10 journey: a returning customer books again → new sale at Reservó; type → Recurrente after attending', async () => {
  const s = await fixture();
  const c = await mkContact(s, 'Vuelve');
  const conv = await mkConv(s, c);

  // First visit: a direct booking that completes → the first sale is won/attended, type Cliente.
  const appt1 = await seedAppt(s, { contactId: c, conv });
  await pipelineOnBookingCreated(appt1, 'bot', null);
  await query(`UPDATE appointments SET status='completed' WHERE id=$1`, [appt1.id]);
  await pipelineOnAppointmentStatusChanged(await reload(appt1.id), 'completed', 'bot', null);
  assert.equal(await typeOf(c), 'cliente', 'after the first visit');
  assert.equal(await getOpenOpportunityForContact(s.tenantId, s.clientId, c), null, 'the first sale is closed (won)');

  // The customer returns and books again → a NEW sale opens at Reservó (history preserved).
  const appt2 = await seedAppt(s, { contactId: c, conv });
  await pipelineOnBookingCreated(appt2, 'bot', null);
  const open = (await getOpenOpportunityForContact(s.tenantId, s.clientId, c))!;
  assert.equal(open.stage, 'booked', 'a fresh sale at Reservó');
  const all = await one<{ n: number }>(`SELECT count(*)::int n FROM opportunities WHERE tenant_id=$1 AND contact_id=$2`, [s.tenantId, c]);
  assert.equal(all.n, 2, 'both sales are kept');

  // Attending the second → 2 completed visits → Recurrente.
  await query(`UPDATE appointments SET status='completed' WHERE id=$1`, [appt2.id]);
  await pipelineOnAppointmentStatusChanged(await reload(appt2.id), 'completed', 'bot', null);
  assert.equal(await typeOf(c), 'recurrente', 'two visits → Recurrente');
});

test('§10 journey: a lead opened 31 Oct 21:00 Bogotá lands in October, not November (cohort)', async () => {
  const s = await fixture();
  const c = await mkContact(s, 'Borde');
  // 31 Oct 2026 21:00 Bogotá = 1 Nov 2026 02:00 UTC.
  await query(
    `INSERT INTO opportunities (tenant_id, client_id, contact_id, status, stage, lead_at)
       VALUES ($1,$2,$3,'open','lead', '2026-11-01T02:00:00Z')`,
    [s.tenantId, s.clientId, c],
  );
  // The Bogotá "octubre" window [Oct 1 05:00Z, Nov 1 05:00Z) contains it; the November window does not.
  const oct = await getCohortFunnel(s.tenantId, s.clientId, {}, '2026-10-01T05:00:00Z', '2026-11-01T05:00:00Z');
  assert.equal(oct.cohort, 1, 'the 31-Oct-evening lead is in October (business tz)');
  const nov = await getCohortFunnel(s.tenantId, s.clientId, {}, '2026-11-01T05:00:00Z', '2026-12-01T05:00:00Z');
  assert.equal(nov.cohort, 0, 'and not in November');
});

test('§10 journey: a test-ad lead never shows on the board or the numbers (toggle shows it)', async () => {
  const s = await fixture();
  const testAd = await mkAd(s, 'QA ad', { test: true });
  const c = await mkContact(s, 'Tester');
  const conv = await mkConv(s, c);
  const msg = await mkMsg(s, conv, 'user');
  await mkTouch(s, c, conv, testAd, msg);
  await openOnInbound({ tenantId: s.tenantId, clientId: s.clientId, contactId: c, conversationId: conv, messageId: msg });

  assert.equal((await listBoardOpportunities(s.tenantId, s.clientId)).length, 0, 'hidden by default');
  assert.equal((await getCohortFunnel(s.tenantId, s.clientId, {})).cohort, 0, 'not in the numbers');
  assert.equal((await listBoardOpportunities(s.tenantId, s.clientId, { includeTest: true })).length, 1, 'the toggle shows it');
});
