import { strict as assert } from 'node:assert';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { after, test } from 'node:test';
import { pool, query } from '../../src/db/client.js';
import { encrypt } from '../../src/crypto.js';
import { setClientModuleEnabled } from '../../src/db/repositories/clientModules.js';
import { insertSignupSession, recordSignupSessionLog } from '../../src/db/repositories/whatsappSignup.js';
import { parseMetaCoexistenceEvents } from '../../src/inboxChannels/coexistenceWebhook.js';
import { ingestMetaCoexistenceEvent, processPendingCoexistenceEvents } from '../../src/inboxChannels/coexistenceIngress.js';
import { ingestMetaPayload } from '../../src/inboxChannels/ingress.js';
import { countCoexistenceFailure } from '../../src/connections/coexistenceHealth.js';
import { paceWhatsappSend } from '../../src/connections/sendPace.js';
import { CoexCleanupRefused, NOT_DELETED, STEPS, runCoexTestCleanup } from '../../src/saas/coexTestCleanup.js';
import { cleanupTenant, closeDb, seedMember, seedScenario } from './fixtures.js';

/**
 * saas-ES 3 — the staging cleanup of one coexistence test line, against a line driven through the
 * real receivers with the payload fixtures of test/fixtures/meta-coexistence (history, echoes with
 * edit + revoke, live messages, contact sync, unsupported), plus a signup session log, a connection
 * health failure (log + alert), the watcher row and the send pacer. The proof: after `apply`, EVERY
 * table of the database holds exactly the rows it held before the line existed — while a second
 * coexistence line of another client, fed the same way, is untouched.
 */
const STAGING = { MAI_ENV: 'staging' } as NodeJS.ProcessEnv;
const tenants: string[] = [];
after(async () => { for (const t of tenants) await cleanupTenant(t); await closeDb(); });

const officialId = () => BigInt(`0x${randomUUID().replaceAll('-', '').slice(0, 15)}`).toString();
let n = 0;
const number = () => `57301${String(Date.now()).slice(-4)}${String(++n).padStart(3, '0')}`;
const nowTs = () => Math.floor(Date.now() / 1000);

interface Line { tenantId: string; clientId: string; accountId: string; waba: string; phone: string; business: string; customer: string; customer2: string; owner: string }

async function client(): Promise<{ tenantId: string; clientId: string; owner: string; siteId: string; staffId: string; serviceId: string }> {
  const s = await seedScenario({ enableCrm: true });
  tenants.push(s.tenantId);
  await setClientModuleEnabled({ tenantId: s.tenantId, clientId: s.clientId, moduleKey: 'inbox', enabled: true });
  const owner = await seedMember(s.tenantId, { role: 'member', clientId: s.clientId, clientRole: 'owner' });
  return { tenantId: s.tenantId, clientId: s.clientId, owner, siteId: s.siteId, staffId: s.staffA, serviceId: s.serviceHaircut };
}

async function connect(c: { tenantId: string; clientId: string; owner: string }): Promise<Line> {
  const phone = officialId(), waba = officialId(), business = number();
  const a = (await query<{ id: string }>(
    `INSERT INTO inbox_channel_accounts(tenant_id,client_id,kind,transport,label,address,state,external_account_id,waba_id,
       access_token_encrypted,last_verified_at,catalog_authorized_at,origin,connection_type)
     VALUES($1,$2,'whatsapp','meta','Coexistencia (prueba)',$3,'verification_pending',$4,$5,$6,now()-interval '1 minute',now(),'embedded_signup','coexistence') RETURNING id`,
    [c.tenantId, c.clientId, `+${business}`, phone, waba, encrypt('test-only-token')])).rows[0];
  await query(`INSERT INTO inbox_channel_coexistence(account_id,tenant_id,client_id) VALUES($1,$2,$3)`, [a.id, c.tenantId, c.clientId]);
  return { ...c, accountId: a.id, waba, phone, business, customer: number(), customer2: number() };
}

