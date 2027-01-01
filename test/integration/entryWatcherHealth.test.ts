import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';
import { query } from '../../src/db/client.js';
import { encrypt } from '../../src/crypto.js';
import { runEntryWatcherOnce, type WatchFinding } from '../../src/watcher/entryWatcher.js';
import { runAlertNotifierOnce } from '../../src/alerts/notify.js';
import { clearRecordedAlertEmails, recordedAlertEmails } from '../../src/alerts/mailer.js';
import { computeHealth } from '../../src/health/signals.js';
import { FAILING_RUNS, resetHealthMonitorForTests, runHealthMonitorOnce } from '../../src/health/monitor.js';
import { beat } from '../../src/ops/heartbeat.js';
import { cleanupTenant, closeDb, seedScenario, type Scenario } from './fixtures.js';

/**
 * saas-2.7 — the entry watcher against a FAKE Meta (a fetcher handed to it; nothing reaches the
 * network) and the expanded health signals.
 *
 * Watcher scenarios (design saas-1 §5.4): unchanged; override removed; override pointing elsewhere;
 * an override that should not exist; the MAI app unsubscribed from the account; the app's general
 * URL changed; the `messages` field removed; Meta unreadable 3 runs in a row; a staging block (never
 * an alert); inert without Meta. Plus «one alert, one email, no repeat within the cooldown» and
 * «restored → resolved». The watcher only ever GETs.
 *
 * Health: watcher ok / changed / stale / inert; the turn queue late; ingestion enforced in production
 * and reported-only in staging; production's old body fields kept; the monitor raising
 * `health_failing` after FAILING_RUNS and resolving it, but never for a watcher change alone (that
 * change has its own alert: one incident, one email — stop point B).
 */

const APP = String(Math.floor(1e12 + Math.random() * 8e12));
const PHONE_OVERRIDE = String(Math.floor(1e15 + Math.random() * 8e15));
const PHONE_APP = String(Math.floor(1e15 + Math.random() * 8e15));
const WABA = String(Math.floor(1e11 + Math.random() * 8e11));
const TOKEN = 'EAAfakeWatcherTokenForIntegration0123456789';
const OWN = 'https://mai.test/api/inbox-channels/meta';
const N8N = 'https://mai-n8n.example.com/webhook/0f1e2d3c-whatsapp/webhook';
const ENV = {
  META_APP_ID: APP, META_APP_SECRET: 'fake-secret', META_WEBHOOK_VERIFY_TOKEN: 'fake-verify', META_GRAPH_VERSION: 'v25.0',
  ENCRYPTION_KEY: process.env.ENCRYPTION_KEY, MAI_PUBLIC_URL: 'https://mai.test',
} as NodeJS.ProcessEnv;

const meta = {
  overrides: new Map<string, string | null>(),
  wabaOverride: null as string | null,
  subscribed: true,
  app: { present: true, active: true, callback: N8N, fields: ['messages', 'message_template_status_update'] },
  down: false,
  calls: [] as Array<{ method: string; path: string }>,
};
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
  const u = new URL(String(input instanceof Request ? input.url : input));
  const path = u.pathname.replace(/^\/v25\.0\//, '');
  meta.calls.push({ method: init?.method ?? 'GET', path });
  if (meta.down) return reply(500, {});
  if (path === `${APP}/subscriptions`) {
    return reply(200, { data: meta.app.present ? [{ object: 'whatsapp_business_account', callback_url: meta.app.callback, active: meta.app.active, fields: meta.app.fields.map((name) => ({ name, version: 'v25.0' })) }] : [] });
  }
  const auth = (init?.headers as Record<string, string> | undefined)?.Authorization;
  if (auth !== `Bearer ${TOKEN}`) return reply(401, { error: { code: 190 } });
  if ((path === PHONE_OVERRIDE || path === PHONE_APP) && u.searchParams.get('fields') === 'webhook_configuration') {
    const phone = meta.overrides.get(path);
    return reply(200, { webhook_configuration: { application: meta.app.callback, ...(phone ? { phone_number: phone } : {}), ...(meta.wabaOverride ? { whatsapp_business_account: meta.wabaOverride } : {}) }, id: path });
  }
  if (path === `${WABA}/subscribed_apps`) return reply(200, { data: meta.subscribed ? [{ whatsapp_business_api_data: { id: APP, name: 'MAI', link: 'https://x' } }] : [{ whatsapp_business_api_data: { id: '42', name: 'other' } }] });
  return reply(400, { error: { code: 100 } });
}) as typeof fetch;

