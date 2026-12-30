import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';
import { query } from '../../src/db/client.js';
import { encryptVersioned } from '../../src/crypto.js';
import { runConnectionHealthOnce } from '../../src/connections/health.js';
import { DISCONNECT_AFTER, noteCoexistenceSendFailure } from '../../src/connections/coexistenceHealth.js';
import { COEXISTENCE_DISCONNECTED_TITLE, ownerAttention } from '../../src/connections/types.js';
import { latestFailureCodes } from '../../src/db/repositories/whatsappConnections.js';
import { cleanupTenant, closeDb, seedScenario, type Scenario } from './fixtures.js';

/**
 * saas-ES PR 3b — the health of a coexistence number, against PostgreSQL, with Meta faked:
 *  - checked hourly (token reaches the account, number CONNECTED on CLOUD_API, still on the app);
 *  - one failed cycle counts, TWO in a row = disconnected: «requiere atención», the owner reads
 *    «Abre WhatsApp Business en tu celular para volver a conectar», the MAI team gets the alert;
 *  - a transient failure never counts; a passing cycle clears it and brings the connection back;
 *  - a send that fails with a disconnection code counts at once;
 *  - the contacts + history sync is swept within 24 h, once; past 24 h it expires without a call;
 *  - coexistence rows skip the general 24 h / 6 h passes (which demote on the first failure).
 */

const APP = '1308753707747423';
const ENV: NodeJS.ProcessEnv = { ...process.env, META_APP_ID: APP, META_APP_SECRET: 'fake-secret-coex-health', META_WEBHOOK_VERIFY_TOKEN: 'fake-verify', META_GRAPH_VERSION: 'v25.0', MAI_ENV: undefined };
delete ENV.MAI_ENV;
const officialId = () => BigInt(`0x${randomUUID().replaceAll('-', '').slice(0, 15)}`).toString();

const meta = { onBizApp: true, status: 'CONNECTED', platform: 'CLOUD_API', phoneDown: false, tokenGone: false, calls: [] as string[], syncs: [] as string[] };
let waba = '';
let wabaB = '';
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });
const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
  const u = new URL(String(input instanceof Request ? input.url : input));
  const path = u.pathname.replace(/^\/v\d+\.\d+\//, '');
  const method = init?.method ?? 'GET';
  meta.calls.push(`${method} ${path}`);
  if (path === 'debug_token') {
    if (meta.tokenGone) return json({ data: { is_valid: false, app_id: APP, error: { code: 190, message: 'x' } } });
    return json({ data: { is_valid: true, app_id: APP, type: 'SYSTEM_USER', expires_at: 0, scopes: ['whatsapp_business_management', 'whatsapp_business_messaging'],
      granular_scopes: [{ scope: 'whatsapp_business_management', target_ids: [waba, wabaB] }, { scope: 'whatsapp_business_messaging', target_ids: [waba, wabaB] }] } });
  }
  const [, edge] = path.split('/');
  if (edge === 'smb_app_data') {
    meta.syncs.push(String(JSON.parse(String(init?.body)).sync_type));
    return json({ success: true, request_id: `r-${meta.syncs.length}` });
  }
  if (meta.phoneDown) return json({}, 503);
  const fields = u.searchParams.get('fields') ?? '';
  if (fields === 'is_on_biz_app') return json({ is_on_biz_app: meta.onBizApp });
  if (fields === 'health_status') return json({});
  return json({ id: path, status: meta.status, platform_type: meta.platform, quality_rating: 'GREEN' });
}) as typeof fetch;

let s: Scenario;
let accountId = '';
let apiOnlyId = '';
const health = () => runConnectionHealthOnce({ fetcher, env: ENV });
const due = () => query(`UPDATE inbox_channel_coexistence SET health_checked_at = NULL WHERE account_id = $1`, [accountId]);
const coex = async () => (await query<{ health_failures: number; disconnected_at: Date | null; disconnect_code: string | null; health_checked_at: Date | null; contacts_state: string; history_state: string }>(
  `SELECT * FROM inbox_channel_coexistence WHERE account_id = $1`, [accountId])).rows[0];
