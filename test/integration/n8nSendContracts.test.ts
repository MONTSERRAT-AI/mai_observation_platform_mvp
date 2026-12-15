import { strict as assert } from 'node:assert';
import { createHmac, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, mock, test } from 'node:test';
import { query } from '../../src/db/client.js';
import { encrypt } from '../../src/crypto.js';
import { setClientModuleEnabled } from '../../src/db/repositories/clientModules.js';
import { getOrCreateConversation } from '../../src/db/repositories/handoff.js';
import { upsertWebhook } from '../../src/db/repositories/webhooks.js';
import { runDispatchOnce, type DispatchDeps } from '../../src/outbound/dispatch.js';
import { runSchedulerOnce } from '../../src/outbound/scheduler.js';
import { RETRY_SCHEDULE_MS, STUCK_SENDING_MS, USER_AGENT } from '../../src/outbound/constants.js';
import { verifySignature } from '../../src/outbound/signing.js';
import type { Schedule } from '../../src/outbound/schedule.js';
import type { TransportRequest, TransportResult } from '../../src/outbound/transport.js';
import { cleanupTenant, closeDb, seedMember, seedScenario, seedWorkflow, type Scenario } from './fixtures.js';

/**
 * saas-4A-1 — CONTRACT TESTS: the two requests MAI sends to n8n today, pinned byte for byte.
 *
 * saas-4A moves human replies (4A-2) and reminders (4A-4) to a direct Meta send for clients on «mai».
 * Clients on n8n (Gallery during the change, and anyone who switches back) must keep receiving
 * EXACTLY today's requests, because Gallery's two n8n workflows parse them:
 *
 *   1. Human reply from the Inbox → the handoff webhook (n8n workflow «handoff send»):
 *      body {type, idempotency_key, workflow_ref, conversation_ref, text, agent}, header
 *      X-Handoff-Signature: sha256=<hex HMAC of the raw body>, 10 s, no redirects, and how each answer
 *      of that workflow is read (sent / rejected / invalid signature / anything else). No automatic
 *      retry; «Reintentar» re-POSTs the SAME row with the SAME idempotency key.
 *   2. Reminder → the outbound destination (n8n workflow «reminder»): the MAI-* headers, the
 *      MAI-Signature, the envelope, the ready Cloud API message in data.whatsapp.message for a trigger
 *      shaped like Gallery's (linked template, 4 params with fallbacks, ISO start time that n8n
 *      reformats, Confirmar/Reprogramar payloads), how n8n's answers are read (200 + external_id,
 *      503 → retry on the schedule, 422 → failed), the stable delivery_id n8n dedupes on, and the
 *      rem-2 record of the sent reminder in the customer's conversation.
 *
 * Every value here is synthetic. Nothing leaves the process: fetch and the outbound transport are fakes.
 */

// ── harness: the real server actions with only the session/Next shims replaced ──────────────────────

let CURRENT: { id: string; email: string } | null = null;
mock.module('../../web/lib/session.ts', { namedExports: { getServerSession: async () => (CURRENT ? { user: CURRENT, session: {} } : null) } });
const req = createRequire(pathToFileURL(resolve(process.cwd(), 'web/lib/access.ts')));
const urlOf = (spec: string) => pathToFileURL(req.resolve(spec)).href;
mock.module(urlOf('next/navigation'), { namedExports: { redirect: () => { throw new Error('redirect'); }, notFound: () => { throw new Error('notFound'); } } });
mock.module(urlOf('next/headers'), { namedExports: { headers: async () => new Headers(), cookies: async () => ({ get: () => undefined, getAll: () => [] }) } });
mock.module(urlOf('next/cache'), { namedExports: { revalidatePath: () => {}, revalidateTag: () => {} } });
const { sendMessageAction, retrySendAction } = await import('../../web/lib/sendActions.js');
const { sendToWebhook, INVALID_SIGNATURE_CODE } = await import('../../web/lib/sendToWebhook.js');