let s: Scenario;
const acct: Record<string, string> = {};

before(async () => {
  s = await seedScenario({});
  const mk = async (phone: string, route: 'app' | 'phone_override') =>
    (await query<{ id: string }>(
      `INSERT INTO inbox_channel_accounts (tenant_id, client_id, kind, transport, label, state, origin, external_account_id, waba_id, access_token_encrypted, webhook_route)
       VALUES ($1, $2, 'whatsapp', 'meta', 'Prueba', 'verification_pending', 'manual', $3, $4, $5, $6) RETURNING id`,
      [s.tenantId, s.clientId, phone, WABA, encrypt(TOKEN), route])).rows[0].id;
  acct.override = await mk(PHONE_OVERRIDE, 'phone_override');
  acct.app = await mk(PHONE_APP, 'app');
  await query(`INSERT INTO ops_alert_recipients (scope, email) VALUES ('mai_team', 'guardia@mai.test') ON CONFLICT DO NOTHING`);
});

beforeEach(() => {
  meta.overrides = new Map([[PHONE_OVERRIDE, OWN], [PHONE_APP, null]]);
  meta.wabaOverride = null;
  meta.subscribed = true;
  meta.app = { present: true, active: true, callback: N8N, fields: ['messages', 'message_template_status_update'] };
  meta.down = false;
  meta.calls = [];
});

after(async () => {
  await query(`DELETE FROM ops_alerts WHERE tenant_id IS NULL AND subject_ref LIKE $1`, [`app_subscription:${APP}%`]);
  await query(`DELETE FROM entry_watch_state WHERE scope = 'app_subscription' AND subject_ref = $1`, [APP]);
  await query(`DELETE FROM ops_heartbeats WHERE name IN ('entry_watcher')`);
  await query(`DELETE FROM ops_alert_recipients WHERE scope = 'mai_team' AND email = 'guardia@mai.test'`);
  await query(`DELETE FROM ops_alerts WHERE tenant_id IS NULL AND kind = 'health_failing' AND subject_ref = 'health'`);
  await cleanupTenant(s.tenantId);
  await closeDb();
});

const mine = (fs: WatchFinding[]) => fs.filter((f) => [PHONE_OVERRIDE, PHONE_APP, WABA, APP].includes(f.subjectRef));
const summary = (fs: WatchFinding[]) => mine(fs).map((f) => `${f.scope}:${f.subjectRef === APP ? 'app' : f.subjectRef === WABA ? 'waba' : f.subjectRef === PHONE_OVERRIDE ? 'override' : 'plain'}=${f.status}${f.reason ? `/${f.reason}` : ''}`).sort();
const openAlerts = async () =>
  (await query<{ id: string; subject_ref: string; severity: string; count: number; tenant_id: string | null; detail: Record<string, unknown> }>(
    `SELECT id, subject_ref, severity, count, tenant_id, detail FROM ops_alerts
      WHERE kind = 'entry_changed' AND resolved_at IS NULL AND (tenant_id = $1 OR subject_ref LIKE $2) ORDER BY first_at`,
    [s.tenantId, `app_subscription:${APP}%`])).rows;

