import { strict as assert } from 'node:assert';
import { createHmac, randomUUID } from 'node:crypto';
import { after, afterEach, test } from 'node:test';
import { query } from '../../src/db/client.js';
import { retireN8nCloud } from '../../src/connections/retireN8n.js';
import { encrypt } from '../../src/crypto.js';
import { setClientModuleEnabled } from '../../src/db/repositories/clientModules.js';
import { listDeliveries } from '../../src/db/repositories/outbound.js';
import { deliveryView, sendTest, createTrigger, updateTrigger, setTriggerEnabled } from '../../src/outbound/service.js';
import { defaultDispatchDeps, runDispatchOnce, type DispatchDeps } from '../../src/outbound/dispatch.js';
import { runSchedulerOnce } from '../../src/outbound/scheduler.js';
import { STUCK_SENDING_MS } from '../../src/outbound/constants.js';
import { STAGING_BLOCKED_MESSAGE } from '../../src/egress.js';
import type { Schedule } from '../../src/outbound/schedule.js';
import type { TransportRequest, TransportResult } from '../../src/outbound/transport.js';
import { cleanupTenant, closeDb, seedMember, seedScenario, seedWorkflow, type Scenario } from './fixtures.js';

/**
 * saas-4A-4 — REMINDERS SENT BY MAI STRAIGHT TO META for a client on «mai» with a WhatsApp connection
 * (src/outbound/direct.ts + dispatch.ts). Same trigger, schedule and Cloud API message as the n8n
 * path (4A-1 contracts, test/integration/n8nSendContracts.test.ts, stay green), with n8n's readable
 * time («3:30 p.m.») applied by MAI. Every value is synthetic; Meta and the webhook are fakes.
 *
 *   route      «mai» + connection → Meta; n8n / shadow / transition → webhook, MAI without a connection → alert
 *   answers    sent; 5xx / 429 / 130429·131000·131016·131048 → retry; a refusal → failed;
 *              no answer / no message id → «Sin confirmar» (never retried)
 *   crash      a direct attempt interrupted mid-send is NEVER resent (unconfirmed), unlike n8n's
 *   record     the sent reminder joins the CONNECTION's thread (thread_namespace), linked to it
 *   alerts     reminder_failed on failed / unconfirmed, either route; no customer text
 *   staging    only the allowed phone id and test recipients — a definite «not sent» otherwise
 */