const tenants: string[] = [];
const originalFetch = globalThis.fetch;
after(async () => {
  globalThis.fetch = originalFetch;
  for (const t of tenants) await cleanupTenant(t);
  await closeDb();
});

// ── 1. Human reply → n8n handoff webhook ─────────────────────────────────────────────────────────────

const HOOK_URL = 'https://n8n.example.com/webhook/handoff-send';

interface Posted { url: string; init: RequestInit; raw: string; body: Record<string, unknown> }
type Answer = () => Response | Promise<Response>;
let answer: Answer = () => Response.json({ status: 'sent', external_message_id: 'wamid.HUMAN-1' });
const posted: Posted[] = [];
globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
  const raw = String(init?.body ?? '');
  posted.push({ url: String(url), init: init ?? {}, raw, body: JSON.parse(raw) as Record<string, unknown> });
  return answer();
}) as typeof fetch;

async function humanFixture(o: { conversationRef?: string; lastUserMessageHoursAgo?: number } = {}) {
  posted.length = 0;
  answer = () => Response.json({ status: 'sent', external_message_id: 'wamid.HUMAN-1' });
  const s = await seedScenario();
  tenants.push(s.tenantId);
  await setClientModuleEnabled({ tenantId: s.tenantId, clientId: s.clientId, moduleKey: 'inbox', enabled: true });
  const userId = await seedMember(s.tenantId, { role: 'member', clientId: s.clientId });
  await query(`UPDATE "user" SET name = 'Agente Prueba' WHERE id = $1`, [userId]);
  CURRENT = { id: userId, email: `${userId}@test.local` };
  const workflowRef = `wf-${randomUUID()}`;
  await seedWorkflow(s.tenantId, s.clientId, workflowRef);
  const { createdSecret } = await upsertWebhook({ tenantId: s.tenantId, n8nWorkflowId: workflowRef, url: HOOK_URL, actor: { userId } });
  assert.ok(createdSecret);
  const conversationRef = o.conversationRef ?? '573001112233';
  const conv = await getOrCreateConversation(s.tenantId, workflowRef, conversationRef);
  await query(
    `UPDATE conversations SET mode = 'human', assigned_agent_user_id = $2, last_user_message_at = now() - make_interval(hours => $3) WHERE id = $1`,
    [conv.id, userId, o.lastUserMessageHoursAgo ?? 1],
  );
  return { s, userId, workflowRef, secret: createdSecret, conversationRef, conversationId: conv.id };
}

const sign = (secret: string, raw: string) => 'sha256=' + createHmac('sha256', secret).update(raw, 'utf8').digest('hex');
const hookRow = async (tenantId: string, wf: string) =>
  (await query<{ last_delivery_status: string | null }>(`SELECT last_delivery_status FROM handoff_webhooks WHERE tenant_id = $1 AND n8n_workflow_id = $2`, [tenantId, wf])).rows[0];
const humanRows = async (conversationId: string) =>
  (await query<{ id: string; sender: string; status: string; external_message_id: string | null; failure_code: string | null; failure_detail: string | null; text: string }>(
    `SELECT id, sender, status, external_message_id, failure_code, failure_detail, text FROM handoff_messages WHERE conversation_id = $1 ORDER BY created_at, id`,
    [conversationId],
  )).rows;

