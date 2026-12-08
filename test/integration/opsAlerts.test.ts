import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { resolve as resolvePath } from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, before, mock, test } from 'node:test';
import { query } from '../../src/db/client.js';
import { listAlerts, raiseAlert, resolveAlert } from '../../src/alerts/store.js';
import { runAlertNotifierOnce } from '../../src/alerts/notify.js';
import { clearRecordedAlertEmails, recordedAlertEmails } from '../../src/alerts/mailer.js';
import { ingestMetaPayload } from '../../src/inboxChannels/ingress.js';
import { UNKNOWN_ACCOUNT_ALERT_THRESHOLD } from '../../src/inboxChannels/entryLog.js';
import { cleanupTenant, closeDb, seedMember, seedScenario, type Scenario } from './fixtures.js';

/**
 * saas-2.7 — business alerts end to end against the database:
 *  - one open row per incident, repeats counted, resolve + reopen;
 *  - the notifier: ONE email, no repeat within the cooldown (also across a close/reopen), a reminder
 *    after it only while unacknowledged, the notify threshold, a failed send retried after 5 minutes;
 *  - unknown-number payloads through the real native entry → the alert, emailed only past the threshold;
 *  - the panel's audience and its acknowledge / close route (agency of the tenant; installation-wide
 *    only for platform administrators; members and other tenants 404).
 * Emails are recorded, never sent (test run). Connection-health alerts are asserted in
 * whatsappConnection.test.ts, the watcher's and health's in entryWatcherHealth.test.ts.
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
const asUser = (id: string | null) => {
  CURRENT = id ? { id, email: `${id.slice(0, 8)}@test.local` } : null;
};
const Route = await import('../../web/app/api/alerts/[alertId]/route.ts');

const NOTIFY_ENV = { NODE_ENV: 'test', OPS_ALERT_EMAILS: 'guardia@mai.test', MAI_PUBLIC_URL: 'https://mai.test' } as NodeJS.ProcessEnv;
const MIN = 60_000;

let s: Scenario;
let other: Scenario;
const who: Record<string, string> = {};
const installationSubjects: string[] = [];

before(async () => {
  s = await seedScenario({});
  other = await seedScenario({});
  who.agency = await seedMember(s.tenantId, { role: 'owner' });
  who.admin = await seedMember(s.tenantId, { role: 'admin' });
  who.member = await seedMember(s.tenantId, { role: 'member', clientId: s.clientId, clientRole: 'owner' });
  who.otherAgency = await seedMember(other.tenantId, { role: 'owner' });
  process.env.PLATFORM_ADMIN_USER_IDS = who.admin;
});

after(async () => {
  delete process.env.PLATFORM_ADMIN_USER_IDS;
  if (installationSubjects.length) await query(`DELETE FROM ops_alerts WHERE tenant_id IS NULL AND subject_ref = ANY($1::text[])`, [installationSubjects]);
  await cleanupTenant(s.tenantId);
  await cleanupTenant(other.tenantId);
  await closeDb();
});

const notifications = async (alertId: string) =>
  (await query<{ status: string; reason: string | null; recipients: number }>(`SELECT status, reason, recipients FROM ops_alert_notifications WHERE alert_id=$1 ORDER BY created_at`, [alertId])).rows;
const sentTo = (alertId: string) => recordedAlertEmails().filter((e) => e.text.includes(alertId));

test('raise: one open row per incident; repeats count; resolve closes; the next occurrence opens a new row', async () => {
  const subject = `phone_override:${Date.now()}`;
  const base = { kind: 'entry_changed' as const, tenantId: s.tenantId, clientId: s.clientId, subjectRef: subject };
  const a = await raiseAlert({ ...base, detail: { reason: 'override_removed' } });
  const b = await raiseAlert({ ...base, detail: { reason: 'override_removed' } });
  const c = await raiseAlert({ ...base, detail: { reason: 'override_elsewhere', url: 'x'.repeat(500), nested: { no: 1 } } });
  assert.equal(a.opened, true);
  assert.equal(b.opened, false);
  assert.equal(b.id, a.id);
  assert.equal(c.count, 3);
  const row = (await query<{ detail: Record<string, unknown>; severity: string; environment: string }>(`SELECT detail, severity, environment FROM ops_alerts WHERE id=$1`, [a.id])).rows[0];
  assert.equal((row.detail.url as string).length, 120, 'strings are cut');
  assert.ok(!('nested' in row.detail), 'objects are dropped');
  assert.equal(row.severity, 'critical');
  assert.equal(row.environment, 'production');
  assert.equal(await resolveAlert(base), true);
  const d = await raiseAlert(base);
  assert.equal(d.opened, true);
  assert.notEqual(d.id, a.id);
  await assert.rejects(raiseAlert({ ...base, kind: 'not_a_kind' as never }), /unknown alert kind/);
  await assert.rejects(raiseAlert({ ...base, tenantId: null }), /needs its tenant/);
});

test('notifier: ONE email, no repeat within the cooldown, a reminder after it, none once acknowledged', async () => {
  clearRecordedAlertEmails();
  const base = { kind: 'entry_changed' as const, tenantId: s.tenantId, clientId: s.clientId, subjectRef: `phone_override:${randomUUID()}` };
  const a = await raiseAlert(base);
  const t0 = Date.now();
  await runAlertNotifierOnce({ env: NOTIFY_ENV, now: new Date(t0) });
  // The incident keeps happening (the watcher runs every 5 min) — counted, not re-emailed.
  for (let i = 1; i <= 3; i++) {
    await raiseAlert(base);
    await runAlertNotifierOnce({ env: NOTIFY_ENV, now: new Date(t0 + i * 5 * MIN) });
  }
  assert.deepEqual((await notifications(a.id)).map((n) => n.status), ['sent'], 'exactly one email within the 60-minute cooldown');
  const mails = sentTo(a.id);
  assert.equal(mails.length, 1);
  assert.deepEqual(mails[0].to, ['guardia@mai.test']);
  assert.match(mails[0].subject, /^\[MAI\] Grave · Cambió la entrada de WhatsApp · Business A$/);
  assert.match(mails[0].text, new RegExp(`https://mai\\.test/alertas#alerta-${a.id}`));

  // After the cooldown, still open and nobody looked: one reminder.
  await runAlertNotifierOnce({ env: NOTIFY_ENV, now: new Date(t0 + 61 * MIN) });
  assert.equal((await notifications(a.id)).length, 2);
  assert.match(sentTo(a.id)[1].text, /Se ha repetido 4 veces/);

  // Acknowledged: no more reminders, however long it stays open.
  await query(`UPDATE ops_alerts SET acknowledged_at=now() WHERE id=$1`, [a.id]);
  await runAlertNotifierOnce({ env: NOTIFY_ENV, now: new Date(t0 + 200 * MIN) });
  assert.equal((await notifications(a.id)).length, 2);
});

test('notifier: closing and reopening inside the cooldown does not email again (flapping)', async () => {
  clearRecordedAlertEmails();
  const base = { kind: 'health_failing' as const, subjectRef: `health-test-${randomUUID()}` };
  installationSubjects.push(base.subjectRef);
  const first = await raiseAlert(base);
  const t0 = Date.now();
  await runAlertNotifierOnce({ env: NOTIFY_ENV, now: new Date(t0) });
  await resolveAlert(base);
  const second = await raiseAlert(base);
  await runAlertNotifierOnce({ env: NOTIFY_ENV, now: new Date(t0 + 10 * MIN) });
  assert.equal((await notifications(first.id)).length, 1);
  assert.equal((await notifications(second.id)).length, 0, 'reopened within the cooldown: no second email');
  await runAlertNotifierOnce({ env: NOTIFY_ENV, now: new Date(t0 + 61 * MIN) });
  assert.equal((await notifications(second.id)).length, 1, 'after the cooldown the still-open incident is emailed');
  assert.match(sentTo(second.id)[0].subject, /Toda la instalación$/);
});

test('notifier: idle without an on-call list; a failed send is recorded and retried after 5 minutes', async () => {
  const base = { kind: 'entry_changed' as const, tenantId: s.tenantId, clientId: s.clientId, subjectRef: `waba_subscription:${randomUUID()}` };
  const a = await raiseAlert(base);
  assert.deepEqual(await runAlertNotifierOnce({ env: { NODE_ENV: 'test' } }), { configured: false, sent: 0, failed: 0 });
  assert.equal((await notifications(a.id)).length, 0);

  // A real-looking (non-test) environment with Resend answering 500, then 200.
  let status = 500;
  const posted: unknown[] = [];
  const fetcher = (async (_u: unknown, init?: RequestInit) => {
    posted.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify({ id: 'email_ok' }), { status });
  }) as typeof fetch;
  const env = { OPS_ALERT_EMAILS: 'guardia@mai.test', RESEND_API_KEY: 're_fake', INVITE_FROM_EMAIL: 'alertas@mai.test', MAI_PUBLIC_URL: 'https://mai.test' } as NodeJS.ProcessEnv;
  const t0 = Date.now();
  await runAlertNotifierOnce({ env, fetcher, now: new Date(t0) });
  await runAlertNotifierOnce({ env, fetcher, now: new Date(t0 + 1 * MIN) });
  const mine = () => posted.filter((p) => JSON.stringify(p).includes(a.id)).length;
  assert.deepEqual((await notifications(a.id)).map((n) => [n.status, n.reason]), [['failed', 'unavailable:http_500']]);
  assert.equal(mine(), 1, 'not retried within 5 minutes');
  status = 200;
  await runAlertNotifierOnce({ env, fetcher, now: new Date(t0 + 6 * MIN) });
  assert.deepEqual((await notifications(a.id)).map((n) => n.status), ['failed', 'sent']);
  assert.equal(mine(), 2);
});

test('unknown numbers: payloads through the real native entry count into one alert, emailed only past the threshold', async () => {
  clearRecordedAlertEmails();
  const phone = String(Math.floor(1e15 + Math.random() * 8e15));
  installationSubjects.push(phone);
  const payload = (i: number) => ({
    object: 'whatsapp_business_account',
    entry: [{ id: '998877665544', changes: [{ field: 'messages', value: { messaging_product: 'whatsapp', metadata: { display_phone_number: '573000000000', phone_number_id: phone },
      messages: [{ from: '573001112233', id: `wamid.UNKNOWN.${phone}.${i}`, timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text: { body: 'hola' } }] } }] }],
  });
  for (let i = 1; i < UNKNOWN_ACCOUNT_ALERT_THRESHOLD; i++) assert.deepEqual((await ingestMetaPayload(payload(i))).outcomes.ignored, 1);
  const row = async () => (await query<{ id: string; count: number; tenant_id: string | null; detail: Record<string, unknown> }>(
    `SELECT id, count, tenant_id, detail FROM ops_alerts WHERE kind='unknown_account' AND subject_ref=$1 AND resolved_at IS NULL`, [phone])).rows[0];
  let r = await row();
  assert.equal(r.count, UNKNOWN_ACCOUNT_ALERT_THRESHOLD - 1);
  assert.equal(r.tenant_id, null, 'installation-wide');
  assert.deepEqual(r.detail, { wabaId: '998877665544', item: 'message' }, 'business-asset ids only — never the sender or the text');
  await runAlertNotifierOnce({ env: NOTIFY_ENV });
  assert.equal((await notifications(r.id)).length, 0, 'below the threshold: no email');
  await ingestMetaPayload(payload(UNKNOWN_ACCOUNT_ALERT_THRESHOLD));
  r = await row();
  assert.equal(r.count, UNKNOWN_ACCOUNT_ALERT_THRESHOLD);
  await runAlertNotifierOnce({ env: NOTIFY_ENV });
  assert.deepEqual((await notifications(r.id)).map((n) => n.status), ['sent']);
  const sent = sentTo(r.id)[0];
  assert.ok(!sent.text.includes('573001112233') && !sent.text.includes('hola') && !sent.html.includes('573001112233'), 'no customer data in the email');
});

test('panel audience: the agency sees its tenant\'s alerts; installation-wide ones only for platform administrators', async () => {
  const tenantAlert = await raiseAlert({ kind: 'connection_attention', tenantId: s.tenantId, clientId: s.clientId, subjectRef: randomUUID() });
  const otherAlert = await raiseAlert({ kind: 'connection_attention', tenantId: other.tenantId, clientId: other.clientId, subjectRef: randomUUID() });
  const instSubject = `health-panel-${randomUUID()}`;
  installationSubjects.push(instSubject);
  const inst = await raiseAlert({ kind: 'health_failing', subjectRef: instSubject });
  const ids = async (includeInstallation: boolean) => new Set((await listAlerts({ tenantId: s.tenantId, includeInstallation, limit: 200 })).map((a) => a.id));
  let seen = await ids(false);
  assert.ok(seen.has(tenantAlert.id) && !seen.has(otherAlert.id) && !seen.has(inst.id));
  seen = await ids(true);
  assert.ok(seen.has(tenantAlert.id) && !seen.has(otherAlert.id) && seen.has(inst.id));

  const post = async (alertId: string, action: string, opts: { crossSite?: boolean } = {}) => {
    const headers: Record<string, string> = { 'content-type': 'application/json', 'sec-fetch-site': opts.crossSite ? 'cross-site' : 'same-origin' };
    if (opts.crossSite) headers.origin = 'https://evil.example';
    const res = await Route.POST(new Request(`http://127.0.0.1:3000/api/alerts/${alertId}`, { method: 'POST', headers, body: JSON.stringify({ action }) }), { params: Promise.resolve({ alertId }) });
    return res.status;
  };
  asUser(null);
  assert.equal(await post(tenantAlert.id, 'acknowledge'), 401);
  asUser(who.agency);
  assert.equal(await post(tenantAlert.id, 'acknowledge', { crossSite: true }), 403);
  assert.equal(await post(tenantAlert.id, 'nope'), 400);
  asUser(who.member);
  assert.equal(await post(tenantAlert.id, 'acknowledge'), 404, 'a business member never sees alerts');
  asUser(who.otherAgency);
  assert.equal(await post(tenantAlert.id, 'acknowledge'), 404, 'another tenant');
  asUser(who.agency);
  assert.equal(await post(inst.id, 'resolve'), 404, 'installation-wide: not for a tenant owner');
  assert.equal(await post(otherAlert.id, 'resolve'), 404);
  assert.equal(await post(tenantAlert.id, 'acknowledge'), 200);
  assert.equal(await post(tenantAlert.id, 'acknowledge'), 409);
  assert.equal(await post(tenantAlert.id, 'resolve'), 200);
  asUser(who.admin);
  assert.equal(await post(inst.id, 'resolve'), 200, 'platform administrator');
  const rows = (await query<{ id: string; acknowledged_by: string | null; resolved_reason: string | null }>(
    `SELECT id, acknowledged_by, resolved_reason FROM ops_alerts WHERE id = ANY($1::uuid[]) ORDER BY id`, [[tenantAlert.id, inst.id, otherAlert.id]])).rows;
  const byId = new Map(rows.map((r) => [r.id, r]));
  assert.equal(byId.get(tenantAlert.id)!.acknowledged_by, who.agency);
  assert.equal(byId.get(tenantAlert.id)!.resolved_reason, 'manual');
  assert.equal(byId.get(inst.id)!.acknowledged_by, who.admin);
  assert.equal(byId.get(otherAlert.id)!.resolved_reason, null, 'untouched');
});