const tenants: string[] = [];
const APP_SECRET = 'fake-app-secret-4a4';
const savedEnv: Record<string, string | undefined> = {};
const setEnv = (vars: Record<string, string | undefined>) => {
  for (const [k, v] of Object.entries(vars)) {
    if (!(k in savedEnv)) savedEnv[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
};
const metaOn = () =>
  setEnv({
    META_APP_ID: '123456', META_APP_SECRET: APP_SECRET, META_WEBHOOK_VERIFY_TOKEN: 'fake-verify', META_GRAPH_VERSION: 'v25.0',
    // Only the BASE configuration, as on the staging/prod Worker: no Embedded Signup variables.
    META_CHANNELS_ENABLED: undefined, META_SIGNUP_CONFIG_ID: undefined, BETTER_AUTH_URL: undefined,
    MAI_ENV: undefined, RAILWAY_ENVIRONMENT_NAME: undefined, STAGING_META_PHONE_ALLOW: undefined, STAGING_ENGINE_RECIPIENT_ALLOW: undefined,
  });
metaOn();
afterEach(() => metaOn());
after(async () => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  for (const t of tenants) await cleanupTenant(t);
  await closeDb();
});

// ── fixture: Gallery-shaped trigger + a WhatsApp connection on the workflow's namespace ──

const DEST_URL = 'https://n8n.example.com/webhook/mai-reminder';
const REMINDER: Schedule = { anchor: 'appointment.starts_at', offset_minutes: -60, skip_if_created_after_fire: true, quiet_hours: null };
const FIELDS = ['appointment.id', 'appointment.starts_at', 'service.name', 'staff.name', 'contact.id'];
const TEMPLATE = {
  source: 'meta', template_id: '1000000000000001', name: 'recordatorio_cita_final', language: 'es', parameter_format: 'POSITIONAL',
  structure_hash: 'a'.repeat(64), header_text: null, header_param: null,
  body_text: 'Hola {{1}}, te recordamos tu cita de {{2}} a las {{3}} con {{4}}.',
  body_params: [
    { index: 1, field: 'contact.name', fallback: 'Cliente' },
    { index: 2, field: 'service.name', fallback: 'Corte' },
    { index: 3, field: 'appointment.starts_at', fallback: '_' },
    { index: 4, field: 'staff.name', fallback: 'indefinido' },
  ],
  buttons: [
    { index: 0, type: 'QUICK_REPLY', text: 'Confirmar', action: 'confirm' },
    { index: 1, type: 'QUICK_REPLY', text: 'Reprogramar', action: 'change' },
  ],
  quick_reply_payloads: [],
};
const newPhoneId = () => String(100000000000000 + Math.floor(Math.random() * 9e14));
const TOKEN = 'EAAGsyntheticConnectionToken0123456789abcdefABCDEF';
const mins = (n: number) => new Date(Date.now() + n * 60_000);
/** The fixture site is America/Bogota (UTC-5): n8n's «h:mm a.m.|p.m.» of that instant. */
const readable = (d: Date) => {
  const local = new Date(d.getTime() - 5 * 3600_000);
  const h = local.getUTCHours();
  return `${h % 12 === 0 ? 12 : h % 12}:${String(local.getUTCMinutes()).padStart(2, '0')} ${h < 12 ? 'a.m.' : 'p.m.'}`;
};

interface Ctx { s: Scenario; dst: string; trigger: string; workflowRef: string; accountId: string | null; phoneId: string }
async function fixture(o: { mode?: 'mai' | 'n8n' | 'shadow' | null; connection?: boolean } = {}): Promise<Ctx> {
  const s = await seedScenario({ enableScheduling: true, enableCrm: true });
  tenants.push(s.tenantId);
  await setClientModuleEnabled({ tenantId: s.tenantId, clientId: s.clientId, moduleKey: 'inbox', enabled: true });
  const workflowRef = `wf-${randomUUID()}`;
  await seedWorkflow(s.tenantId, s.clientId, workflowRef);
  const dst = (await query<{ id: string }>(
    `INSERT INTO outbound_destinations (tenant_id, client_id, name, url, secret_encrypted) VALUES ($1, $2, 'n8n', $3, $4) RETURNING id`,
    [s.tenantId, s.clientId, DEST_URL, encrypt('whsec_synthetic_4a4_0000000000000000')],
  )).rows[0].id;
  const trigger = (await query<{ id: string }>(
    `INSERT INTO outbound_triggers (tenant_id, client_id, name, enabled, enabled_at, kind, schedule, filters, fields, destination_id, whatsapp_template)
     VALUES ($1, $2, 'Recordatorio', true, $3, 'scheduled', $4, '{}', $5, $6, $7) RETURNING id`,
    [s.tenantId, s.clientId, mins(-7 * 24 * 60), JSON.stringify(REMINDER), FIELDS, dst, JSON.stringify(TEMPLATE)],
  )).rows[0].id;
  const mode = o.mode === undefined ? 'mai' : o.mode;
  if (mode) await query(`INSERT INTO client_assistant_settings (tenant_id, client_id, mode) VALUES ($1, $2, $3)`, [s.tenantId, s.clientId, mode]);
  let accountId: string | null = null;
  const phoneId = newPhoneId();
  if (o.connection !== false) {
    accountId = (await query<{ id: string }>(
      `INSERT INTO inbox_channel_accounts (tenant_id, client_id, kind, transport, label, address, state, external_account_id, waba_id,
                                           access_token_encrypted, last_verified_at, catalog_authorized_at, webhook_verified_at, thread_namespace)
       VALUES ($1, $2, 'whatsapp', 'meta', 'Número de prueba', '+57 300 000 0000', 'connected', $3, '102030405060', $4, now(), now(), now(), $5) RETURNING id`,
      [s.tenantId, s.clientId, phoneId, encrypt(TOKEN), workflowRef],
    )).rows[0].id;
  }
  return { s, dst, trigger, workflowRef, accountId, phoneId };
}
async function customer(c: Ctx, o: { phone: string | null; channelUserId: string; name?: string }, start: Date): Promise<string> {
  const contactId = (await query<{ id: string }>(
    `INSERT INTO contacts (tenant_id, client_id, channel, channel_user_id, phone_e164, name) VALUES ($1, $2, 'whatsapp', $3, $4, $5) RETURNING id`,
    [c.s.tenantId, c.s.clientId, o.channelUserId, o.phone, o.name ?? 'Juan Pérez'],
  )).rows[0].id;
  const end = new Date(start.getTime() + 30 * 60_000);
  return (await query<{ id: string }>(
    `INSERT INTO appointments (tenant_id, client_id, site_id, staff_id, service_id, contact_id, start_at, service_end_at, blocked_from, blocked_until,
                               service_name_snapshot, duration_min_snapshot, origin, created_by_type, status, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $7, $8, 'Corte', 30, 'bot', 'bot', 'scheduled', now() - interval '1 day') RETURNING id`,
    [c.s.tenantId, c.s.clientId, c.s.siteId, c.s.staffA, c.s.serviceHaircut, contactId, start, end],
  )).rows[0].id;
}

// ── fakes ─────────────────────────────────────────────────────────────────────

type MetaReply = { status: number; body: unknown } | 'timeout';
function fakes(meta: () => MetaReply, webhook: () => TransportResult = () => ({ kind: 'response', status: 200, retryAfter: null, body: '{"external_id":"wamid.N8N"}', latencyMs: 5 })) {
  const metaCalls: { url: URL; body: Record<string, unknown>; auth: string }[] = [];
  const webhookCalls: TransportRequest[] = [];
  const deps: DispatchDeps = {
    ...defaultDispatchDeps(),
    transport: async (r) => (webhookCalls.push(r), webhook()),
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    now: () => new Date(),
    random: () => 0.5,
    metaFetch: (async (input: string | URL | Request, init?: RequestInit) => {
      metaCalls.push({ url: new URL(String(input)), body: JSON.parse(String(init?.body)), auth: String((init?.headers as Record<string, string>).Authorization) });
      const r = meta();
      if (r === 'timeout') throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
      return new Response(typeof r.body === 'string' ? r.body : JSON.stringify(r.body), { status: r.status });
    }) as typeof fetch,
  };
  return { deps, metaCalls, webhookCalls };
}
const SENT = (id: string): MetaReply => ({ status: 200, body: { messaging_product: 'whatsapp', contacts: [{ wa_id: '573001234567' }], messages: [{ id }] } });

const deliveries = async (trigger: string) =>
  (await query<{ id: string; status: string; attempt_count: number; external_id: string | null; last_error: string | null; transport: string | null; payload: Record<string, unknown> | null }>(
    `SELECT id, status, attempt_count, external_id, last_error, transport, payload FROM outbound_deliveries WHERE trigger_id = $1 AND is_test = false ORDER BY created_at, id`,
    [trigger],
  )).rows;
const alerts = async (clientId: string) =>
  (await query<{ count: number; detail: Record<string, unknown> }>(`SELECT count, detail FROM ops_alerts WHERE kind = 'reminder_failed' AND client_id = $1`, [clientId])).rows;
const dueNow = (id: string) => query(`UPDATE outbound_deliveries SET next_attempt_at = now() - interval '1 second' WHERE id = $1`, [id]);
const sentParams = (body: Record<string, unknown>) =>
  ((body.template as { components: { type: string; parameters: { text?: string; payload?: string }[] }[] }).components);

// ── tests ─────────────────────────────────────────────────────────────────────

test('«mai» + connection: ONE direct Graph POST with n8n\'s message and readable time; recorded on the connection\'s thread; no webhook', async () => {
  const c = await fixture();
  const start = mins(45);
  const apptId = await customer(c, { phone: '+573001234567', channelUserId: '573001234567' }, start);
  await runSchedulerOnce({ tenantId: c.s.tenantId });
  const f = fakes(() => SENT('wamid.DIRECT-1'));
  await runDispatchOnce(f.deps, { tenantId: c.s.tenantId });

  assert.equal(f.webhookCalls.length, 0, 'n8n is not called');
  assert.equal(f.metaCalls.length, 1);
  const call = f.metaCalls[0];
  assert.equal(call.url.origin + call.url.pathname, `https://graph.facebook.com/v25.0/${c.phoneId}/messages`);
  assert.equal(call.url.searchParams.get('appsecret_proof'), createHmac('sha256', APP_SECRET).update(TOKEN).digest('hex'));
  assert.equal(call.auth, `Bearer ${TOKEN}`);
  assert.equal(call.body.messaging_product, 'whatsapp');
  assert.equal(call.body.to, '573001234567');
  assert.equal((call.body.template as { name: string }).name, 'recordatorio_cita_final');
  const comps = sentParams(call.body);
  const body = comps.find((x) => x.type === 'body')!;
  assert.deepEqual(body.parameters.map((p) => p.text), ['Juan Pérez', 'Corte', readable(start), body.parameters[3].text], 'param 3 = n8n\'s «h:mm a.m./p.m.»');
  assert.match(body.parameters[2].text!, /^\d{1,2}:\d{2} (a|p)\.m\.$/);
  const buttons = comps.filter((x) => x.type === 'button').map((x) => x.parameters[0].payload);
  assert.deepEqual(buttons, [`confirm:${apptId}`, `change:${apptId}`]);

  const [d] = await deliveries(c.trigger);
  assert.equal(d.status, 'succeeded');
  assert.equal(d.transport, 'meta');
  assert.equal(d.external_id, 'wamid.DIRECT-1');
  const stored = ((d.payload!.data as Record<string, unknown>).whatsapp as { message: Record<string, unknown> }).message;
  assert.deepEqual(stored, call.body, 'the stored payload is exactly what Meta received');
  const view = deliveryView((await listDeliveries(c.s.tenantId, c.s.clientId, { triggerId: c.trigger }))[0]);
  assert.equal(view.transport, 'meta');

  // rem-2: on the connection's thread (its thread_namespace = the workflow), linked to the connection.
  const rec = (await query<{ n8n_workflow_id: string; conversation_ref: string; text: string; sender: string; linked: string | null }>(
    `SELECT c.n8n_workflow_id, c.conversation_ref, m.text, m.sender,
            (SELECT cc.account_id::text FROM inbox_channel_conversations cc WHERE cc.conversation_id = c.id) AS linked
       FROM handoff_messages m JOIN conversations c ON c.id = m.conversation_id WHERE c.tenant_id = $1 AND m.external_message_id = 'wamid.DIRECT-1'`,
    [c.s.tenantId],
  )).rows;
  assert.equal(rec.length, 1);
  assert.equal(rec[0].n8n_workflow_id, c.workflowRef);
  assert.equal(rec[0].conversation_ref, '573001234567');
  assert.equal(rec[0].sender, 'bot');
  assert.ok(rec[0].text.includes(readable(start)), 'the Inbox shows the time the customer read');
  assert.equal(rec[0].linked, c.accountId);
  const dest = (await query<{ consecutive_failures: number }>(`SELECT consecutive_failures FROM outbound_destinations WHERE id = $1`, [c.dst])).rows[0];
  assert.equal(dest.consecutive_failures, 0);
  assert.equal((await alerts(c.s.clientId)).length, 0);
});

test('n8n, shadow and missing switch still use the webhook', async () => {
  for (const o of [{ mode: 'n8n' as const }, { mode: 'shadow' as const }, { mode: null }]) {
    const c = await fixture(o);
    await customer(c, { phone: '+573001234568', channelUserId: '573001234568' }, mins(46));
    await runSchedulerOnce({ tenantId: c.s.tenantId });
    const f = fakes(() => SENT('wamid.NO'));
    await runDispatchOnce(f.deps, { tenantId: c.s.tenantId });
    assert.equal(f.metaCalls.length, 0, JSON.stringify(o));
    assert.equal(f.webhookCalls.length, 1, JSON.stringify(o));
    const [d] = await deliveries(c.trigger);
    assert.equal(d.status, 'succeeded');
    assert.equal(d.transport, null, 'the webhook path never writes the mark');
  }
});

test('Meta\'s answers: 5xx and transient codes retry (same delivery); a refusal fails with its code + reminder_failed (no customer text)', async () => {
  const c = await fixture();
  await customer(c, { phone: '+573001234569', channelUserId: '573001234569', name: 'Nombre Privado' }, mins(47));
  await runSchedulerOnce({ tenantId: c.s.tenantId });
  const replies: MetaReply[] = [
    { status: 503, body: { error: { code: 2, message: 'Service temporarily unavailable' } } },
    { status: 400, body: { error: { code: 131048, message: 'Spam rate limit hit' } } },
    { status: 400, body: { error: { code: 131026, message: 'Message undeliverable' } } },
  ];
  const f = fakes(() => replies.shift()!);
  await runDispatchOnce(f.deps, { tenantId: c.s.tenantId });
  let [d] = await deliveries(c.trigger);
  assert.equal(d.status, 'pending', '503 → retry');
  assert.match(d.last_error ?? '', /se reintentará \(HTTP 503 · código 2\)/);
  await dueNow(d.id);
  await runDispatchOnce(f.deps, { tenantId: c.s.tenantId });
  [d] = await deliveries(c.trigger);
  assert.equal(d.status, 'pending', '131048 → retry');
  await dueNow(d.id);
  await runDispatchOnce(f.deps, { tenantId: c.s.tenantId });
  [d] = await deliveries(c.trigger);
  assert.equal(d.status, 'failed');
  assert.equal(d.last_error, 'Meta rechazó el recordatorio (HTTP 400 · código 131026).');
  assert.equal(f.metaCalls.length, 3);
  assert.equal(new Set(f.metaCalls.map((x) => JSON.stringify(x.body))).size, 1, 'the same message every time');
  const a = await alerts(c.s.clientId);
  assert.equal(a.length, 1);
  assert.equal(a[0].detail.route, 'meta');
  assert.equal(a[0].detail.status, 'failed');
  assert.ok(!JSON.stringify(a[0].detail).includes('Nombre Privado') && !JSON.stringify(a[0].detail).includes('573001234569'), 'no customer data in the alert');
  const dest = (await query<{ consecutive_failures: number; status: string }>(`SELECT consecutive_failures, status FROM outbound_destinations WHERE id = $1`, [c.dst])).rows[0];
  assert.deepEqual(dest, { consecutive_failures: 0, status: 'active' }, 'direct failures never touch the webhook destination');
});

test('no answer, or a success without a message id → «Sin confirmar»: terminal, never retried, alerted', async () => {
  for (const reply of ['timeout' as const, { status: 200, body: { messaging_product: 'whatsapp' } }]) {
    const c = await fixture();
    await customer(c, { phone: '+573001234570', channelUserId: '573001234570' }, mins(48));
    await runSchedulerOnce({ tenantId: c.s.tenantId });
    const f = fakes(() => reply);
    await runDispatchOnce(f.deps, { tenantId: c.s.tenantId });
    const [d] = await deliveries(c.trigger);
    assert.equal(d.status, 'unconfirmed');
    assert.match(d.last_error ?? '', /^Sin confirmar: /);
    await dueNow(d.id);
    await runDispatchOnce(f.deps, { tenantId: c.s.tenantId });
    assert.equal(f.metaCalls.length, 1, 'never sent again');
    const a = await alerts(c.s.clientId);
    assert.equal(a.length, 1);
    assert.equal(a[0].detail.status, 'unconfirmed');
    assert.equal(deliveryView((await listDeliveries(c.s.tenantId, c.s.clientId, { status: 'unconfirmed' }))[0]).status, 'unconfirmed');
  }
});

test('a worker dying mid-send: a direct attempt is NEVER resent (unconfirmed + alert); a webhook attempt still goes back to pending', async () => {
  const c = await fixture();
  await customer(c, { phone: '+573001234571', channelUserId: '573001234571' }, mins(49));
  await runSchedulerOnce({ tenantId: c.s.tenantId });
  const [d0] = await deliveries(c.trigger);
  await query(
    `UPDATE outbound_deliveries SET status = 'sending', transport = 'meta', attempt_count = 1, sending_started_at = now() - make_interval(secs => $2) WHERE id = $1`,
    [d0.id, STUCK_SENDING_MS / 1000 + 60],
  );
  const f = fakes(() => SENT('wamid.SHOULD-NOT'));
  await runDispatchOnce(f.deps, { tenantId: c.s.tenantId });
  assert.equal(f.metaCalls.length + f.webhookCalls.length, 0, 'nothing is sent again');
  const [d] = await deliveries(c.trigger);
  assert.equal(d.status, 'unconfirmed');
  assert.match(d.last_error ?? '', /se interrumpió/);
  assert.equal((await alerts(c.s.clientId))[0]?.detail.status, 'unconfirmed');

  // The same crash on the webhook path (no mark): today's contract — pending and re-POSTed (4A-1).
  const w = await fixture({ mode: 'n8n' });
  await customer(w, { phone: '+573001234572', channelUserId: '573001234572' }, mins(50));
  await runSchedulerOnce({ tenantId: w.s.tenantId });
  const [w0] = await deliveries(w.trigger);
  await query(`UPDATE outbound_deliveries SET status = 'sending', attempt_count = 1, sending_started_at = now() - make_interval(secs => $2) WHERE id = $1`, [w0.id, STUCK_SENDING_MS / 1000 + 60]);
  const g = fakes(() => SENT('wamid.X'));
  await runDispatchOnce(g.deps, { tenantId: w.s.tenantId });
  assert.equal(g.webhookCalls.length, 1);
  assert.equal((await deliveries(w.trigger))[0].status, 'succeeded');
});

test('back to n8n between attempts: the retry goes through the webhook and the mark is cleared', async () => {
  const c = await fixture();
  await customer(c, { phone: '+573001234573', channelUserId: '573001234573' }, mins(51));
  await runSchedulerOnce({ tenantId: c.s.tenantId });
  const f = fakes(() => ({ status: 503, body: { error: { code: 1 } } }));
  await runDispatchOnce(f.deps, { tenantId: c.s.tenantId });
  let [d] = await deliveries(c.trigger);
  assert.equal(d.status, 'pending');
  assert.equal(d.transport, 'meta');
  await query(`UPDATE client_assistant_settings SET mode = 'n8n' WHERE client_id = $1`, [c.s.clientId]);
  await dueNow(d.id);
  await runDispatchOnce(f.deps, { tenantId: c.s.tenantId });
  [d] = await deliveries(c.trigger);
  assert.equal(f.webhookCalls.length, 1);
  assert.equal(d.status, 'succeeded');
  assert.equal(d.transport, null);
});

test('a reminder that fails through the webhook raises reminder_failed too; a BSUID customer is addressed through `recipient`', async () => {
  const w = await fixture({ mode: 'n8n' });
  await customer(w, { phone: '+573001234574', channelUserId: '573001234574' }, mins(52));
  await runSchedulerOnce({ tenantId: w.s.tenantId });
  const g = fakes(() => SENT('x'), () => ({ kind: 'response', status: 422, retryAfter: null, body: '{"error_code":132001}', latencyMs: 5 }));
  await runDispatchOnce(g.deps, { tenantId: w.s.tenantId });
  assert.equal((await deliveries(w.trigger))[0].status, 'failed');
  const a = await alerts(w.s.clientId);
  assert.equal(a.length, 1);
  assert.equal(a[0].detail.route, 'webhook');

  const c = await fixture();
  await customer(c, { phone: null, channelUserId: 'CO.1234567890123456' }, mins(53));
  await runSchedulerOnce({ tenantId: c.s.tenantId });
  const f = fakes(() => SENT('wamid.BSUID'));
  await runDispatchOnce(f.deps, { tenantId: c.s.tenantId });
  assert.equal(f.metaCalls.length, 1);
  assert.equal(f.metaCalls[0].body.recipient, 'CO.1234567890123456');
  assert.equal(f.metaCalls[0].body.to, undefined);
});

test('staging: only an allowed phone id and a test recipient — otherwise a definite «not sent», before any call, without an alert', async () => {
  const c = await fixture();
  await customer(c, { phone: '+573001234575', channelUserId: '573001234575' }, mins(54));
  await runSchedulerOnce({ tenantId: c.s.tenantId });
  setEnv({ MAI_ENV: 'staging', STAGING_META_PHONE_ALLOW: c.phoneId, STAGING_ENGINE_RECIPIENT_ALLOW: '573000000001' });
  const f = fakes(() => SENT('wamid.STG'));
  await runDispatchOnce(f.deps, { tenantId: c.s.tenantId });
  let [d] = await deliveries(c.trigger);
  assert.equal(f.metaCalls.length, 0, 'a real customer\'s phone is never called from staging');
  assert.equal(d.status, 'failed');
  assert.equal(d.last_error, STAGING_BLOCKED_MESSAGE);
  assert.equal((await alerts(c.s.clientId)).length, 0);

  const t = await fixture();
  await customer(t, { phone: '+573000000001', channelUserId: '573000000001' }, mins(55));
  await runSchedulerOnce({ tenantId: t.s.tenantId });
  setEnv({ STAGING_META_PHONE_ALLOW: '999' });
  const g = fakes(() => SENT('wamid.STG2'));
  await runDispatchOnce(g.deps, { tenantId: t.s.tenantId });
  [d] = await deliveries(t.trigger);
  assert.equal(g.metaCalls.length, 0, 'a phone id outside STAGING_META_PHONE_ALLOW never calls Meta');
  assert.equal(d.status, 'failed');
  setEnv({ STAGING_META_PHONE_ALLOW: t.phoneId });
  await query(`UPDATE outbound_deliveries SET status = 'pending', next_attempt_at = now() - interval '1 second' WHERE id = $1`, [d.id]);
  await runDispatchOnce(g.deps, { tenantId: t.s.tenantId });
  assert.equal(g.metaCalls.length, 1, 'the test phone through the allowed number: sent');
  assert.equal((await deliveries(t.trigger))[0].status, 'succeeded');
});

test('pending shared entry: a reminder uses the existing destination exactly once', async () => {
  const c = await fixture();
  await query("UPDATE inbox_channel_accounts SET state='verification_pending', send_verified_at=now(), webhook_verified_at=NULL WHERE id=$1", [c.accountId]);
  await customer(c, { phone: '+573000001106', channelUserId: '573000001106' }, mins(46));
  await runSchedulerOnce({ tenantId: c.s.tenantId });
  const f = fakes(() => SENT('wamid.should-not-send'));
  await runDispatchOnce(f.deps, { tenantId: c.s.tenantId });
  assert.equal(f.metaCalls.length, 0);
  assert.equal(f.webhookCalls.length, 1);
  assert.equal((await deliveries(c.trigger))[0].status, 'succeeded');
});

test('an active MAI reminder ignores a paused webhook, even with two schedulers and workers', async () => {
  const c = await fixture();
  await query("UPDATE outbound_destinations SET status='paused' WHERE id=$1", [c.dst]);
  await customer(c, { phone: '+573000001190', channelUserId: '573000001190' }, mins(45));
  const scope = { tenantId: c.s.tenantId };
  await Promise.all([runSchedulerOnce(scope), runSchedulerOnce(scope)]);
  const f = fakes(() => SENT('wamid.only-once'));
  await Promise.all([runDispatchOnce(f.deps, scope), runDispatchOnce(f.deps, scope)]);
  assert.equal(f.metaCalls.length, 1);
  assert.equal(f.webhookCalls.length, 0);
  assert.deepEqual((await deliveries(c.trigger)).map(d => [d.status, d.transport]), [['succeeded', 'meta']]);
  const dest = await query('SELECT status, consecutive_failures FROM outbound_destinations WHERE id=$1', [c.dst]);
  assert.deepEqual(dest.rows, [{ status: 'paused', consecutive_failures: 0 }]);
});

test('pausing the old destination after scheduling cannot strand a direct reminder', async () => {
  const c = await fixture();
  const scope = { tenantId: c.s.tenantId };
  await customer(c, { phone: '+573000001191', channelUserId: '573000001191' }, mins(44));
  await runSchedulerOnce(scope);
  const [before] = await deliveries(c.trigger);
  await query("UPDATE outbound_destinations SET status='auto_paused' WHERE id=$1", [c.dst]);
  const f = fakes(() => SENT('wamid.after-pause'));
  await runDispatchOnce(f.deps, scope);
  assert.equal(f.metaCalls.length, 1);
  assert.equal(f.webhookCalls.length, 0);
  assert.deepEqual((await deliveries(c.trigger)).map(d => [d.id, d.status]), [[before.id, 'succeeded']]);
});

test('a paused webhook stays paused for a business on the legacy route', async () => {
  const c = await fixture({ mode: 'n8n' });
  await query("UPDATE outbound_destinations SET status='paused' WHERE id=$1", [c.dst]);
  await customer(c, { phone: '+573000001192', channelUserId: '573000001192' }, mins(42));
  await runSchedulerOnce({ tenantId: c.s.tenantId });
  const f = fakes(() => SENT('wamid.unexpected'));
  await runDispatchOnce(f.deps, { tenantId: c.s.tenantId });
  assert.equal(f.metaCalls.length + f.webhookCalls.length, 0);
  assert.deepEqual(await deliveries(c.trigger), []);
});

test('MAI without a connection or Worker configuration alerts and never calls the webhook', async () => {
  for (const connection of [false, true]) {
    const c = await fixture({ connection });
    if (connection) setEnv({ META_APP_SECRET: undefined });
    await customer(c, { phone: '+573001234568', channelUserId: '573001234568' }, mins(46));
    await runSchedulerOnce({ tenantId: c.s.tenantId });
    const f = fakes(() => SENT('wamid.NO'));
    await runDispatchOnce(f.deps, { tenantId: c.s.tenantId });
    assert.equal(f.metaCalls.length, 0);
    assert.equal(f.webhookCalls.length, 0);
    assert.equal((await deliveries(c.trigger))[0].status, 'failed');
    assert.equal((await alerts(c.s.clientId)).length, 1);
  }
});

test('no URL anywhere, and pending legacy deliveries survive a paused destination at cutover', async () => {
  for (const legacy of [false, true]) {
    const c = await fixture();
    if (!legacy) {
      await query('UPDATE outbound_triggers SET destination_id=NULL WHERE id=$1', [c.trigger]);
      await query('DELETE FROM outbound_destinations WHERE id=$1', [c.dst]);
      await assert.rejects(query('UPDATE outbound_triggers SET whatsapp_template=NULL WHERE id=$1', [c.trigger]), { code: '23514' });
    }
    await customer(c, { phone: '+573001234568', channelUserId: '573001234568' }, mins(46));
    await runSchedulerOnce({ tenantId: c.s.tenantId });
    const [d] = await deliveries(c.trigger);
    if (legacy) {
      await query('UPDATE outbound_deliveries SET destination_id=$2 WHERE id=$1', [d.id, c.dst]);
      await query("UPDATE outbound_destinations SET status='paused' WHERE id=$1", [c.dst]);
    }
    const f = fakes(() => SENT('wamid.' + d.id));
    await runDispatchOnce(f.deps, { tenantId: c.s.tenantId });
    assert.equal(f.metaCalls.length, 1);
    assert.equal(f.webhookCalls.length, 0);
    assert.deepEqual((await query('SELECT id, destination_id, status FROM outbound_deliveries WHERE trigger_id=$1', [c.trigger])).rows,
      [{ id: d.id, destination_id: null, status: 'succeeded' }]);
  }
});

test('a native reminder can be created, edited and enabled without a destination, only with MAI and a template', async () => {
  const c = await fixture();
  const ctx = { tenantId: c.s.tenantId, clientId: c.s.clientId, actorUserId: await seedMember(c.s.tenantId, { role: 'owner' }) };
  const input = { name: 'Prueba directa', kind: 'scheduled', schedule: REMINDER, fields: FIELDS, whatsapp_template: { name: 'aviso', language: 'es_CO', body_text: 'Te recordamos tu cita.', body_params: [], quick_reply_payloads: [] }, destination_id: null };
  const blocked = await sendTest(ctx, c.dst, { trigger_id: c.trigger });
  assert.ok(!blocked.ok && blocked.status === 409);
  const created = await createTrigger(ctx, input);
  assert.ok(created.ok, created.ok ? undefined : JSON.stringify(created));
  assert.equal(created.value.destination_id, null);
  const id = created.value.id;
  assert.ok((await updateTrigger(ctx, id, { name: 'Aviso directo' })).ok);
  assert.ok((await setTriggerEnabled(ctx, id, false)).ok);
  assert.ok((await setTriggerEnabled(ctx, id, true)).ok);
  assert.equal((await updateTrigger(ctx, id, { whatsapp_template: null })).ok, false);
  assert.equal((await createTrigger(ctx, { ...input, whatsapp_template: null })).ok, false);
  await query("UPDATE client_assistant_settings SET mode='n8n' WHERE client_id=$1", [ctx.clientId]);
  assert.equal((await createTrigger(ctx, { ...input, name: 'Sin conexión' })).ok, false);
});

test('retiro: no interrumpir la cola, conservar la cita y enviar una sola vez por Meta cuando el destino quede pausado', async () => {
  const c = await fixture();
  const { tenantId } = c.s;
  const actor = await seedMember(tenantId, { role: 'owner' });
  const base = 'https://synthetic-304.app.n8n.cloud';
  const id = (await query('UPDATE n8n_connections SET n8n_base_url=$2 WHERE tenant_id=$1 RETURNING id', [tenantId, base])).rows[0].id;
  await query('UPDATE outbound_destinations SET url=$2 WHERE id=$1', [c.dst, base + '/webhook/demo']);
  await customer(c, { phone: '+573000000001', channelUserId: '573000000001' }, mins(45));
  await runSchedulerOnce({ tenantId });
  const [pending] = await deliveries(c.trigger);
  await query('UPDATE outbound_deliveries SET destination_id=$2 WHERE id=$1', [pending.id, c.dst]);
  assert.equal((await retireN8nCloud(tenantId, actor, id)).ok, false);
  assert.equal((await query('SELECT status FROM outbound_destinations WHERE id=$1', [c.dst])).rows[0].status, 'active');
  const f = fakes(() => SENT('wamid.' + randomUUID()));
  await runDispatchOnce(f.deps, { tenantId });
  assert.deepEqual(await retireN8nCloud(tenantId, actor, id), { ok: true, destinations: 1, webhooks: 0 });
  await customer({ ...c, s: { ...c.s, staffA: c.s.staffB } }, { phone: '+573000000002', channelUserId: '573000000002' }, mins(55));
  await runSchedulerOnce({ tenantId });
  await Promise.all([runDispatchOnce(f.deps, { tenantId }), runDispatchOnce(f.deps, { tenantId })]);
  assert.deepEqual([f.metaCalls.length, f.webhookCalls.length], [2, 0]);
  assert.deepEqual((await deliveries(c.trigger)).map(r => r.status), ['succeeded', 'succeeded']);
});