test('human reply: exactly one signed POST with today\'s body, key order and headers; sent → stored with the wamid', async () => {
  const f = await humanFixture();
  const r = await sendMessageAction(f.s.clientId, f.conversationId, 'Hola, te escribe el equipo.');
  assert.ok(r.ok);
  assert.equal(posted.length, 1);
  const p = posted[0];
  const [row] = await humanRows(f.conversationId);

  assert.equal(p.url, HOOK_URL);
  assert.equal(p.init.method, 'POST');
  assert.equal(p.init.redirect, 'error', 'redirects are never followed');
  assert.ok(p.init.signal instanceof AbortSignal, 'the request carries the timeout signal');
  const headers = new Headers(p.init.headers);
  assert.deepEqual([...headers.keys()].sort(), ['content-type', 'x-handoff-signature']);
  assert.equal(headers.get('content-type'), 'application/json');
  assert.equal(headers.get('x-handoff-signature'), sign(f.secret, p.raw), 'HMAC-SHA256 of the exact raw bytes');

  // The raw bytes, key order included: n8n verifies the signature over exactly this string.
  assert.equal(p.raw, JSON.stringify({
    type: 'handoff.send_message',
    idempotency_key: row.id,
    workflow_ref: f.workflowRef,
    conversation_ref: f.conversationRef,
    text: 'Hola, te escribe el equipo.',
    agent: { id: f.userId, name: 'Agente Prueba' },
  }));

  assert.equal(row.sender, 'human_agent');
  assert.equal(row.status, 'sent');
  assert.equal(row.external_message_id, 'wamid.HUMAN-1');
  assert.equal((await hookRow(f.s.tenantId, f.workflowRef)).last_delivery_status, 'sent');
});

test('human reply: a BSUID conversation_ref travels unchanged (n8n picks `recipient` itself); no 24 h check on the n8n path', async () => {
  const f = await humanFixture({ conversationRef: 'CO.9876543210987', lastUserMessageHoursAgo: 30 });
  const r = await sendMessageAction(f.s.clientId, f.conversationId, 'Seguimos atentos.');
  assert.ok(r.ok, 'the n8n path does not block a closed window today');
  assert.equal(posted.length, 1);
  assert.equal(posted[0].body.conversation_ref, 'CO.9876543210987');
  assert.equal((await humanRows(f.conversationId))[0].status, 'sent');
});

test('human reply: every answer of the n8n workflow is read as today, and nothing is retried automatically', async () => {
  const cases: Array<{ name: string; answer: Answer; status: string; code: string | null; detail?: RegExp | string; hook: string }> = [
    { name: 'sent without a wamid', answer: () => Response.json({ status: 'sent' }), status: 'sent', code: null, hook: 'sent' },
    {
      name: 'rejected CHANNEL_ERROR with provider numbers',
      answer: () => Response.json({ status: 'rejected', code: 'CHANNEL_ERROR', detail: 'No se pudo enviar por el canal.', provider: { http_status: 400, code: 131047, message: 'provider free text' } }),
      status: 'failed', code: 'CHANNEL_ERROR', detail: 'No se pudo enviar por el canal. (HTTP 400 · código 131047)', hook: 'rejected',
    },
    { name: 'rejected without a code', answer: () => Response.json({ status: 'rejected' }), status: 'failed', code: 'REJECTED', hook: 'rejected' },
    { name: 'HTTP 401', answer: () => new Response('unauthorized', { status: 401 }), status: 'failed', code: INVALID_SIGNATURE_CODE, hook: 'rejected' },
    { name: '200 «invalid signature» (Gallery\'s n8n)', answer: () => new Response('invalid signature', { status: 200 }), status: 'failed', code: INVALID_SIGNATURE_CODE, hook: 'rejected' },
    { name: 'HTTP 500', answer: () => new Response('{}', { status: 500 }), status: 'failed', code: 'DELIVERY_FAILED', detail: 'Webhook returned HTTP 500.', hook: 'failed' },
    { name: 'unreadable 200', answer: () => new Response('<html>', { status: 200 }), status: 'failed', code: 'DELIVERY_FAILED', detail: 'Webhook returned an unreadable response.', hook: 'failed' },
    { name: 'unknown status', answer: () => Response.json({ status: 'queued' }), status: 'failed', code: 'DELIVERY_FAILED', detail: 'Webhook returned an unrecognized response.', hook: 'failed' },
    { name: 'network error', answer: () => { throw new TypeError('fetch failed'); }, status: 'failed', code: 'DELIVERY_FAILED', detail: 'Delivery failed.', hook: 'failed' },
    {
      name: 'timeout (abort)',
      answer: () => { const e = new Error('aborted'); e.name = 'AbortError'; throw e; },
      status: 'failed', code: 'DELIVERY_FAILED', detail: 'Delivery timed out.', hook: 'failed',
    },
  ];
  for (const c of cases) {
    const f = await humanFixture();
    answer = c.answer;
    const r = await sendMessageAction(f.s.clientId, f.conversationId, `caso ${c.name}`);
    assert.ok(r.ok, c.name);
    assert.equal(posted.length, 1, `${c.name}: one POST, no automatic retry`);
    const [row] = await humanRows(f.conversationId);
    assert.equal(row.status, c.status, c.name);
    assert.equal(row.failure_code, c.code, c.name);
    if (typeof c.detail === 'string') assert.equal(row.failure_detail, c.detail, c.name);
    if (c.code === 'CHANNEL_ERROR') assert.ok(!String(row.failure_detail).includes('provider free text'), 'only the provider\'s numbers ride along, never its text');
    assert.equal((await hookRow(f.s.tenantId, f.workflowRef)).last_delivery_status, c.hook, c.name);
  }
});