test('inert without the base Meta variables: no call at all', async () => {
  const r = await runEntryWatcherOnce({ env: { MAI_PUBLIC_URL: 'https://mai.test' }, fetcher });
  assert.deepEqual(r, { configured: false, findings: [] });
  assert.equal(meta.calls.length, 0);
});

test('unchanged: every subject ok, only GETs, the override check stamped, no alert', async () => {
  const r = await runEntryWatcherOnce({ env: ENV, fetcher });
  assert.deepEqual(summary(r.findings), ['app_subscription:app=ok', 'phone_override:override=ok', 'phone_override:plain=ok', 'waba_subscription:waba=ok']);
  assert.ok(meta.calls.every((c) => c.method === 'GET'), 'read-only');
  assert.equal(meta.calls.filter((c) => c.path === `${WABA}/subscribed_apps`).length, 1, 'one account, read once');
  const st = (await query<{ webhook_override_checked_at: Date | null }>(`SELECT webhook_override_checked_at FROM inbox_channel_accounts WHERE id=$1`, [acct.override])).rows[0];
  assert.ok(st.webhook_override_checked_at);
  assert.deepEqual(await openAlerts(), []);
  const stored = (await query<{ observed: Record<string, unknown> }>(`SELECT observed FROM entry_watch_state WHERE scope='app_subscription' AND subject_ref=$1`, [APP])).rows[0];
  assert.equal(stored.observed.url, 'n8n');
  assert.ok(!JSON.stringify(stored).includes('mai-n8n.example.com'), 'never the URL in clear');
});

test('override removed → one critical alert, ONE email, no repeat within the cooldown; restored → resolved', async () => {
  clearRecordedAlertEmails();
  meta.overrides.set(PHONE_OVERRIDE, null);
  const t0 = Date.now();
  const r = await runEntryWatcherOnce({ env: ENV, fetcher });
  assert.ok(summary(r.findings).includes('phone_override:override=changed/override_removed'));
  let open = await openAlerts();
  assert.equal(open.length, 1);
  assert.equal(open[0].subject_ref, `phone_override:${PHONE_OVERRIDE}`);
  assert.equal(open[0].severity, 'critical');
  assert.deepEqual(open[0].detail, { scope: 'phone_override', reason: 'override_removed' });
  const notifyEnv = { NODE_ENV: 'test', MAI_PUBLIC_URL: 'https://mai.test' } as NodeJS.ProcessEnv;
  await runAlertNotifierOnce({ env: notifyEnv, now: new Date(t0) });
  // Two more watcher runs (10 minutes) while still broken, each followed by the notifier.
  for (const i of [1, 2]) {
    await runEntryWatcherOnce({ env: ENV, fetcher });
    await runAlertNotifierOnce({ env: notifyEnv, now: new Date(t0 + i * 5 * 60_000) });
  }
  open = await openAlerts();
  assert.equal(open.length, 1, 'still one alert');
  assert.equal(open[0].count, 3, 'repeats counted');
  const mails = recordedAlertEmails().filter((m) => m.text.includes(open[0].id));
  assert.equal(mails.length, 1, 'one email, no repeat within the cooldown');
  assert.match(mails[0].subject, /Cambió la entrada de WhatsApp · Business A$/);

  meta.overrides.set(PHONE_OVERRIDE, OWN);
  await runEntryWatcherOnce({ env: ENV, fetcher });
  assert.deepEqual(await openAlerts(), []);
  const resolved = (await query<{ resolved_reason: string }>(`SELECT resolved_reason FROM ops_alerts WHERE id=$1`, [open[0].id])).rows[0];
  assert.equal(resolved.resolved_reason, 'cleared');
});