function fixture(name: string, l: Line, extra: Record<string, string> = {}): unknown {
  const ts = nowTs();
  const values: Record<string, string> = {
    WABA: l.waba, PHONE_ID: l.phone, BUSINESS: l.business, CUSTOMER: l.customer, CUSTOMER2: l.customer2,
    TS: String(ts), TS_LATER: String(ts + 5), TS_OLD: String(ts - 40 * 86_400), ID: randomUUID(), ...extra,
  };
  const raw = readFileSync(new URL(`../fixtures/meta-coexistence/${name}.json`, import.meta.url), 'utf8');
  return JSON.parse(raw.replace(/\{\{([A-Z0-9_]+)\}\}/g, (_, k: string) => values[k] ?? `{{${k}}}`));
}

async function deliver(payload: unknown): Promise<void> {
  for (const event of parseMetaCoexistenceEvents(payload)) await ingestMetaCoexistenceEvent(event);
  const r = await ingestMetaPayload(payload);
  assert.equal(r.retry, false);
}
const drain = async () => { await query(`UPDATE inbox_channel_sync_events SET available_at = now() WHERE state = 'pending'`); return processPendingCoexistenceEvents(100); };

/** Everything a real test line leaves behind, through the real code paths. */
async function useLine(l: Line): Promise<void> {
  // The signup: a staging-blocked attempt (no account yet) and the one that connected.
  const blocked = await insertSignupSession({ tenantId: l.tenantId, clientId: l.clientId, actorUserId: l.owner, nonceHash: createHash('sha256').update(randomUUID()).digest('hex'), expiresAt: new Date(Date.now() + 600_000), path: 'coexistence' });
  await recordSignupSessionLog(blocked, { event: 'CANCEL', step: 'PHONE_NUMBER_SETUP' });
  const done = await insertSignupSession({ tenantId: l.tenantId, clientId: l.clientId, actorUserId: l.owner, nonceHash: createHash('sha256').update(randomUUID()).digest('hex'), expiresAt: new Date(Date.now() + 600_000), path: 'coexistence' });
  await query(`UPDATE whatsapp_signup_sessions SET status='done', outcome='connected', account_id=$1, finished_at=now() WHERE id=$2`, [l.accountId, done]);
  // Live chat, then the history (both phases), echoes with an edit and a deletion, contacts, unsupported.
  await deliver(fixture('live-text', l));
  await deliver(fixture('history-phase0-chunk1', l));
  await deliver(fixture('history-phase2-final', l));
  const echo = fixture('echo-text', l) as { entry: { changes: { value: { message_echoes: { id: string }[] } }[] }[] };
  await deliver(echo);
  await deliver(fixture('echo-image', l));
  await drain();
  const original = echo.entry[0].changes[0].value.message_echoes[0].id;
  await deliver(fixture('echo-edit', l, { ORIGINAL: original }));
  await deliver(fixture('echo-revoke', l, { ORIGINAL: original }));
  await deliver(fixture('contacts-add', l));
  await deliver(fixture('contacts-add', l, { CUSTOMER2: number() }));
  await deliver(fixture('contacts-remove', l));
  await deliver(fixture('unsupported-131060', l));
  await drain();
  await drain();
  // An echo edit whose original never comes: after its retries it waits (pending table + a notice).
  await deliver(fixture('echo-edit', l, { ORIGINAL: `wamid.never.${randomUUID()}` }));
  for (let i = 0; i < 3; i++) await drain();
  // Health: two failed cycles → disconnected (connection log + alert); the watcher row; the pacer.
  await countCoexistenceFailure({ tenant_id: l.tenantId, client_id: l.clientId, id: l.accountId }, 'coexistence_off', 'test');
  await countCoexistenceFailure({ tenant_id: l.tenantId, client_id: l.clientId, id: l.accountId }, 'coexistence_off', 'test');
  await query(`INSERT INTO entry_watch_state (scope, subject_ref, tenant_id, client_id, account_id, status, observed)
               VALUES ('phone_override', $1, $2, $3, $4, 'ok', '{}'::jsonb)`, [l.phone, l.tenantId, l.clientId, l.accountId]);
  await paceWhatsappSend(l.phone);
}