test('human reply: «Reintentar» re-POSTs the same row with the same idempotency key and the same body; a sent row is never re-POSTed', async () => {
  const f = await humanFixture();
  answer = () => new Response('{}', { status: 502 });
  await sendMessageAction(f.s.clientId, f.conversationId, 'Mensaje con reintento');
  const [failed] = await humanRows(f.conversationId);
  assert.equal(failed.status, 'failed');

  answer = () => Response.json({ status: 'sent', external_message_id: 'wamid.RETRY-1' });
  const r = await retrySendAction(f.s.clientId, f.conversationId, failed.id);
  assert.ok(r.ok);
  assert.equal(posted.length, 2);
  assert.equal(posted[1].raw, posted[0].raw, 'byte-identical body: n8n sees the same idempotency_key');
  assert.equal(posted[1].body.idempotency_key, failed.id);
  const rows = await humanRows(f.conversationId);
  assert.equal(rows.length, 1, 'no second row');
  assert.equal(rows[0].status, 'sent');
  assert.equal(rows[0].external_message_id, 'wamid.RETRY-1');

  const again = await retrySendAction(f.s.clientId, f.conversationId, failed.id);
  assert.equal(again.ok, false);
  assert.equal(posted.length, 2, 'an already-sent message is never POSTed again');
});

test('human reply: the webhook call gives up after exactly 10 seconds', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    let aborted = false;
    answer = () => new Promise<Response>(() => {});
    globalThis.fetch = ((_url: string, init?: RequestInit) =>
      new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener('abort', () => {
          aborted = true;
          const e = new Error('aborted');
          e.name = 'AbortError';
          reject(e);
        });
      })) as typeof fetch;
    const pending = sendToWebhook({ url: HOOK_URL, secret: 'whsec_synthetic', body: {
      type: 'handoff.send_message', idempotency_key: randomUUID(), workflow_ref: 'wf', conversation_ref: '573000000000', text: 't', agent: { id: 'u', name: null },
    } });
    mock.timers.tick(9_999);
    await Promise.resolve();
    assert.equal(aborted, false, 'still waiting at 9.999 s');
    mock.timers.tick(1);
    assert.equal(aborted, true, 'aborted at exactly 10 s');
    assert.deepEqual(await pending, { kind: 'failed', detail: 'Delivery timed out.' });
  } finally {
    mock.timers.reset();
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const raw = String(init?.body ?? '');
      posted.push({ url: String(url), init: init ?? {}, raw, body: JSON.parse(raw) as Record<string, unknown> });
      return answer();
    }) as typeof fetch;
  }
});

// ── 2. Reminder → n8n outbound destination ───────────────────────────────────────────────────────────