test('override pointing elsewhere (n8n), an override that should not exist, and a WABA-level override are changes', async () => {
  meta.overrides.set(PHONE_OVERRIDE, N8N);
  meta.overrides.set(PHONE_APP, 'https://web-service-staging-2462ccf2.up.railway.app/api/inbox-channels/meta');
  let r = await runEntryWatcherOnce({ env: ENV, fetcher });
  assert.ok(summary(r.findings).includes('phone_override:override=changed/override_elsewhere'));
  assert.ok(summary(r.findings).includes('phone_override:plain=changed/override_unexpected'), 'another environment\'s entry is «elsewhere» too');
  assert.equal((await openAlerts()).length, 2);
  beforeEachReset();
  meta.wabaOverride = N8N;
  r = await runEntryWatcherOnce({ env: ENV, fetcher });
  assert.ok(summary(r.findings).includes('phone_override:override=changed/waba_override_present'));
  beforeEachReset();
  await runEntryWatcherOnce({ env: ENV, fetcher });
  assert.deepEqual(await openAlerts(), [], 'all resolved once restored');
});

function beforeEachReset(): void {
  meta.overrides = new Map([[PHONE_OVERRIDE, OWN], [PHONE_APP, null]]);
  meta.wabaOverride = null;
}

test('the MAI app unsubscribed from the account → alert; resubscribed → resolved', async () => {
  meta.subscribed = false;
  const r = await runEntryWatcherOnce({ env: ENV, fetcher });
  assert.ok(summary(r.findings).includes('waba_subscription:waba=changed/app_unsubscribed'));
  assert.deepEqual((await openAlerts()).map((a) => a.subject_ref), [`waba_subscription:${WABA}`]);
  meta.subscribed = true;
  await runEntryWatcherOnce({ env: ENV, fetcher });
  assert.deepEqual(await openAlerts(), []);
});

test('the app\'s general URL changed → an installation-wide alert that stays open (new reference); `messages` removed → level alert', async () => {
  meta.app.callback = 'https://another-n8n.example.com/webhook/abc/webhook';
  let r = await runEntryWatcherOnce({ env: ENV, fetcher });
  assert.ok(summary(r.findings).includes('app_subscription:app=changed/app_subscription_changed'));
  let open = await openAlerts();
  assert.deepEqual(open.map((a) => [a.subject_ref, a.tenant_id]), [[`app_subscription:${APP}:change`, null]]);
  // The alert keeps what changed: URL kind + fingerprint before → after (never the URL), the fields too.
  const d = open[0].detail;
  assert.deepEqual(d.changed, ['url']);
  assert.deepEqual([d.urlBefore, d.urlAfter], ['n8n', 'n8n']);
  assert.match(String(d.urlFpBefore), /^[0-9a-f]{16}$/);
  assert.match(String(d.urlFpAfter), /^[0-9a-f]{16}$/);
  assert.notEqual(d.urlFpBefore, d.urlFpAfter);
  assert.deepEqual([d.fieldsBefore, d.fieldsAfter], [['message_template_status_update', 'messages'], ['message_template_status_update', 'messages']]);
  assert.equal(d.fieldsFpBefore, d.fieldsFpAfter);
  assert.deepEqual([d.fieldsAdded, d.fieldsRemoved], [[], []]);
  assert.ok(!JSON.stringify(d).includes('example.com'), 'never the URL itself');
  // Next run: the new URL is the reference → ok, but the change alert waits for a person.
  r = await runEntryWatcherOnce({ env: ENV, fetcher });
  assert.ok(summary(r.findings).includes('app_subscription:app=ok'));
  assert.equal((await openAlerts()).length, 1);
  await query(`UPDATE ops_alerts SET resolved_at = now(), resolved_reason = 'manual' WHERE id = $1`, [open[0].id]);

  meta.app.callback = 'https://another-n8n.example.com/webhook/abc/webhook';
  meta.app.fields = ['message_template_status_update'];
  r = await runEntryWatcherOnce({ env: ENV, fetcher });
  assert.ok(summary(r.findings).includes('app_subscription:app=changed/messages_field_missing'));
  open = await openAlerts();
  assert.deepEqual(open.map((a) => a.subject_ref).sort(), [`app_subscription:${APP}`]);
  meta.app.fields = ['messages', 'message_template_status_update'];
  r = await runEntryWatcherOnce({ env: ENV, fetcher });
  assert.ok(summary(r.findings).includes('app_subscription:app=ok'), 'back to the reference: no edge');
  assert.deepEqual(await openAlerts(), [], 'the level alert resolved');
  // Put the reference back to the default fake for the remaining tests (that is a change → close it).
  meta.app.callback = N8N;
  await runEntryWatcherOnce({ env: ENV, fetcher });
  await query(`UPDATE ops_alerts SET resolved_at = now(), resolved_reason = 'manual' WHERE resolved_at IS NULL AND subject_ref LIKE $1`, [`app_subscription:${APP}%`]);
});

