import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { resolve as resolvePath } from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, before, mock, test } from 'node:test';
import { query } from '../../src/db/client.js';
import { createAccessRole } from '../../src/db/repositories/accessRoles.js';
import { addDays, localDay, mondayOf } from '../../src/metrics/weeks.js';
import { SYSTEM_ROLE_PERMISSIONS } from '../../web/lib/permissions/catalog.js';
import { cleanupTenant, closeDb, seedMember, seedScenario, type Scenario } from './fixtures.js';

/**
 * PHASE 4 §4 — the PERMISSION MATRIX for every Phase 4 loader and action, hit directly with a real
 * scope (stubbed session). The rule, by permission KEY (never a role name):
 *
 *                         spend read  spend write  results counts  results money  sales counts  sales money  sales rows
 *   agency                    ✓           ✓             ✓               ✓              ✓             ✓          all
 *   Dueño (owner)             ✓           ✓             ✓               ✓              ✓             ✓          all
 *   Recepción (setter)        ✗           ✗             ✓               ✗              ✓             ✗          all
 *   Profesional (staff)       ✗           ✗             ✗ (404)         ✗              ✓             ✗          own only
 *   custom: campaigns.manage, no analytics.view → spend ✗ (both), results counts only
 *   custom: analytics.view + campaigns.view, no campaigns.manage → spend read ✓, write ✗, results money ✓
 *   Dueño with an agency OVERRIDE of the default set → unchanged (no new catalog key involved)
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

const spendActions = await import('../../web/lib/campaignSpendActions.js');
const { loadCampaignComparison, loadCampaignResults } = await import('../../web/lib/campaignResultsData.js');
const { loadSalesView } = await import('../../web/lib/salesData.js');

const NOW = new Date();
const lastMonday = addDays(mondayOf(localDay(NOW, 'America/Bogota')), -7);

let s: Scenario;
let campaignId: string;
const who: Record<string, string> = {};
const tenants: string[] = [];
after(async () => {
  for (const t of tenants) await cleanupTenant(t);
  await closeDb();
});

async function login(role: 'custom' | 'staff', extra: { accessRoleId?: string } = {}): Promise<string> {
  const id = randomUUID();
  await query(`INSERT INTO "user" (id, name, email, "emailVerified") VALUES ($1,$2,$3,true)`, [id, `U ${id.slice(0, 6)}`, `${id.slice(0, 8)}@test.local`]);
  if (role === 'staff') {
    await query(`INSERT INTO tenant_members (tenant_id, user_id, role, member_client_id, client_role, scheduling_site_id, scheduling_staff_id) VALUES ($1,$2,'member',$3,'staff',$4,$5)`, [s.tenantId, id, s.clientId, s.siteId, s.staffA]);
  } else {
    await query(`INSERT INTO tenant_members (tenant_id, user_id, role, member_client_id, client_role, access_role_id) VALUES ($1,$2,'member',$3,'custom',$4)`, [s.tenantId, id, s.clientId, extra.accessRoleId]);
  }
  return id;
}
async function customRole(name: string, permissions: string[]): Promise<string> {
  const r = await createAccessRole({ tenantId: s.tenantId, clientId: s.clientId, name, description: name, permissions, actorUserId: who.agency, actorEmail: null, auditChanges: {} });
  assert.ok(r.ok);
  return r.ok ? r.id : '';
}

before(async () => {
  s = await seedScenario({ enableCampaigns: true, enableScheduling: true });
  tenants.push(s.tenantId);
  campaignId = (await query<{ id: string }>(`INSERT INTO campaigns (tenant_id, client_id, name) VALUES ($1,$2,'Matriz') RETURNING id`, [s.tenantId, s.clientId])).rows[0].id;
  await query(`INSERT INTO campaign_spend_entries (tenant_id, client_id, campaign_id, week_start, amount, created_by) VALUES ($1,$2,$3,$4,'123456','seed')`, [s.tenantId, s.clientId, campaignId, lastMonday]);
  who.agency = await seedMember(s.tenantId, { role: 'owner' });
  who.owner = await seedMember(s.tenantId, { role: 'member', clientId: s.clientId, clientRole: 'owner' });
  who.setter = await seedMember(s.tenantId, { role: 'member', clientId: s.clientId, clientRole: 'setter' });
  who.staff = await login('staff');
  who.managerNoMoney = await login('custom', { accessRoleId: await customRole('Campañas sin dinero', ['campaigns.view', 'campaigns.manage']) });
  who.moneyReader = await login('custom', { accessRoleId: await customRole('Lector de resultados', ['campaigns.view', 'analytics.view']) });
  // A Dueño whose role the agency ADJUSTED for this business (an override = the default set, verbatim).
  const overrideOwner = await seedMember(s.tenantId, { role: 'member', clientId: s.clientId, clientRole: 'owner' });
  await query(`INSERT INTO access_roles (tenant_id, client_id, name, description, system_key, created_by, updated_by) VALUES ($1,$2,'Dueño','override','owner',$3,$3) RETURNING id`, [s.tenantId, s.clientId, who.agency])
    .then(async (r) => {
      for (const k of SYSTEM_ROLE_PERMISSIONS.owner) await query(`INSERT INTO access_role_permissions (role_id, permission_key) VALUES ($1,$2)`, [r.rows[0].id, k]);
    });
  who.overrideOwner = overrideOwner;
});

let weekN = 0; // a distinct past week per write attempt (one live entry per week)
const draft = (amount: string) => ({ weekStart: addDays(lastMonday, -7 * ++weekN), amount, note: '' });
async function probe(user: string) {
  asUser(user);
  const read = (await spendActions.loadCampaignSpendAction(s.clientId, campaignId)).ok;
  const write = (await spendActions.createCampaignSpendAction(s.clientId, campaignId, draft('1000'))).ok;
  const cmp = await loadCampaignComparison(s.clientId, {}, NOW);
  const one = await loadCampaignResults(s.clientId, campaignId, {}, NOW);
  const sales = await loadSalesView(s.clientId, {}, NOW);
  const resultsMoney = cmp.ok && one.ok ? cmp.canMoney && 'money' in cmp.total && 'money' in one.total : null;
  const salesMoney = sales.ok ? sales.canMoney && 'money' in sales.servicesTotal : null;
  return { read, write, results: cmp.ok && one.ok, resultsMoney, sales: sales.ok, salesMoney, salesStaff: sales.ok ? sales.isStaff : null };
}

test('§4 matrix — agency and Dueño: everything, money included', async () => {
  for (const u of ['agency', 'owner', 'overrideOwner']) {
    assert.deepEqual(await probe(who[u]), { read: true, write: true, results: true, resultsMoney: true, sales: true, salesMoney: true, salesStaff: false }, u);
  }
});

test('§4 matrix — Setter: counts only; never spend or money', async () => {
  assert.deepEqual(await probe(who.setter), { read: false, write: false, results: true, resultsMoney: false, sales: true, salesMoney: false, salesStaff: false });
});

test('§4 matrix — Staff: no campaigns at all; sales = own rows, no money', async () => {
  assert.deepEqual(await probe(who.staff), { read: false, write: false, results: false, resultsMoney: null, sales: true, salesMoney: false, salesStaff: true });
});

test('§4 matrix — custom roles follow their KEYS (money needs analytics.view; writing spend needs both)', async () => {
  assert.deepEqual(await probe(who.managerNoMoney), { read: false, write: false, results: true, resultsMoney: false, sales: false, salesMoney: null, salesStaff: null }, 'campaigns.manage alone never reaches spend');
  assert.deepEqual(await probe(who.moneyReader), { read: true, write: false, results: true, resultsMoney: true, sales: false, salesMoney: null, salesStaff: null }, 'analytics.view + campaigns.view reads spend, cannot write it');
});

test('§4 no session → every loader/action refuses (no throw leaks data)', async () => {
  CURRENT = null;
  const refused = async (fn: () => Promise<{ ok: boolean }>) => {
    try {
      return !(await fn()).ok;
    } catch {
      return true; // getAccessScope redirects (mocked to throw) without a session
    }
  };
  assert.ok(await refused(() => spendActions.loadCampaignSpendAction(s.clientId, campaignId)));
  assert.ok(await refused(() => loadCampaignComparison(s.clientId, {}, NOW)));
  assert.ok(await refused(() => loadSalesView(s.clientId, {}, NOW)));
});