const DEST_URL = 'https://n8n.example.com/webhook/mai-reminder';
const DEST_SECRET = 'whsec_synthetic_4a1_contract_secret_0000000000';
const REMINDER: Schedule = { anchor: 'appointment.starts_at', offset_minutes: -60, skip_if_created_after_fire: true, quiet_hours: null };
/** Gallery's trigger fields, verbatim. */
const GALLERY_FIELDS = [
  'appointment.id', 'appointment.status', 'appointment.starts_at', 'appointment.starts_at_local_text',
  'appointment.booking_channel', 'service.name', 'staff.name', 'site.name', 'contact.id',
];
/** A linked (WA-1) template shaped like Gallery's: same name/language/params/fallbacks/buttons; synthetic ids. */
const GALLERY_LIKE_TEMPLATE = {
  source: 'meta',
  template_id: '1000000000000001',
  name: 'recordatorio_cita_final',
  language: 'es',
  parameter_format: 'POSITIONAL',
  structure_hash: 'a'.repeat(64),
  header_text: null,
  header_param: null,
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

interface RCtx { s: Scenario; dst: string; trigger: string; workflowRef: string }
const mins = (n: number) => new Date(Date.now() + n * 60_000);
/** The fixture site is in America/Bogota (UTC-5, no DST): the instant as «YYYY-MM-DDTHH:MM:SS-05:00». */
const localIso = (d: Date) => new Date(Math.floor(d.getTime() / 1000) * 1000 - 5 * 3600_000).toISOString().replace(/\.\d{3}Z$/, '-05:00');

async function reminderFixture(): Promise<RCtx> {
  const s = await seedScenario({ enableScheduling: true, enableCrm: true });
  tenants.push(s.tenantId);
  await setClientModuleEnabled({ tenantId: s.tenantId, clientId: s.clientId, moduleKey: 'inbox', enabled: true });
  const workflowRef = `wf-${randomUUID()}`;
  await seedWorkflow(s.tenantId, s.clientId, workflowRef);
  const dst = (await query<{ id: string }>(
    `INSERT INTO outbound_destinations (tenant_id, client_id, name, url, secret_encrypted) VALUES ($1, $2, 'n8n', $3, $4) RETURNING id`,
    [s.tenantId, s.clientId, DEST_URL, encrypt(DEST_SECRET)],
  )).rows[0].id;
  const trigger = (await query<{ id: string }>(
    `INSERT INTO outbound_triggers (tenant_id, client_id, name, enabled, enabled_at, kind, schedule, filters, fields, destination_id, whatsapp_template)
     VALUES ($1, $2, 'Recordatorio', true, $3, 'scheduled', $4, '{}', $5, $6, $7) RETURNING id`,
    [s.tenantId, s.clientId, mins(-7 * 24 * 60), JSON.stringify(REMINDER), GALLERY_FIELDS, dst, JSON.stringify(GALLERY_LIKE_TEMPLATE)],
  )).rows[0].id;
  return { s, dst, trigger, workflowRef };
}

async function contactFor(c: RCtx, o: { name: string | null; phone: string | null; channelUserId: string }): Promise<string> {
  return (await query<{ id: string }>(
    `INSERT INTO contacts (tenant_id, client_id, channel, channel_user_id, phone_e164, name) VALUES ($1, $2, 'whatsapp', $3, $4, $5) RETURNING id`,
    [c.s.tenantId, c.s.clientId, o.channelUserId, o.phone, o.name],
  )).rows[0].id;
}

async function appointment(c: RCtx, contactId: string, start: Date): Promise<string> {
  const end = new Date(start.getTime() + 30 * 60_000);
  return (await query<{ id: string }>(
    `INSERT INTO appointments (tenant_id, client_id, site_id, staff_id, service_id, contact_id, start_at, service_end_at, blocked_from, blocked_until,
                               service_name_snapshot, duration_min_snapshot, origin, created_by_type, status, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $7, $8, 'Corte', 30, 'bot', 'bot', 'scheduled', now() - interval '1 day') RETURNING id`,
    [c.s.tenantId, c.s.clientId, c.s.siteId, c.s.staffA, c.s.serviceHaircut, contactId, start, end],
  )).rows[0].id;
}

const respond = (status: number, body: string, retryAfter: string | null = null): TransportResult => ({ kind: 'response', status, retryAfter, body, latencyMs: 7 });
function fakeTransport(next: () => TransportResult) {
  const calls: TransportRequest[] = [];
  const deps: Partial<DispatchDeps> = {
    transport: async (r) => { calls.push(r); return next(); },
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    now: () => new Date(),
    random: () => 0.5,
  };
  return { calls, deps };
}
async function dispatch(c: RCtx, f: ReturnType<typeof fakeTransport>) {
  const base = (await import('../../src/outbound/dispatch.js')).defaultDispatchDeps();
  return runDispatchOnce({ ...base, ...f.deps } as DispatchDeps, { tenantId: c.s.tenantId });
}
const deliveries = async (trigger: string) =>
  (await query<{ id: string; status: string; attempt_count: number; next_attempt_at: Date; external_id: string | null; last_error: string | null; payload: Record<string, unknown> | null }>(
    `SELECT id, status, attempt_count, next_attempt_at, external_id, last_error, payload FROM outbound_deliveries WHERE trigger_id = $1 AND is_test = false ORDER BY created_at, id`,
    [trigger],
  )).rows;
const botRecords = async (tenantId: string) =>
  (await query<{ conversation_id: string; sender: string; status: string; external_message_id: string; text: string; metadata: Record<string, unknown> }>(
    `SELECT m.conversation_id, m.sender, m.status, m.external_message_id, m.text, m.metadata FROM handoff_messages m
       JOIN conversations c ON c.id = m.conversation_id WHERE c.tenant_id = $1 AND m.sender = 'bot' ORDER BY m.created_at`,
    [tenantId],
  )).rows;

test('reminder: the request n8n receives for a Gallery-shaped trigger — headers, signature, envelope and the ready Cloud API message', async () => {
  const c = await reminderFixture();
  const contactId = await contactFor(c, { name: 'Juan Pérez', phone: '+573001234567', channelUserId: '573001234567' });
  const start = mins(45);
  const apptId = await appointment(c, contactId, start);
  const conv = await getOrCreateConversation(c.s.tenantId, c.workflowRef, '573001234567');
  await runSchedulerOnce({ tenantId: c.s.tenantId });
  const f = fakeTransport(() => respond(200, '{"external_id":"wamid.REM-1"}'));
  await dispatch(c, f);

  assert.equal(f.calls.length, 1);
  const call = f.calls[0];
  const [delivery] = await deliveries(c.trigger);
  const env = JSON.parse(call.body) as Record<string, any>;
  assert.equal(call.url.href, DEST_URL);
  assert.deepEqual(Object.keys(call.headers).sort(), ['Content-Type', 'MAI-Delivery-Id', 'MAI-Event-Id', 'MAI-Event-Type', 'MAI-Signature', 'User-Agent']);
  assert.equal(call.headers['Content-Type'], 'application/json');
  assert.equal(call.headers['User-Agent'], USER_AGENT);
  assert.equal(call.headers['MAI-Event-Id'], env.id);
  assert.equal(call.headers['MAI-Delivery-Id'], env.delivery_id);
  assert.equal(call.headers['MAI-Event-Type'], 'appointment.reminder');
  assert.match(call.headers['MAI-Signature'], /^t=\d+,v1=[0-9a-f]{64}$/);
  assert.ok(verifySignature({ header: call.headers['MAI-Signature'], rawBody: call.body, secret: DEST_SECRET }), 'n8n\'s verifier accepts it');

  assert.deepEqual(Object.keys(env), ['id', 'delivery_id', 'type', 'api_version', 'occurred_at', 'test', 'client', 'trigger', 'data']);
  assert.match(env.id, /^evt_/);
  assert.match(env.delivery_id, /^dlv_/);
  assert.equal(env.type, 'appointment.reminder');
  assert.equal(env.test, false);
  assert.deepEqual(env.trigger.schedule, { anchor: 'appointment.starts_at', offset_minutes: -60 });
  assert.equal(env.data.appointment.id, apptId);
  // starts_at travels as the SITE-LOCAL time with its offset, to the second (Bogotá: -05:00). n8n's
  // «Dedupe» node keeps an explicit offset as-is when it rewrites the time to «h:mm a.m.|p.m.».
  const startLocalIso = localIso(start);
  assert.equal(env.data.appointment.starts_at, startLocalIso);

  // The block n8n forwards to Graph. Param 3 is the ISO start time: n8n's «Dedupe» node rewrites any
  // ISO text param to «h:mm a.m.|p.m.» before sending, so MAI must keep sending ISO here.
  assert.deepEqual(env.data.whatsapp, {
    to: '573001234567',
    recipient_field: 'to',
    message: {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: '573001234567',
      type: 'template',
      template: {
        name: 'recordatorio_cita_final',
        language: { code: 'es' },
        components: [
          { type: 'body', parameters: [
            { type: 'text', text: 'Juan Pérez' },
            { type: 'text', text: env.data.service.name },
            { type: 'text', text: startLocalIso },
            { type: 'text', text: env.data.staff.name },
          ] },
          { type: 'button', sub_type: 'quick_reply', index: '0', parameters: [{ type: 'payload', payload: `confirm:${apptId}` }] },
          { type: 'button', sub_type: 'quick_reply', index: '1', parameters: [{ type: 'payload', payload: `change:${apptId}` }] },
        ],
      },
    },
  });
  assert.match(env.data.whatsapp.message.template.components[0].parameters[2].text, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}-05:00$/);

  assert.equal(delivery.status, 'succeeded');
  assert.equal(delivery.external_id, 'wamid.REM-1');
  const [rec] = await botRecords(c.s.tenantId);
  assert.equal(rec.conversation_id, conv.id, 'rem-2: recorded in the customer\'s conversation');
  assert.deepEqual([rec.sender, rec.status, rec.external_message_id], ['bot', 'sent', 'wamid.REM-1']);
  assert.equal(rec.metadata.kind, 'automated_message');
  assert.equal(rec.metadata.delivery_id, env.delivery_id);
});