test('saas-ES: the app\'s fields changed (URL untouched) → the change alert keeps the field names and fingerprints before → after', async () => {
  meta.app.fields = ['messages', 'message_template_status_update', 'history', 'smb_message_echoes'];
  const r = await runEntryWatcherOnce({ env: ENV, fetcher });
  assert.ok(summary(r.findings).includes('app_subscription:app=changed/app_subscription_changed'));
  const [alert] = (await openAlerts()).filter((a) => a.subject_ref === `app_subscription:${APP}:change`);
  const d = alert.detail;
  assert.deepEqual(d.changed, ['fields']);
  assert.equal(d.urlFpBefore, d.urlFpAfter, 'same URL');
  assert.deepEqual(d.fieldsAdded, ['history', 'smb_message_echoes']);
  assert.deepEqual(d.fieldsRemoved, []);
  assert.notEqual(d.fieldsFpBefore, d.fieldsFpAfter);
  assert.match(String(d.fieldsFpAfter), /^[0-9a-f]{16}$/);
  // Back to the default fake (another change), then close what this test opened.
  meta.app.fields = ['messages', 'message_template_status_update'];
  await runEntryWatcherOnce({ env: ENV, fetcher });
  const back = (await openAlerts()).find((a) => a.subject_ref === `app_subscription:${APP}:change`);
  assert.deepEqual(back?.detail.fieldsRemoved, ['history', 'smb_message_echoes'], 'a later change in the same open incident shows the latest change');
  await query(`UPDATE ops_alerts SET resolved_at = now(), resolved_reason = 'manual' WHERE resolved_at IS NULL AND subject_ref LIKE $1`, [`app_subscription:${APP}%`]);
});