/** Row count of every table in the database. */
async function everyTable(): Promise<Record<string, number>> {
  const tables = (await query<{ t: string }>(
    `SELECT table_name AS t FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY 1`)).rows;
  const out: Record<string, number> = {};
  for (const { t } of tables) out[t] = Number((await query<{ n: string }>(`SELECT count(*) AS n FROM "${t}"`)).rows[0].n);
  return out;
}
const changed = (a: Record<string, number>, b: Record<string, number>) =>
  Object.keys({ ...a, ...b }).filter((k) => a[k] !== b[k]).map((k) => `${k}: ${a[k]} → ${b[k]}`);

test('every table that can point at the line\'s rows is deleted by a step or explicitly guarded', async () => {
  const parents = ['inbox_channel_accounts', 'conversations', 'contacts', 'handoff_messages', 'opportunities', 'agent_turns', 'outbound_events', 'outbound_deliveries', 'ops_alerts'];
  const fks = (await query<{ t: string; p: string }>(
    `SELECT DISTINCT con.conrelid::regclass::text AS t, con.confrelid::regclass::text AS p FROM pg_constraint con
      WHERE con.contype = 'f' AND con.confrelid::regclass::text = ANY($1)`, [parents])).rows;
  const cols = (await query<{ t: string }>(
    `SELECT DISTINCT c.table_name AS t FROM information_schema.columns c JOIN information_schema.tables t USING (table_schema, table_name)
      WHERE c.table_schema = 'public' AND t.table_type = 'BASE TABLE' AND c.column_name IN ('account_id', 'channel_account_id', 'inbox_channel_account_id')`)).rows;
  const known = new Set([...STEPS.map((s) => s.table), ...NOT_DELETED]);
  const missing = [...new Set([...fks.map((r) => r.t), ...cols.map((r) => r.t)])].filter((t) => !known.has(t)).sort();
  assert.deepEqual(missing, [], 'add the table to STEPS (or to NOT_DELETED with a guard) in src/saas/coexTestCleanup.ts');
});

test('dry-run changes nothing; apply leaves every table exactly as before the line, keeps the client and its Dueño, and never touches another line', async () => {
  // Another client's coexistence line, used the same way: must survive untouched.
  const control = await connect(await client());
  await useLine(control);
  const c = await client();
  const before = await everyTable();
  const line = await connect(c);
  await useLine(line);
  const used = await everyTable();
  // The line really reached the tables this cleanup exists for.
  for (const t of ['handoff_messages', 'conversations', 'contacts', 'contact_identities', 'inbox_channel_sync_events', 'inbox_channel_pending_updates', 'inbox_channel_events', 'inbox_channel_app_contacts', 'inbox_channel_connection_log', 'whatsapp_signup_sessions', 'ops_alerts']) {
    assert.ok(used[t] > before[t], `the line wrote nothing to ${t}`);
  }

  const dry = await runCoexTestCleanup(pool, { clientId: line.clientId, accountId: line.accountId }, { apply: false, env: STAGING });
  assert.equal(dry.mode, 'dry-run');
  assert.equal(dry.refusal, null);
  assert.ok(dry.before.target.handoff_messages > 0 && dry.before.target.contacts > 0 && dry.before.target.inbox_channel_accounts === 1);
  assert.deepEqual(changed(used, await everyTable()), [], 'dry-run wrote something');

  const r = await runCoexTestCleanup(pool, { clientId: line.clientId, accountId: line.accountId }, { apply: true, env: STAGING });
  assert.equal(r.mode, 'apply');
  for (const s of STEPS) assert.equal(r.deleted![s.table], dry.before.target[s.table], `${s.table}: deleted ≠ counted`);
  assert.deepEqual(changed(before, await everyTable()), [], 'some table does not hold exactly its rows from before the line');
  assert.equal((await query(`SELECT 1 FROM clients WHERE id = $1`, [line.clientId])).rowCount, 1, 'the client stays');
  assert.equal((await query(`SELECT 1 FROM tenant_members WHERE user_id = $1`, [line.owner])).rowCount, 1, 'the Dueño stays');
  assert.equal((await query(`SELECT 1 FROM inbox_channel_accounts WHERE id = $1`, [control.accountId])).rowCount, 1, 'the other line stays');

  // A second run finds nothing to delete and refuses (the connection is gone).
  await assert.rejects(runCoexTestCleanup(pool, { clientId: line.clientId, accountId: line.accountId }, { apply: true, env: STAGING }),
    (e) => e instanceof CoexCleanupRefused && /coexistence_account=1, found 0/.test(e.message));
});