test('reminder: fallbacks fill empty params; a BSUID-only customer is addressed through `recipient`', async () => {
  const c = await reminderFixture();
  const contactId = await contactFor(c, { name: null, phone: null, channelUserId: 'CO.1234567890123' });
  await appointment(c, contactId, mins(40));
  await runSchedulerOnce({ tenantId: c.s.tenantId });
  const f = fakeTransport(() => respond(200, '{"external_id":"wamid.REM-2"}'));
  await dispatch(c, f);
  assert.equal(f.calls.length, 1);
  const wa = (JSON.parse(f.calls[0].body) as Record<string, any>).data.whatsapp;
  assert.equal(wa.recipient_field, 'recipient');
  assert.equal(wa.message.recipient, 'CO.1234567890123');
  assert.ok(!('to' in wa.message));
  assert.equal(wa.message.template.components[0].parameters[0].text, 'Cliente', 'contact.name fallback');
});

test('reminder: n8n\'s answers — 503 retries on the schedule with the SAME delivery_id, 422 fails, 200 without external_id records nothing', async () => {
  const c = await reminderFixture();
  const contactId = await contactFor(c, { name: 'Ana', phone: '+573005556677', channelUserId: '573005556677' });
  await appointment(c, contactId, mins(50));
  await getOrCreateConversation(c.s.tenantId, c.workflowRef, '573005556677');
  await runSchedulerOnce({ tenantId: c.s.tenantId });

  // 503: n8n's answer to a transient Meta error (5xx, no answer, 130429/131000/131016/131048).
  const f1 = fakeTransport(() => respond(503, '{"error":"transient"}'));
  const before = Date.now();
  await dispatch(c, f1);
  let [d] = await deliveries(c.trigger);
  assert.equal(d.status, 'pending', '503 → retry');
  assert.equal(d.attempt_count, 1);
  const wait = d.next_attempt_at.getTime() - before;
  assert.ok(wait >= RETRY_SCHEDULE_MS[0] - 1000 && wait <= RETRY_SCHEDULE_MS[0] + 5000, `first retry ≈30 s (got ${wait} ms)`);
  const firstId = (JSON.parse(f1.calls[0].body) as { delivery_id: string }).delivery_id;

  // The retry is due now: the same delivery_id (n8n dedupes on it for 72 h); 200 without external_id.
  await query(`UPDATE outbound_deliveries SET next_attempt_at = now() WHERE id = $1`, [d.id]);
  const f2 = fakeTransport(() => respond(200, '{}'));
  await dispatch(c, f2);
  assert.equal(f2.calls.length, 1);
  assert.equal((JSON.parse(f2.calls[0].body) as { delivery_id: string }).delivery_id, firstId);
  assert.equal(f2.calls[0].headers['MAI-Delivery-Id'], firstId);
  [d] = await deliveries(c.trigger);
  assert.equal(d.status, 'succeeded');
  assert.equal(d.external_id, null);
  assert.equal((await botRecords(c.s.tenantId)).length, 0, 'no wamid → no rem-2 record');

  // 422: n8n's answer to a permanent Meta refusal → failed, no retry.
  const c2 = await reminderFixture();
  const contact2 = await contactFor(c2, { name: 'Luis', phone: '+573007778899', channelUserId: '573007778899' });
  await appointment(c2, contact2, mins(55));
  await runSchedulerOnce({ tenantId: c2.s.tenantId });
  const f3 = fakeTransport(() => respond(422, '{"error":"template"}'));
  await dispatch(c2, f3);
  const [d2] = await deliveries(c2.trigger);
  assert.equal(d2.status, 'failed');
  assert.equal(d2.last_error, 'El receptor rechazó el envío (HTTP 422).');
});

