import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { resolve as resolvePath } from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, mock, test } from 'node:test';
import { query } from '../../src/db/client.js';
import { addDays, localDay, mondayOf } from '../../src/metrics/weeks.js';
import { cleanupTenant, closeDb, seedMember, seedScenario } from './fixtures.js';

/**
 * PHASE 4 §1 — campaign SPEND: CRUD + history + the permission matrix, by hitting the server
 * ACTIONS (the enforcement points) with a real scope and a stubbed session (mirrors
 * campaignsActions.test.ts). Spend is money: agency + Dueño read and write it; a Setter (campaigns
 * reader, no analytics.view) and a Staff login (no campaigns module access) never see a figure.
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

const { createCampaignSpendAction, updateCampaignSpendAction, deleteCampaignSpendAction, loadCampaignSpendAction } = await import('../../web/lib/campaignSpendActions.js');

const tenants: string[] = [];
after(async () => {
  for (const t of tenants) await cleanupTenant(t);
  await closeDb();
});

const TZ = 'America/Bogota';
const thisMonday = mondayOf(localDay(new Date(), TZ));
const lastMonday = addDays(thisMonday, -7);
const twoAgo = addDays(thisMonday, -14);

async function staffLogin(tenantId: string, clientId: string, siteId: string, staffId: string): Promise<string> {
  const userId = randomUUID();
  await query(`INSERT INTO "user" (id, name, email, "emailVerified") VALUES ($1,$2,$3,true)`, [userId, `S ${userId.slice(0, 6)}`, `${userId.slice(0, 8)}@test.local`]);
  await query(
    `INSERT INTO tenant_members (tenant_id, user_id, role, member_client_id, client_role, scheduling_site_id, scheduling_staff_id) VALUES ($1,$2,'member',$3,'staff',$4,$5)`,
    [tenantId, userId, clientId, siteId, staffId],
  );
  return userId;
}

async function fixture(enableCampaigns = true) {
  const s = await seedScenario({ enableCampaigns, enableScheduling: true });
  tenants.push(s.tenantId);
  const camp = await query<{ id: string }>(`INSERT INTO campaigns (tenant_id, client_id, name) VALUES ($1,$2,'Promo') RETURNING id`, [s.tenantId, s.clientId]);
  const other = await query<{ id: string }>(`INSERT INTO campaigns (tenant_id, client_id, name) VALUES ($1,$2,'Otra') RETURNING id`, [s.tenantId, s.otherClientId]);
  const agency = await seedMember(s.tenantId, { role: 'owner' });
  const owner = await seedMember(s.tenantId, { role: 'member', clientId: s.clientId, clientRole: 'owner' });
  const setter = await seedMember(s.tenantId, { role: 'member', clientId: s.clientId, clientRole: 'setter' });
  const staff = await staffLogin(s.tenantId, s.clientId, s.siteId, s.staffA);
  return { ...s, campaignId: camp.rows[0].id, otherCampaignId: other.rows[0].id, agency, owner, setter, staff };
}

test('§1 CRUD + history: create → edit → delete, every change audited with who + before/after', async () => {
  const f = await fixture();
  asUser(f.owner);
  const c = await createCampaignSpendAction(f.clientId, f.campaignId, { weekStart: lastMonday, amount: '700.000', note: ' primera semana ' });
  assert.equal(c.ok, true, JSON.stringify(c));
  const id = c.ok ? c.id! : '';

  let l = await loadCampaignSpendAction(f.clientId, f.campaignId);
  assert.ok(l.ok);
  assert.equal(l.ok && l.entries.length, 1);
  assert.equal(l.ok && l.entries[0].amount, '700000.00', 'Colombian «700.000» = seven hundred thousand');
  assert.equal(l.ok && l.entries[0].note, 'primera semana', 'note trimmed');
  assert.equal(l.ok && l.entries[0].weekStart, lastMonday);
  assert.ok(l.ok && l.entries[0].createdBy, 'who entered it is resolved to a name');

  // Edit: amount + week. An identical re-save writes no event.
  assert.equal((await updateCampaignSpendAction(f.clientId, f.campaignId, id, { weekStart: twoAgo, amount: '650000', note: 'primera semana' })).ok, true);
  assert.equal((await updateCampaignSpendAction(f.clientId, f.campaignId, id, { weekStart: twoAgo, amount: '650.000', note: 'primera semana' })).ok, true);

  asUser(f.agency);
  assert.equal((await deleteCampaignSpendAction(f.clientId, f.campaignId, id)).ok, true);
  l = await loadCampaignSpendAction(f.clientId, f.campaignId);
  assert.ok(l.ok);
  assert.equal(l.ok && l.entries.length, 0, 'deleted entry no longer live');
  const ev = l.ok ? l.events : [];
  assert.deepEqual(ev.map((e) => e.action), ['deleted', 'updated', 'created'], 'three audited changes, newest first (no-op save skipped)');
  assert.deepEqual(ev[1].before, { weekStart: lastMonday, amount: '700000.00', note: 'primera semana' });
  assert.deepEqual(ev[1].after, { weekStart: twoAgo, amount: '650000.00', note: 'primera semana' });
  assert.equal(ev[0].after, null);

  // The soft-deleted row is still in the table (history kept), and the week can be entered again.
  const raw = await query<{ n: number }>(`SELECT count(*)::int n FROM campaign_spend_entries WHERE id=$1 AND deleted_at IS NOT NULL AND deleted_by=$2`, [id, f.agency]);
  assert.equal(raw.rows[0].n, 1);
  assert.equal((await createCampaignSpendAction(f.clientId, f.campaignId, { weekStart: twoAgo, amount: '1', note: '' })).ok, true, 'a deleted week can be re-entered');
});

test('§1 validation: Monday only, no future week, COP amount, one live entry per week, note length', async () => {
  const f = await fixture();
  asUser(f.owner);
  const bad = async (d: { weekStart: string; amount: string; note: string }) => {
    const r = await createCampaignSpendAction(f.clientId, f.campaignId, d);
    assert.equal(r.ok, false, JSON.stringify(d));
    return r.ok ? '' : r.error;
  };
  await bad({ weekStart: addDays(lastMonday, 2), amount: '1000', note: '' }); // a Wednesday
  await bad({ weekStart: addDays(thisMonday, 7), amount: '1000', note: '' }); // next week
  await bad({ weekStart: lastMonday, amount: 'mil', note: '' });
  await bad({ weekStart: lastMonday, amount: '-5', note: '' });
  await bad({ weekStart: lastMonday, amount: '', note: '' });
  await bad({ weekStart: lastMonday, amount: '1000', note: 'x'.repeat(501) });
  assert.equal((await createCampaignSpendAction(f.clientId, f.campaignId, { weekStart: thisMonday, amount: '0', note: '' })).ok, true, 'current week, $0 is a valid entry');
  const dup = await bad({ weekStart: thisMonday, amount: '5000', note: '' });
  assert.match(dup, /ya tiene inversión/);
});

test('§1/§4 permissions: agency ✓ owner ✓ read+write; setter ✗ read+write; staff ✗; cross-client ✗; module off ✗', async () => {
  const f = await fixture();
  asUser(f.owner);
  const c = await createCampaignSpendAction(f.clientId, f.campaignId, { weekStart: lastMonday, amount: '100000', note: '' });
  assert.ok(c.ok);
  const id = c.ok ? c.id! : '';

  for (const [who, uid] of [['setter', f.setter], ['staff', f.staff]] as const) {
    asUser(uid);
    assert.equal((await loadCampaignSpendAction(f.clientId, f.campaignId)).ok, false, `${who} cannot read spend`);
    assert.equal((await createCampaignSpendAction(f.clientId, f.campaignId, { weekStart: twoAgo, amount: '1', note: '' })).ok, false, `${who} cannot add`);
    assert.equal((await updateCampaignSpendAction(f.clientId, f.campaignId, id, { weekStart: lastMonday, amount: '1', note: '' })).ok, false, `${who} cannot edit`);
    assert.equal((await deleteCampaignSpendAction(f.clientId, f.campaignId, id)).ok, false, `${who} cannot delete`);
  }
  asUser(f.agency);
  assert.equal((await loadCampaignSpendAction(f.clientId, f.campaignId)).ok, true, 'agency reads');

  // Cross-client: the owner of A can't touch B's campaign, nor reach A's campaign through B's id.
  asUser(f.owner);
  assert.equal((await loadCampaignSpendAction(f.otherClientId, f.otherCampaignId)).ok, false);
  assert.equal((await createCampaignSpendAction(f.clientId, f.otherCampaignId, { weekStart: twoAgo, amount: '1', note: '' })).ok, false, 'a campaign of another client is refused');
  asUser(f.agency);
  assert.equal((await updateCampaignSpendAction(f.otherClientId, f.otherCampaignId, id, { weekStart: lastMonday, amount: '1', note: '' })).ok, false, "an entry id from another campaign isn't found");

  const n = await query<{ amount: string }>(`SELECT amount::text FROM campaign_spend_entries WHERE id=$1`, [id]);
  assert.equal(n.rows[0].amount, '100000.00', 'no refused call changed the entry');

  const off = await fixture(false);
  asUser(off.agency);
  assert.equal((await loadCampaignSpendAction(off.clientId, off.campaignId)).ok, false, 'module off → refused');
  assert.equal((await createCampaignSpendAction(off.clientId, off.campaignId, { weekStart: lastMonday, amount: '1', note: '' })).ok, false);
});