test('it refuses with nothing changed: outside staging, a non-coexistence or foreign account, another connection, data not from the line, an appointment', async () => {
  const c = await client();
  const line = await connect(c);
  await useLine(line);
  const t = { clientId: line.clientId, accountId: line.accountId };
  const refuses = async (env: NodeJS.ProcessEnv, re: RegExp, target = t) => {
    const snap = await everyTable();
    assert.match((await runCoexTestCleanup(pool, target, { apply: false, env })).refusal ?? '', re);
    await assert.rejects(runCoexTestCleanup(pool, target, { apply: true, env }), (e) => e instanceof CoexCleanupRefused && re.test(e.message));
    assert.deepEqual(changed(snap, await everyTable()), []);
  };

  await refuses({} as NodeJS.ProcessEnv, /MAI_ENV must be exactly "staging"/);
  await refuses({ MAI_ENV: 'production' } as NodeJS.ProcessEnv, /MAI_ENV must be exactly "staging"/);
  await refuses({ MAI_ENV: 'staging', RAILWAY_ENVIRONMENT_NAME: 'production' } as NodeJS.ProcessEnv, /RAILWAY_ENVIRONMENT_NAME is production/);
  await assert.rejects(runCoexTestCleanup(pool, { clientId: 'x', accountId: line.accountId }, { apply: false, env: STAGING }), /must be UUIDs/);

  // The account of another client.
  const other = await connect(await client());
  await refuses(STAGING, /coexistence_account=1, found 0/, { clientId: line.clientId, accountId: other.accountId });

  // Not a coexistence connection.
  await query(`UPDATE inbox_channel_accounts SET connection_type = 'api_only' WHERE id = $1`, [line.accountId]);
  await refuses(STAGING, /coexistence_account=1, found 0/);
  await query(`UPDATE inbox_channel_accounts SET connection_type = 'coexistence' WHERE id = $1`, [line.accountId]);

  // A contact typed by hand (not from a line conversation nor the phone's address book).
  const k = (await query<{ id: string }>(`INSERT INTO contacts (tenant_id, client_id, channel, channel_user_id) VALUES ($1, $2, 'whatsapp', $3) RETURNING id`,
    [c.tenantId, c.clientId, number()])).rows[0].id;
  await refuses(STAGING, /contacts_not_from_line=0, found 1/);
  await query(`DELETE FROM contacts WHERE id = $1`, [k]);

  // An appointment.
  const appt = (await query<{ id: string }>(
    `INSERT INTO appointments (tenant_id, client_id, site_id, staff_id, service_id, start_at, service_end_at, blocked_from, blocked_until,
       service_name_snapshot, duration_min_snapshot, status, origin, created_by_type)
     VALUES ($1,$2,$3,$4,$5,now()+interval '1 day',now()+interval '1 day 30 minutes',now()+interval '1 day',now()+interval '1 day 30 minutes','Corte',30,'confirmed','internal','agent') RETURNING id`,
    [c.tenantId, c.clientId, c.siteId, c.staffId, c.serviceId])).rows[0].id;
  await refuses(STAGING, /appointments=0, found 1/);
  await query(`DELETE FROM appointments WHERE id = $1`, [appt]);

  // Another connection of the same client (last: the client is then no longer a one-line client).
  await connect(c);
  await refuses(STAGING, /other_connections=0, found 1/);
});