const account = async (id = accountId) => (await query<{ state: string; health_issue: string | null; health_token_checked_at: Date | null; health_number_checked_at: Date | null }>(
  `SELECT * FROM inbox_channel_accounts WHERE id = $1`, [id])).rows[0];
const openAlerts = async () => (await query<{ kind: string }>(`SELECT kind FROM ops_alerts WHERE tenant_id=$1 AND subject_ref=$2 AND resolved_at IS NULL`, [s.tenantId, accountId])).rows.map((r) => r.kind);
const ownerTitle = async () => ownerAttention((await latestFailureCodes(s.tenantId, s.clientId)).get(accountId) ?? null).title;

before(async () => {
  s = await seedScenario({});
  waba = officialId();
  wabaB = officialId();
  const insert = async (type: string) => (await query<{ id: string }>(
    `INSERT INTO inbox_channel_accounts(tenant_id,client_id,kind,transport,label,address,state,external_account_id,waba_id,access_token_encrypted,
       last_verified_at,origin,connection_type,webhook_route)
     VALUES($1,$2,'whatsapp','meta','Barbería (prueba)','+573001112233','verification_pending',$3,$4,$5,now(),'embedded_signup',$6,'waba_override') RETURNING id`,
    [s.tenantId, type === 'coexistence' ? s.clientId : s.otherClientId, officialId(), type === 'coexistence' ? waba : wabaB, encryptVersioned('EAAG-fake-coex-health-token-0001'), type])).rows[0].id;
  accountId = await insert('coexistence');
  apiOnlyId = await insert('api_only');
  await query(`INSERT INTO inbox_channel_coexistence(account_id,tenant_id,client_id,contacts_state,history_state) VALUES($1,$2,$3,'requested','requested')`, [accountId, s.tenantId, s.clientId]);
});
beforeEach(() => { Object.assign(meta, { onBizApp: true, status: 'CONNECTED', platform: 'CLOUD_API', phoneDown: false, tokenGone: false }); meta.calls.length = 0; meta.syncs.length = 0; });
after(async () => {
  await query(`DELETE FROM ops_alerts WHERE tenant_id=$1`, [s.tenantId]);
  await cleanupTenant(s.tenantId);
  await closeDb();
});

test('a passing hourly check: counted as healthy; the general 24 h / 6 h passes skip coexistence numbers', async () => {
  await health();
  const c = await coex();
  assert.equal(c.health_failures, 0);
  assert.ok(c.health_checked_at, 'checked');
  const a = await account();
  assert.equal(a.state, 'verification_pending');
  assert.equal(a.health_token_checked_at, null, 'the daily token pass skipped it');
  assert.equal(a.health_number_checked_at, null, 'the 6-hour number pass skipped it');
  assert.ok((await account(apiOnlyId)).health_token_checked_at, 'an «api_only» number still gets the general passes');
  // Not due again within the hour.
  meta.calls.length = 0;
  await health();
  assert.equal((await coex()).health_failures, 0);
});

