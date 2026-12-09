import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { pool, query } from '../../src/db/client.js';
import { startChannelOnboarding } from '../../src/db/repositories/inboxChannels.js';
import {
  OWN_TABLE, REFERENCES, runMetaWizardCleanup, WizardCleanupRefused, type MetaWizardTarget,
} from '../../src/saas/metaWizardCleanup.js';
import { cleanupTenant, closeDb, seedMember, seedScenario } from './fixtures.js';

/**
 * The one-off cleanup of the 2 «Canales» wizard accounts, against a reproduction made by the very
 * function the wizard called (startChannelOnboarding): two clients, one abandoned wizard each, plus
 * an unrelated manual (2.4) connection that must survive.
 */
const tenants: string[] = [];
after(async () => { for (const t of tenants) await cleanupTenant(t); await closeDb(); });

async function addClient(tenantId: string, name: string): Promise<string> {
  return (await query<{ id: string }>(`INSERT INTO clients (tenant_id, name) VALUES ($1, $2) RETURNING id`, [tenantId, name])).rows[0].id;
}

async function reproduce() {
  const s = await seedScenario();
  tenants.push(s.tenantId);
  const actor = await seedMember(s.tenantId, { role: 'admin' });
  const demos = await addClient(s.tenantId, 'Demos');
  const gallery = s.clientId;
  const a1 = await startChannelOnboarding({ tenantId: s.tenantId, clientId: demos, actorUserId: actor, kind: 'whatsapp', situation: 'business_app' });
  const a2 = await startChannelOnboarding({ tenantId: s.tenantId, clientId: gallery, actorUserId: actor, kind: 'whatsapp', situation: 'business_app' });
  assert.ok(a1 && a2);
  // A real 2.4 connection of the same client: not a target, must be left exactly as it is.
  const manual = (await query<{ id: string }>(
    `INSERT INTO inbox_channel_accounts (tenant_id, client_id, kind, transport, label, state, origin, external_account_id, waba_id)
     VALUES ($1, $2, 'whatsapp', 'meta', 'Manual', 'verification_pending', 'manual', $3, '999')
     RETURNING id`, [s.tenantId, gallery, String(Date.now()).slice(-12)])).rows[0].id;
  const US = `'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'`;
  const rows = (await query<{ id: string; client_id: string; created_at: string; onboarding_id: string; onboarding_created_at: string }>(
    `SELECT a.id, a.client_id, to_char(a.created_at AT TIME ZONE 'UTC', ${US}) AS created_at,
            o.id AS onboarding_id, to_char(o.created_at AT TIME ZONE 'UTC', ${US}) AS onboarding_created_at
       FROM inbox_channel_accounts a JOIN inbox_channel_onboarding o ON o.account_id = a.id
      WHERE a.tenant_id = $1 AND a.origin IS NULL ORDER BY a.created_at`, [s.tenantId])).rows;
  assert.equal(rows.length, 2);
  const target: MetaWizardTarget = {
    tenantId: s.tenantId,
    accounts: rows.map((r) => ({ id: r.id, clientId: r.client_id, createdAt: r.created_at })),
    onboarding: rows.map((r) => ({ id: r.onboarding_id, accountId: r.id, createdAt: r.onboarding_created_at })),
  };
  return { s, target, manual, gallery };
}

const snapshot = async (tenantId: string) => ({
  accounts: (await query(`SELECT * FROM inbox_channel_accounts WHERE tenant_id = $1 ORDER BY id`, [tenantId])).rows,
  onboarding: (await query(`SELECT * FROM inbox_channel_onboarding WHERE tenant_id = $1 ORDER BY id`, [tenantId])).rows,
  clients: (await query(`SELECT id, name FROM clients WHERE tenant_id = $1 ORDER BY id`, [tenantId])).rows,
});

test('every table that can point at an account is in REFERENCES (a new one must be added before the cleanup can run)', async () => {
  const fks = (await query<{ t: string; c: string }>(
    `SELECT con.conrelid::regclass::text AS t, att.attname AS c
       FROM pg_constraint con
       JOIN LATERAL unnest(con.conkey) WITH ORDINALITY k(attnum, ord) ON true
       JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = k.attnum
      WHERE con.contype = 'f' AND con.confrelid = 'inbox_channel_accounts'::regclass AND k.ord = 1`)).rows;
  const cols = (await query<{ t: string; c: string }>(
    `SELECT table_name AS t, column_name AS c FROM information_schema.columns
      WHERE table_schema = 'public' AND column_name IN ('account_id', 'channel_account_id', 'inbox_channel_account_id')`)).rows;
  const listed = new Set([...REFERENCES, OWN_TABLE].map((r) => `${r.table}.${r.column}`));
  const missing = [...new Set([...fks, ...cols].map((r) => `${r.t}.${r.c}`))].filter((k) => !listed.has(k)).sort();
  assert.deepEqual(missing, []);
});