test('Meta unreadable 3 runs in a row → a warning; a staging block never alerts', async () => {
  meta.down = true;
  for (let i = 0; i < 2; i++) await runEntryWatcherOnce({ env: ENV, fetcher });
  assert.deepEqual(await openAlerts(), [], 'two misses are tolerated');
  const r = await runEntryWatcherOnce({ env: ENV, fetcher });
  assert.ok(mine(r.findings).every((f) => f.status === 'unreadable' && f.reason === 'meta_unreachable'));
  const open = await openAlerts();
  assert.ok(open.length >= 3 && open.every((a) => a.severity === 'warning'));
  meta.down = false;
  await runEntryWatcherOnce({ env: ENV, fetcher });
  assert.deepEqual(await openAlerts(), [], 'readable and ok again → resolved');

  // The egress rule reads the process environment (as in a real staging process).
  const staging = { ...ENV, MAI_ENV: 'staging', STAGING_META_PHONE_ALLOW: '1' } as NodeJS.ProcessEnv;
  const saved = { MAI_ENV: process.env.MAI_ENV, STAGING_META_PHONE_ALLOW: process.env.STAGING_META_PHONE_ALLOW };
  process.env.MAI_ENV = 'staging';
  process.env.STAGING_META_PHONE_ALLOW = '1';
  meta.calls = [];
  try {
    for (let i = 0; i < 4; i++) {
      const rs = await runEntryWatcherOnce({ env: staging, fetcher });
      assert.deepEqual([...new Set(mine(rs.findings).map((f) => f.reason))], ['staging_blocked']);
    }
  } finally {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  assert.equal(meta.calls.length, 0, 'blocked before the network');
  assert.deepEqual(await openAlerts(), []);
  await runEntryWatcherOnce({ env: ENV, fetcher }); // back to readable for the health tests
});

// ── health ────────────────────────────────────────────────────────────────────────────────────

const PROD = { ...ENV } as NodeJS.ProcessEnv;
const STAGING = { ...ENV, MAI_ENV: 'staging' } as NodeJS.ProcessEnv;

test('health: watcher ok → no failing signal; changed or stale → 503 «watcher»; inert never fails', async () => {
  await beat('entry_watcher', 'ok', {});
  let h = await computeHealth({ env: STAGING });
  assert.equal(h.body.watcher, 'ok');
  assert.ok(!h.failing.includes('watcher'));

  meta.overrides.set(PHONE_OVERRIDE, null);
  await runEntryWatcherOnce({ env: ENV, fetcher });
  h = await computeHealth({ env: STAGING });
  assert.equal(h.body.watcher, 'changed');
  assert.ok(h.failing.includes('watcher'));
  assert.equal(h.httpStatus, 503);
  meta.overrides.set(PHONE_OVERRIDE, OWN);
  await runEntryWatcherOnce({ env: ENV, fetcher });

  await query(`UPDATE ops_heartbeats SET last_run_at = now() - interval '20 minutes' WHERE name = 'entry_watcher'`);
  h = await computeHealth({ env: STAGING });
  assert.equal(h.body.watcher, 'stale');
  assert.ok(h.failing.includes('watcher'));

  await beat('entry_watcher', 'inert', {});
  await query(`UPDATE ops_heartbeats SET last_run_at = now() - interval '2 days' WHERE name = 'entry_watcher'`);
  h = await computeHealth({ env: STAGING });
  assert.equal(h.body.watcher, 'inert', 'production today: inert, never a failure');
  assert.ok(!h.failing.includes('watcher'));
  await beat('entry_watcher', 'ok', {});
});

test('health: the engine turn queue more than 2 minutes late → 503 «turns»', async () => {
  const conv = (await query<{ id: string }>(`INSERT INTO conversations (tenant_id, n8n_workflow_id, conversation_ref) VALUES ($1, 'wf-health', $2) RETURNING id`, [s.tenantId, randomUUID()])).rows[0].id;
  const turn = (await query<{ id: string }>(
    `INSERT INTO agent_turns (tenant_id, client_id, conversation_id, due_at, first_inbound_at, last_inbound_at)
     VALUES ($1, $2, $3, now() - interval '5 minutes', now() - interval '6 minutes', now() - interval '6 minutes') RETURNING id`,
    [s.tenantId, s.clientId, conv])).rows[0].id;
  try {
    const h = await computeHealth({ env: STAGING });
    assert.equal(h.body.turns, 'late');
    assert.ok((h.body.oldest_overdue_turn_seconds as number) >= 290);
    assert.ok(h.failing.includes('turns'));
  } finally {
    await query(`DELETE FROM agent_turns WHERE id = $1`, [turn]);
  }
  const h = await computeHealth({ env: STAGING });
  assert.ok(!h.failing.includes('turns'));
});

test('health: stale n8n ingestion fails production (old body fields kept) but is only reported in staging', async () => {
  const conn = (await query<{ id: string }>(`INSERT INTO n8n_connections (tenant_id, name, n8n_base_url, n8n_api_key_encrypted) VALUES ($1, 'stale', 'https://x', 'x') RETURNING id`, [s.tenantId])).rows[0].id;
  await query(`INSERT INTO ingestion_state (n8n_connection_id, tenant_id, last_polled_at, last_successful_poll_at, consecutive_failures) VALUES ($1, $2, now(), now() - interval '2 hours', 50)`, [conn, s.tenantId]);
  try {
    const prod = await computeHealth({ env: PROD });
    assert.equal(prod.httpStatus, 503);
    assert.ok(prod.failing.includes('ingestion'));
    for (const k of ['status', 'db', 'ingestion', 'freshest_poll_age_seconds', 'threshold_seconds', 'stale_connections']) assert.ok(k in prod.body, `production keeps «${k}»`);
    assert.equal(prod.body.status, 'degraded');
    assert.equal(prod.body.ingestion_enforced, true);

    const stg = await computeHealth({ env: STAGING });
    assert.ok(!stg.failing.includes('ingestion'), 'staging cannot reach n8n by design');
    assert.equal(stg.body.ingestion, 'stale');
    // Retirement preserves the old polling record. It cannot make MAI look down.
    await query('UPDATE n8n_connections SET is_active=false WHERE id=$1', [conn]);
    const retired = await computeHealth({ env: PROD });
    assert.equal(retired.body.ingestion, 'ok');
    assert.equal(retired.failing.includes('ingestion'), false);
    assert.equal((await query('SELECT 1 FROM ingestion_state WHERE n8n_connection_id=$1', [conn])).rowCount, 1);
    await query('UPDATE n8n_connections SET is_active=true WHERE id=$1', [conn]);
    assert.ok((await computeHealth({ env: PROD })).failing.includes('ingestion'));

    assert.equal(stg.body.ingestion_enforced, false);
  } finally {
    await query(`DELETE FROM n8n_connections WHERE id = $1`, [conn]);
  }
});

test('health: the body names signals only (no ids, URLs, names); the route answers what computeHealth says', async () => {
  const h = await computeHealth({ env: STAGING });
  const text = JSON.stringify(h.body);
  for (const leak of [s.tenantId, s.clientId, PHONE_OVERRIDE, WABA, APP, 'mai.test', 'Business A']) assert.ok(!text.includes(leak), `leaks ${leak}`);
  const { GET } = await import('../../web/app/api/health/route.js');
  const res = await GET();
  const body = await res.json();
  assert.ok([200, 503].includes(res.status));
  assert.equal(body.db, 'ok');
  assert.ok('watcher' in body && 'turns' in body && 'ingestion_enforced' in body && 'last_inbound_age_seconds' in body);
});

const openHealth = async () =>
  (await query<{ id: string; count: number; detail: Record<string, unknown> }>(`SELECT id, count, detail FROM ops_alerts WHERE kind='health_failing' AND subject_ref='health' AND resolved_at IS NULL`)).rows;

test(`health monitor: a failing signal for ${FAILING_RUNS} runs in a row raises health_failing (a stopped watcher); a healthy run resolves it`, async () => {
  resetHealthMonitorForTests();
  await beat('entry_watcher', 'ok', {});
  await query(`UPDATE ops_heartbeats SET last_run_at = now() - interval '20 minutes' WHERE name = 'entry_watcher'`);
  assert.equal((await computeHealth({ env: STAGING })).body.watcher, 'stale');
  for (let i = 1; i < FAILING_RUNS; i++) assert.equal((await runHealthMonitorOnce({ env: STAGING })).alerted, false);
  assert.deepEqual(await openHealth(), []);
  const r = await runHealthMonitorOnce({ env: STAGING });
  assert.equal(r.alerted, true, 'a stopped watcher has no other alert: the monitor raises it');
  const rows = await openHealth();
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].detail.failing, ['watcher']);
  await beat('entry_watcher', 'ok', {});
  const ok = await runHealthMonitorOnce({ env: STAGING });
  assert.equal(ok.healthy, true, `still failing: ${ok.failing.join(',')}`);
  assert.deepEqual(await openHealth(), [], 'resolved by the first healthy run');
});