test(`the number leaves the app: one failed cycle counts, ${DISCONNECT_AFTER} in a row disconnect (owner words + alert); a passing cycle brings it back`, async () => {
  meta.onBizApp = false;
  await due();
  await health();
  assert.equal((await coex()).health_failures, 1);
  assert.equal((await account()).state, 'verification_pending', 'one failure never alarms anyone (an offboarding reconnects in minutes)');
  assert.deepEqual(await openAlerts(), []);

  await due();
  await health();
  const c = await coex();
  assert.equal(c.health_failures, 2);
  assert.ok(c.disconnected_at);
  assert.equal(c.disconnect_code, 'coexistence_off');
  const a = await account();
  assert.equal(a.state, 'attention');
  assert.equal(a.health_issue, `${COEXISTENCE_DISCONNECTED_TITLE}.`);
  assert.deepEqual(await openAlerts(), ['coexistence_disconnected']);
  assert.equal(await ownerTitle(), 'Abre WhatsApp Business en tu celular para volver a conectar');

  // Still failing: still checked hourly, the owner keeps the same words, one alert.
  await due();
  await health();
  assert.equal(await ownerTitle(), COEXISTENCE_DISCONNECTED_TITLE);
  assert.deepEqual(await openAlerts(), ['coexistence_disconnected']);

  // A transient failure (Meta down) never counts and never changes the words.
  meta.onBizApp = true;
  meta.phoneDown = true;
  const before = (await coex()).health_failures;
  await due();
  await health();
  assert.equal((await coex()).health_failures, before);
  assert.equal(await ownerTitle(), COEXISTENCE_DISCONNECTED_TITLE);

  // Back on the app: the connection comes back by itself and the alert closes.
  meta.phoneDown = false;
  await due();
  await health();
  const back = await coex();
  assert.deepEqual([back.health_failures, back.disconnected_at, back.disconnect_code], [0, null, null]);
  const a2 = await account();
  assert.deepEqual([a2.state, a2.health_issue], ['verification_pending', null]);
  assert.deepEqual(await openAlerts(), []);
});

test('lost access to the account (token / partner removed) counts like the number leaving the app', async () => {
  meta.tokenGone = true;
  await due();
  await health();
  await due();
  await health();
  assert.ok((await coex()).disconnected_at);
  assert.equal((await account()).state, 'attention');
  meta.tokenGone = false;
  await due();
  await health();
  assert.equal((await account()).state, 'verification_pending');
  await query(`UPDATE ops_alerts SET resolved_at = now() WHERE tenant_id=$1 AND resolved_at IS NULL`, [s.tenantId]);
});

test('a send that fails because of a disconnection counts at once; any other send failure does not', async () => {
  await noteCoexistenceSendFailure({ tenantId: s.tenantId, clientId: s.clientId, accountId, metaCode: 131047 }); // window closed: not a disconnection
  await noteCoexistenceSendFailure({ tenantId: s.tenantId, clientId: s.clientId, accountId, metaCode: null });
  assert.equal((await coex()).health_failures, 0);
  await noteCoexistenceSendFailure({ tenantId: s.tenantId, clientId: s.clientId, accountId, metaCode: 131031 });
  const c = await coex();
  assert.equal(c.health_failures, 1, 'counted immediately');
  assert.equal(c.health_checked_at, null, 'and the next hourly check is brought forward');
  await noteCoexistenceSendFailure({ tenantId: s.tenantId, clientId: s.clientId, accountId, metaCode: 190 });
  assert.ok((await coex()).disconnected_at, 'two in a row → disconnected');
  assert.deepEqual(await openAlerts(), ['coexistence_disconnected']);
  // A new-number connection is never counted here.
  await noteCoexistenceSendFailure({ tenantId: s.tenantId, clientId: s.otherClientId, accountId: apiOnlyId, metaCode: 131031 });
  assert.equal((await account(apiOnlyId)).state, 'verification_pending');
  await due();
  await health(); // healthy again → back
  assert.equal((await account()).state, 'verification_pending');
});

test('the 24-hour sync: swept once when the signup could not ask; past 24 h it expires without calling Meta', async () => {
  await query(`UPDATE inbox_channel_coexistence SET contacts_state='not_requested', history_state='not_requested', authorized_at=now()-interval '2 hours' WHERE account_id=$1`, [accountId]);
  await health();
  assert.deepEqual(meta.syncs, ['smb_app_state_sync', 'history']);
  assert.deepEqual([(await coex()).contacts_state, (await coex()).history_state], ['requested', 'requested']);
  await health();
  assert.equal(meta.syncs.length, 2, 'never twice');

  await query(`UPDATE inbox_channel_coexistence SET contacts_state='not_requested', history_state='not_requested', authorized_at=now()-interval '25 hours' WHERE account_id=$1`, [accountId]);
  meta.syncs.length = 0;
  await health();
  assert.deepEqual(meta.syncs, [], 'past the window Meta is not called');
  assert.deepEqual([(await coex()).contacts_state, (await coex()).history_state], ['expired', 'expired']);
});