test('reminder: a send interrupted mid-flight goes back to pending and is re-POSTed with the same delivery_id (today\'s n8n contract)', async () => {
  const c = await reminderFixture();
  const contactId = await contactFor(c, { name: 'Sara', phone: '+573009990011', channelUserId: '573009990011' });
  await appointment(c, contactId, mins(48));
  await runSchedulerOnce({ tenantId: c.s.tenantId });
  const [d0] = await deliveries(c.trigger);
  // A worker died while the delivery was «sending».
  await query(
    `UPDATE outbound_deliveries SET status = 'sending', attempt_count = 1, sending_started_at = now() - make_interval(secs => $2)
      WHERE id = $1`,
    [d0.id, STUCK_SENDING_MS / 1000 + 60],
  );
  const f = fakeTransport(() => respond(200, '{"external_id":"wamid.REM-3"}'));
  await dispatch(c, f);
  assert.equal(f.calls.length, 1, 'recovered and sent again in the same run');
  const env = JSON.parse(f.calls[0].body) as { delivery_id: string };
  const [d] = await deliveries(c.trigger);
  assert.equal(env.delivery_id, `dlv_${d0.id.replace(/-/g, '')}`, 'the same delivery, so n8n\'s 72 h dedupe can catch the repeat');
  assert.equal(f.calls[0].headers['MAI-Delivery-Id'], env.delivery_id);
  assert.equal(d.status, 'succeeded');
  const attempts = (await query<{ error: string | null }>(`SELECT error FROM outbound_delivery_attempts WHERE delivery_id = $1 ORDER BY attempt_number`, [d.id])).rows;
  assert.equal(attempts[0].error, 'interrupted', 'the lost attempt is on record');
});
