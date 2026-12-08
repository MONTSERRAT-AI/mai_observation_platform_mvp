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
import { addRecipient, listRecipientAudit, listRecipients, recipientsForAlert, removeRecipient } from '../../src/alerts/recipients.js';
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
 *    only for platform administrators; members and other tenants 404);
 *  - recipients (ops_alert_recipients): the MAI team gets every alert, a client's own list only that
 *    client's alerts in a separate email (never from staging); an alert with nobody to tell waits
 *    unclaimed; the MAI team list is edited by platform administrators only, every change audited,
 *    and the audit is insert-only.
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
const RecipientsRoute = await import('../../web/app/api/alerts/recipients/route.ts');
const RecipientRoute = await import('../../web/app/api/alerts/recipients/[recipientId]/route.ts');

const NOTIFY_ENV = { NODE_ENV: 'test', MAI_PUBLIC_URL: 'https://mai.test' } as NodeJS.ProcessEnv;
const ONCALL = 'guardia@mai.test';
const seedOnCall = () => query(`INSERT INTO ops_alert_recipients (scope, email) VALUES ('mai_team', $1) ON CONFLICT DO NOTHING`, [ONCALL]);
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
  await seedOnCall();
});

after(async () => {
  delete process.env.PLATFORM_ADMIN_USER_IDS;
  await query(`DELETE FROM ops_alert_recipients WHERE scope = 'mai_team' AND email = ANY($1::text[])`, [[ONCALL, 'nueva@mai.test']]);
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

test('notifier: idle without Resend; a failed send is recorded and retried after 5 minutes', async () => {
  const base = { kind: 'entry_changed' as const, tenantId: s.tenantId, clientId: s.clientId, subjectRef: `waba_subscription:${randomUUID()}` };
  const a = await raiseAlert(base);
  assert.deepEqual(await runAlertNotifierOnce({ env: {} }), { configured: false, sent: 0, failed: 0 });
  assert.equal((await notifications(a.id)).length, 0);

  // A real-looking (non-test) environment with Resend answering 500, then 200.
  let status = 500;
  const posted: unknown[] = [];
  const fetcher = (async (_u: unknown, init?: RequestInit) => {
    posted.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify({ id: 'email_ok' }), { status });
  }) as typeof fetch;
  const env = { RESEND_API_KEY: 're_fake', INVITE_FROM_EMAIL: 'alertas@mai.test', MAI_PUBLIC_URL: 'https://mai.test' } as NodeJS.ProcessEnv;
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

test('recipients: the MAI team gets every alert; a client\'s own list only its client\'s, in a separate email, never from staging', async () => {
  clearRecordedAlertEmails();
  const own = await addRecipient({ scope: 'client', tenantId: s.tenantId, clientId: s.clientId }, 'Dueno@Gallery.test', { userId: who.admin });
  const elsewhere = await addRecipient({ scope: 'client', tenantId: other.tenantId, clientId: other.clientId }, 'otro@negocio.test', { userId: who.admin });
  assert.ok(own.ok && elsewhere.ok);
  assert.deepEqual(await addRecipient({ scope: 'client', tenantId: other.tenantId, clientId: s.clientId }, 'x@y.co', { userId: who.admin }), { ok: false, code: 'client_not_found' }, 'a client of another tenant');
  try {
    const a = await raiseAlert({ kind: 'connection_attention', tenantId: s.tenantId, clientId: s.clientId, subjectRef: randomUUID() });
    assert.deepEqual(await recipientsForAlert({ tenant_id: s.tenantId, client_id: s.clientId }, { includeClientScope: true }), { mai_team: [ONCALL], client: ['dueno@gallery.test'] });
    await runAlertNotifierOnce({ env: NOTIFY_ENV });
    const mails = sentTo(a.id);
    assert.equal(mails.length, 2, 'one email per audience');
    assert.deepEqual(mails.map((m) => [m.audience, m.to]).sort(), [['client', ['dueno@gallery.test']], ['mai_team', [ONCALL]]]);
    assert.ok(!mails.some((m) => m.to.includes('otro@negocio.test')), 'another client\'s recipient never gets this client\'s alert');
    const audiences = (await query<{ audience: string; status: string }>(`SELECT audience, status FROM ops_alert_notifications WHERE alert_id=$1 ORDER BY audience`, [a.id])).rows;
    assert.deepEqual(audiences.map((r) => [r.audience, r.status]), [['client', 'sent'], ['mai_team', 'sent']]);

    // An installation-wide alert: the MAI team only.
    const instSubject = `health-rcpt-${randomUUID()}`;
    installationSubjects.push(instSubject);
    const inst = await raiseAlert({ kind: 'health_failing', subjectRef: instSubject });
    await runAlertNotifierOnce({ env: NOTIFY_ENV });
    assert.deepEqual(sentTo(inst.id).map((m) => m.audience), ['mai_team']);

    // Staging: the client's own list is never emailed.
    const b = await raiseAlert({ kind: 'connection_attention', tenantId: s.tenantId, clientId: s.clientId, subjectRef: randomUUID() });
    await runAlertNotifierOnce({ env: { ...NOTIFY_ENV, MAI_ENV: 'staging' } });
    assert.deepEqual(sentTo(b.id).map((m) => m.audience), ['mai_team']);
  } finally {
    await query(`DELETE FROM ops_alert_recipients WHERE scope = 'client' AND client_id = ANY($1::uuid[])`, [[s.clientId, other.clientId]]);
  }
});

test('recipients: an alert with nobody to tell waits unclaimed, and is emailed once someone is added', async () => {
  clearRecordedAlertEmails();
  await query(`DELETE FROM ops_alert_recipients WHERE scope = 'mai_team' AND email = $1`, [ONCALL]);
  const others = (await query<{ n: number }>(`SELECT count(*)::int AS n FROM ops_alert_recipients`)).rows[0].n;
  assert.equal(others, 0, 'the test database has no other recipients');
  const a = await raiseAlert({ kind: 'connection_attention', tenantId: s.tenantId, clientId: s.clientId, subjectRef: randomUUID() });
  await runAlertNotifierOnce({ env: NOTIFY_ENV });
  assert.equal(sentTo(a.id).length, 0);
  assert.equal((await notifications(a.id)).length, 0, 'nothing recorded, nothing claimed');
  await seedOnCall();
  await runAlertNotifierOnce({ env: NOTIFY_ENV });
  assert.equal(sentTo(a.id).length, 1);
});

test('recipients route: platform administrators only; every change audited; the audit is insert-only', async () => {
  const since = new Date(Date.now() - 1000);
  const call = async (method: 'POST' | 'DELETE', opts: { email?: string; id?: string; crossSite?: boolean } = {}) => {
    const headers: Record<string, string> = { 'content-type': 'application/json', 'sec-fetch-site': opts.crossSite ? 'cross-site' : 'same-origin' };
    if (opts.crossSite) headers.origin = 'https://evil.example';
    if (method === 'POST') {
      const res = await RecipientsRoute.POST(new Request('http://127.0.0.1:3000/api/alerts/recipients', { method, headers, body: JSON.stringify({ email: opts.email }) }));
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    }
    const res = await RecipientRoute.DELETE(new Request(`http://127.0.0.1:3000/api/alerts/recipients/${opts.id}`, { method, headers }), { params: Promise.resolve({ recipientId: opts.id! }) });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  asUser(null);
  assert.equal((await call('POST', { email: 'nueva@mai.test' })).status, 401);
  for (const u of [who.agency, who.member, who.otherAgency]) {
    asUser(u);
    assert.equal((await call('POST', { email: 'nueva@mai.test' })).status, 404, 'only platform administrators');
  }
  asUser(who.admin);
  assert.equal((await call('POST', { email: 'nueva@mai.test', crossSite: true })).status, 403);
  assert.equal((await call('POST', { email: 'no es un correo' })).status, 400);
  const added = await call('POST', { email: '  Nueva@MAI.test ' });
  assert.equal(added.status, 201);
  assert.equal(added.body.email, 'nueva@mai.test');
  assert.equal((await call('POST', { email: 'nueva@mai.test' })).status, 409);
  assert.ok((await listRecipients({ scope: 'mai_team' })).some((r) => r.email === 'nueva@mai.test'));
  const id = String(added.body.id);
  asUser(who.agency);
  assert.equal((await call('DELETE', { id })).status, 404, 'a tenant owner cannot remove');
  asUser(who.admin);
  assert.equal((await call('DELETE', { id, crossSite: true })).status, 403);
  assert.equal((await call('DELETE', { id })).status, 200);
  assert.equal((await call('DELETE', { id })).status, 404, 'already gone');
  // A client-scope recipient is not reachable through the MAI team route.
  const own = await addRecipient({ scope: 'client', tenantId: s.tenantId, clientId: s.clientId }, 'dueno2@gallery.test', { userId: who.admin });
  assert.ok(own.ok);
  assert.equal((await call('DELETE', { id: own.ok ? own.recipient.id : '' })).status, 404);
  assert.equal(await removeRecipient({ scope: 'client', tenantId: s.tenantId, clientId: s.clientId }, own.ok ? own.recipient.id : '', { userId: who.admin }), true);

  const audit = (await listRecipientAudit({ scope: 'mai_team' }, 100)).filter((r) => r.email === 'nueva@mai.test' && r.created_at >= since);
  assert.deepEqual(audit.map((r) => r.action), ['removed', 'added']);
  const raw = (await query<{ actor_user_id: string; environment: string }>(`SELECT actor_user_id, environment FROM ops_alert_recipients_audit WHERE email = 'nueva@mai.test' AND created_at >= $1`, [since])).rows;
  assert.equal(raw.length, 2);
  assert.ok(raw.every((r) => r.actor_user_id === who.admin && r.environment === 'production'));
  const clientAudit = await listRecipientAudit({ scope: 'client', tenantId: s.tenantId, clientId: s.clientId }, 100);
  assert.deepEqual(clientAudit.filter((r) => r.email === 'dueno2@gallery.test').map((r) => r.action), ['removed', 'added']);
  await assert.rejects(query(`UPDATE ops_alert_recipients_audit SET email = 'x@y.co' WHERE email = 'nueva@mai.test'`), /insert-only/);
  await assert.rejects(query(`DELETE FROM ops_alert_recipients_audit WHERE email = 'nueva@mai.test'`), /insert-only/);
});