test('dry-run (the default) finds exactly 2 / 2 with nothing pointing at them, and changes nothing', async () => {
  const { s, target } = await reproduce();
  const before = await snapshot(s.tenantId);
  const r = await runMetaWizardCleanup(pool, target, { apply: false });
  assert.equal(r.mode, 'dry-run');
  assert.equal(r.refusal, null);
  assert.deepEqual([r.before.accounts, r.before.onboarding, r.before.onboardingOfTargets, r.before.alerts], [2, 2, 2, 0]);
  assert.deepEqual(r.before.references, {});
  assert.deepEqual(await snapshot(s.tenantId), before);
});

test('apply deletes exactly the 2 wizard rows and the 2 accounts, and leaves the manual connection and the clients as they were', async () => {
  const { s, target, manual } = await reproduce();
  const before = await snapshot(s.tenantId);
  const r = await runMetaWizardCleanup(pool, target, { apply: true });
  assert.deepEqual(r.deleted, { onboarding: 2, accounts: 2 });
  assert.deepEqual([r.after!.accounts, r.after!.onboarding, r.after!.onboardingOfTargets], [0, 0, 0]);
  assert.equal(r.after!.otherAccounts, r.before.otherAccounts);
  assert.equal(r.after!.otherOnboarding, r.before.otherOnboarding);
  const now = await snapshot(s.tenantId);
  assert.deepEqual(now.accounts, before.accounts.filter((a) => a.id === manual));
  assert.deepEqual(now.onboarding, []);
  assert.deepEqual(now.clients, before.clients);
});

test('a second run refuses and changes nothing (already clean)', async () => {
  const { s, target } = await reproduce();
  await runMetaWizardCleanup(pool, target, { apply: true });
  const clean = await snapshot(s.tenantId);
  await assert.rejects(runMetaWizardCleanup(pool, target, { apply: true }), (e) => e instanceof WizardCleanupRefused && /expected 2 accounts .* found 0/.test(e.message));
  assert.match((await runMetaWizardCleanup(pool, target, { apply: false })).refusal ?? '', /found 0/);
  assert.deepEqual(await snapshot(s.tenantId), clean);
});

test('anything unexpected — a row pointing at the account, a Meta identity, an extra wizard row, an alert, another tenant — refuses with nothing changed', async () => {
  const event = await reproduce();
  await query(`INSERT INTO inbox_channel_events (tenant_id, client_id, account_id, provider_event_id, kind, occurred_at)
               VALUES ($1, $2, $3, 'wamid.test', 'message', now())`,
    [event.s.tenantId, event.target.accounts[1].clientId, event.target.accounts[1].id]);
  let before = await snapshot(event.s.tenantId);
  await assert.rejects(runMetaWizardCleanup(pool, event.target, { apply: true }), /rows point at the accounts: inbox_channel_events\.account_id=1/);
  assert.deepEqual(await snapshot(event.s.tenantId), before);

  const linked = await reproduce();
  await query(`UPDATE inbox_channel_accounts SET external_account_id = $1, waba_id = '1' WHERE id = $2`, [String(Date.now()).slice(-11), linked.target.accounts[0].id]);
  before = await snapshot(linked.s.tenantId);
  await assert.rejects(runMetaWizardCleanup(pool, linked.target, { apply: true }), /expected 2 accounts .* found 1/);
  assert.deepEqual(await snapshot(linked.s.tenantId), before);

  const extra = await reproduce();
  await query(`UPDATE inbox_channel_onboarding SET status = 'completed' WHERE id = $1`, [extra.target.onboarding[0].id]);
  await query(`INSERT INTO inbox_channel_onboarding (tenant_id, client_id, account_id) VALUES ($1, $2, $3)`,
    [extra.s.tenantId, extra.target.accounts[0].clientId, extra.target.accounts[0].id]);
  before = await snapshot(extra.s.tenantId);
  await assert.rejects(runMetaWizardCleanup(pool, extra.target, { apply: true }), /expected 2 wizard rows .* found 1/);
  assert.deepEqual(await snapshot(extra.s.tenantId), before);

  const alerted = await reproduce();
  await query(`INSERT INTO ops_alerts (tenant_id, client_id, kind, severity, subject_ref, dedupe_key, environment)
               VALUES ($1, $2, 'connection_attention', 'warning', $3, $4, 'staging')`,
    [alerted.s.tenantId, alerted.gallery, alerted.target.accounts[1].id, 'test:' + randomUUID()]);
  before = await snapshot(alerted.s.tenantId);
  await assert.rejects(runMetaWizardCleanup(pool, alerted.target, { apply: true }), /1 open alert\(s\) name the accounts/);
  assert.deepEqual(await snapshot(alerted.s.tenantId), before);

  const otherTenant = await reproduce();
  await assert.rejects(runMetaWizardCleanup(pool, { ...otherTenant.target, tenantId: randomUUID() }, { apply: true }), /expected 2 accounts .* found 0/);
});