test('stop point B regression: a watcher change sends ONE email — the health monitor does not raise a second alert for it', async () => {
  resetHealthMonitorForTests();
  clearRecordedAlertEmails();
  const notifyEnv = { NODE_ENV: 'test', MAI_PUBLIC_URL: 'https://mai.test' } as NodeJS.ProcessEnv;
  // The notifier's clock two hours ahead: past the cooldown of the email an earlier test sent for
  // this same number, so this incident gets its own first email.
  const t0 = Date.now() + 2 * 60 * 60_000;
  meta.overrides.set(PHONE_OVERRIDE, null);
  await runEntryWatcherOnce({ env: ENV, fetcher });
  await beat('entry_watcher', 'ok', {});
  await runAlertNotifierOnce({ env: notifyEnv, now: new Date(t0) });
  const [entry] = await openAlerts();
  assert.ok(entry, 'the watcher raised entry_changed');

  // Well past FAILING_RUNS minutes of /api/health answering 503 «watcher: changed».
  for (let i = 1; i <= FAILING_RUNS + 2; i++) {
    const h = await computeHealth({ env: STAGING });
    assert.equal(h.httpStatus, 503, '/api/health still reports the change');
    assert.deepEqual(h.failing, ['watcher']);
    const r = await runHealthMonitorOnce({ env: STAGING });
    assert.equal(r.alerted, false);
    assert.equal(r.healthy, true, 'the change is covered by its own alert');
    await runAlertNotifierOnce({ env: notifyEnv, now: new Date(t0 + i * 60_000) });
  }
  assert.deepEqual(await openHealth(), [], 'no health_failing for a change that already alerted');
  const mails = recordedAlertEmails();
  assert.equal(mails.filter((m) => m.text.includes(entry.id)).length, 1, 'exactly one email for the change');
  assert.equal(mails.filter((m) => m.subject.includes('La salud de MAI está fallando')).length, 0, 'and no second email');

  meta.overrides.set(PHONE_OVERRIDE, OWN);
  await runEntryWatcherOnce({ env: ENV, fetcher });
  assert.deepEqual(await openAlerts(), []);
});

test('health monitor: a watcher change plus another failing signal still raises health_failing, naming only the other one', async () => {
  resetHealthMonitorForTests();
  meta.overrides.set(PHONE_OVERRIDE, null);
  await runEntryWatcherOnce({ env: ENV, fetcher });
  await beat('entry_watcher', 'ok', {});
  const conv = (await query<{ id: string }>(`INSERT INTO conversations (tenant_id, n8n_workflow_id, conversation_ref) VALUES ($1, 'wf-health', $2) RETURNING id`, [s.tenantId, randomUUID()])).rows[0].id;
  const turn = (await query<{ id: string }>(
    `INSERT INTO agent_turns (tenant_id, client_id, conversation_id, due_at, first_inbound_at, last_inbound_at)
     VALUES ($1, $2, $3, now() - interval '5 minutes', now() - interval '6 minutes', now() - interval '6 minutes') RETURNING id`,
    [s.tenantId, s.clientId, conv])).rows[0].id;
  try {
    assert.deepEqual((await computeHealth({ env: STAGING })).failing.sort(), ['turns', 'watcher']);
    let r = await runHealthMonitorOnce({ env: STAGING });
    for (let i = 1; i < FAILING_RUNS; i++) r = await runHealthMonitorOnce({ env: STAGING });
    assert.equal(r.alerted, true);
    assert.deepEqual((await openHealth())[0].detail.failing, ['turns']);
  } finally {
    await query(`DELETE FROM agent_turns WHERE id = $1`, [turn]);
    meta.overrides.set(PHONE_OVERRIDE, OWN);
    await runEntryWatcherOnce({ env: ENV, fetcher });
  }
  assert.equal((await runHealthMonitorOnce({ env: STAGING })).healthy, true);
  assert.deepEqual(await openHealth(), []);
});
