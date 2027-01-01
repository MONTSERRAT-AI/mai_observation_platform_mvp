import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, mock, test } from 'node:test';
import { query } from '../../src/db/client.js';
import { retireN8nCloud } from '../../src/connections/retireN8n.js';
import { setClientModuleEnabled } from '../../src/db/repositories/clientModules.js';
import { getOrCreateConversation } from '../../src/db/repositories/handoff.js';
import { getChannelAccount, getConversationChannel } from '../../src/db/repositories/inboxChannels.js';
import { upsertWebhook } from '../../src/db/repositories/webhooks.js';
import { humanReplyCounters } from '../../src/inboxChannels/replyRoute.js';
import { cleanupTenant, closeDb, seedMember, seedScenario, seedWorkflow } from './fixtures.js';

/**
 * saas-4A-2 — HUMAN REPLIES BY THE SWITCH, end to end through the real Inbox actions and database.
 * Only the session/Next shims, the provider credentials and the network are fakes: Graph and the n8n
 * webhook are both intercepted, never reached.
 *
 *   client on n8n/shadow → the n8n webhook, even when the thread is linked to a connection (finding 1)
 *   client on «mai»      → direct to Meta when linked, or linked on send (Gallery-style workflow thread)
 *   own thread           → direct, whatever the switch
 *   direct text          → only inside the 24 h window; outside → refused, the thread still linked
 *   a failed reply       → `human_send_failed` for MAI (both routes); the route is on the message
 */

let CURRENT: { id: string; email: string } | null = null;
mock.module('../../web/lib/session.ts', { namedExports: { getServerSession: async () => (CURRENT ? { user: CURRENT, session: {} } : null) } });
const req = createRequire(pathToFileURL(resolve(process.cwd(), 'web/lib/access.ts')));
const urlOf = (spec: string) => pathToFileURL(req.resolve(spec)).href;
mock.module(urlOf('next/navigation'), { namedExports: { redirect: () => { throw new Error('redirect'); }, notFound: () => { throw new Error('notFound'); } } });
mock.module(urlOf('next/headers'), { namedExports: { headers: async () => new Headers(), cookies: async () => ({ get: () => undefined, getAll: () => [] }) } });
mock.module(urlOf('next/cache'), { namedExports: { revalidatePath: () => {}, revalidateTag: () => {} } });
mock.module('../../src/inboxChannels/credentials.ts', { namedExports: { getChannelCredentials: async (tenantId: string, clientId: string, accountId: string) => {
  const a = await getChannelAccount(tenantId, clientId, accountId);
  return a?.state === 'connected' && a.kind === 'whatsapp' ? { accountId, kind: 'whatsapp', state: 'connected', providerReady: true, accessToken: 'fake-token', graphVersion: 'v27.0', wabaId: '12345', phoneNumberId: '6789' } : null;
} } });
mock.module('../../src/inboxChannels/meta.ts', { namedExports: { readMetaConfiguration: () => ({ appId: '12345', appSecret: 'fake-app-secret', configId: '12345', graphVersion: 'v27.0', webhookVerifyToken: 'fake-verify-token' }) } });
const { sendMessageAction, retrySendAction } = await import('../../web/lib/sendActions.js');
const { loadInboxChannel } = await import('../../web/lib/inboxData.js');
const { loadTemplateSelectorAction } = await import('../../web/lib/templateActions.js');

const HOOK = 'https://n8n.example.com/webhook/handoff-send';
const tenants: string[] = [];
const originalFetch = globalThis.fetch;
let graphMode: 'sent' | 'rejected' = 'sent';
let hookMode: 'sent' | 'error' = 'sent';
const graph: Array<Record<string, unknown>> = [];
const hook: Array<Record<string, unknown>> = [];
globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
  const u = new URL(String(url));
  const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
  if (u.host === 'graph.facebook.com') {
    graph.push(body);
    if (graphMode === 'rejected') return new Response('{"error":{"code":131000}}', { status: 400 });
    return Response.json({ messages: [{ id: `wamid.direct-${randomUUID()}` }] });
  }
  assert.equal(String(url), HOOK, 'only Graph and the n8n webhook are called');
  hook.push(body);
  if (hookMode === 'error') return new Response('{}', { status: 500 });
  return Response.json({ status: 'sent', external_message_id: `wamid.n8n-${randomUUID()}` });
}) as typeof fetch;
after(async () => {
  globalThis.fetch = originalFetch;
  for (const t of tenants) await cleanupTenant(t);
  await closeDb();
});

type Mode = 'n8n' | 'shadow' | 'mai' | null;
async function fixture(o: { mode: Mode; connection?: boolean; linked?: boolean; ref?: string; windowHoursAgo?: number; ownThread?: boolean }) {
  graph.length = 0; hook.length = 0; graphMode = 'sent'; hookMode = 'sent';
  const s = await seedScenario();
  tenants.push(s.tenantId);
  await setClientModuleEnabled({ tenantId: s.tenantId, clientId: s.clientId, moduleKey: 'inbox', enabled: true });
  const userId = await seedMember(s.tenantId, { role: 'member', clientId: s.clientId });
  CURRENT = { id: userId, email: `${userId}@test.local` };
  const wf = `wf-${randomUUID()}`;
  await seedWorkflow(s.tenantId, s.clientId, wf);
  await upsertWebhook({ tenantId: s.tenantId, n8nWorkflowId: wf, url: HOOK, actor: { userId } });
  if (o.mode) await query(`INSERT INTO client_assistant_settings (tenant_id, client_id, mode) VALUES ($1, $2, $3)`, [s.tenantId, s.clientId, o.mode]);
  let accountId: string | null = null;
  if (o.connection !== false) {
    accountId = (await query<{ id: string }>(
      `INSERT INTO inbox_channel_accounts (tenant_id, client_id, kind, transport, label, address, state, external_account_id, waba_id, access_token_encrypted, last_verified_at, webhook_verified_at, thread_namespace)
       VALUES ($1, $2, 'whatsapp', 'meta', 'Número de prueba', '+57 300 000 0000', 'connected', $3, '12345', 'fake-encrypted', now(), now(), $4) RETURNING id`,
      [s.tenantId, s.clientId, `test-${randomUUID()}`, wf],
    )).rows[0].id;
  }
  const ref = o.ref ?? '573001234567';
  const namespace = o.ownThread && accountId ? `inbox-channel:${accountId}` : wf;
  const conv = await getOrCreateConversation(s.tenantId, namespace, ref);
  if (o.ownThread) await query(`UPDATE conversations SET client_id = $2 WHERE id = $1`, [conv.id, s.clientId]).catch(() => undefined);
  await query(
    `UPDATE conversations SET mode = 'human', assigned_agent_user_id = $2, last_user_message_at = now() - make_interval(hours => $3) WHERE id = $1`,
    [conv.id, userId, o.windowHoursAgo ?? 1],
  );
  if (o.linked && accountId) {
    await query(`INSERT INTO inbox_channel_conversations (tenant_id, client_id, account_id, conversation_id, recipient_address) VALUES ($1, $2, $3, $4, $5)`,
      [s.tenantId, s.clientId, accountId, conv.id, ref]);
  }
  return { s, userId, wf, accountId, conversationId: conv.id, ref };
}

const rows = async (conversationId: string) =>
  (await query<{ id: string; status: string; failure_code: string | null; metadata: Record<string, string> | null }>(
    `SELECT id, status, failure_code, metadata FROM handoff_messages WHERE conversation_id = $1 AND sender = 'human_agent' ORDER BY created_at, id`, [conversationId],
  )).rows;
const alerts = async (clientId: string) =>
  (await query<{ count: number; detail: Record<string, unknown> }>(`SELECT count, detail FROM ops_alerts WHERE kind = 'human_send_failed' AND client_id = $1`, [clientId])).rows;

test('client on n8n with a LINKED thread: the n8n webhook, never Graph; a closed window does not block it (finding 1)', async () => {
  const f = await fixture({ mode: 'n8n', linked: true, windowHoursAgo: 30 });
  const r = await sendMessageAction(f.s.clientId, f.conversationId, 'Respuesta del equipo');
  assert.ok(r.ok);
  assert.equal(graph.length, 0);
  assert.equal(hook.length, 1);
  assert.equal(hook[0].conversation_ref, f.ref);
  const [m] = await rows(f.conversationId);
  assert.equal(m.status, 'sent');
  assert.deepEqual(m.metadata, { reply_route: 'workflow', reply_route_reason: 'n8n_answers' });
  assert.equal((await loadInboxChannel(f.s.tenantId, f.s.clientId, f.conversationId))?.replyRoute, 'workflow', 'the header tells the composer');
});

test('client on shadow, and a client with no switch row: the n8n webhook too', async () => {
  for (const mode of ['shadow', null] as const) {
    const f = await fixture({ mode, linked: true });
    assert.ok((await sendMessageAction(f.s.clientId, f.conversationId, 'Hola')).ok);
    assert.deepEqual([graph.length, hook.length], [0, 1], String(mode));
  }
});

test('client on «mai» with a linked thread: direct to Meta with the verified recipient', async () => {
  const f = await fixture({ mode: 'mai', linked: true });
  const r = await sendMessageAction(f.s.clientId, f.conversationId, 'Directo');
  assert.ok(r.ok);
  assert.deepEqual([graph.length, hook.length], [1, 0]);
  assert.equal(graph[0].to, f.ref);
  const [m] = await rows(f.conversationId);
  assert.equal(m.status, 'sent');
  assert.deepEqual(m.metadata, { reply_route: 'direct', reply_route_reason: 'mai_linked' });
});

test('client on «mai», Gallery-style thread not linked yet: linked on send, then direct (phone → to, BSUID → recipient)', async () => {
  for (const ref of ['573005556677', 'CO.1234567890123']) {
    const f = await fixture({ mode: 'mai', ref });
    const before = await getConversationChannel(f.s.tenantId, f.s.clientId, f.conversationId);
    assert.equal(before, null);
    const header = await loadInboxChannel(f.s.tenantId, f.s.clientId, f.conversationId);
    assert.equal(header?.replyRoute, 'direct');
    assert.equal(header?.accountId, f.accountId, 'the header already shows the connection the reply will use');
    assert.equal(await getConversationChannel(f.s.tenantId, f.s.clientId, f.conversationId), null, 'reading the header never links');

    const r = await sendMessageAction(f.s.clientId, f.conversationId, 'Primera respuesta directa');
    assert.ok(r.ok, ref);
    assert.equal((await getConversationChannel(f.s.tenantId, f.s.clientId, f.conversationId))?.accountId, f.accountId, 'linked');
    assert.deepEqual([graph.length, hook.length], [1, 0], ref);
    if (ref.startsWith('CO.')) { assert.equal(graph[0].recipient, ref); assert.ok(!('to' in graph[0])); } else assert.equal(graph[0].to, ref);
    assert.deepEqual((await rows(f.conversationId))[0].metadata, { reply_route: 'direct', reply_route_reason: 'mai_link_on_send' });
  }
});

test('«mai» outside the 24 h window: refused with no row and no send; the thread is linked and its templates open', async () => {
  const f = await fixture({ mode: 'mai', windowHoursAgo: 30 });
  const r = await sendMessageAction(f.s.clientId, f.conversationId, 'Fuera de ventana');
  assert.equal(r.ok, false);
  if (!r.ok) assert.match(r.error, /ventana de 24 horas está cerrada/);
  assert.deepEqual([graph.length, hook.length], [0, 0]);
  assert.equal((await rows(f.conversationId)).length, 0);
  assert.equal((await getConversationChannel(f.s.tenantId, f.s.clientId, f.conversationId))?.accountId, f.accountId);
  assert.equal((await alerts(f.s.clientId)).length, 0, 'a refusal before sending is not a failed send');
});

test('the template selector links a not-yet-linked «mai» thread for someone who may reply', async () => {
  const f = await fixture({ mode: 'mai', windowHoursAgo: 30 });
  await loadTemplateSelectorAction(f.s.clientId, f.conversationId).catch(() => undefined);
  assert.equal((await getConversationChannel(f.s.tenantId, f.s.clientId, f.conversationId))?.accountId, f.accountId);
});

test('«mai» without a connection for this workflow: the n8n webhook, as today', async () => {
  const f = await fixture({ mode: 'mai', connection: false });
  assert.ok((await sendMessageAction(f.s.clientId, f.conversationId, 'Sin conexión')).ok);
  assert.deepEqual([graph.length, hook.length], [0, 1]);
  assert.deepEqual((await rows(f.conversationId))[0].metadata, { reply_route: 'workflow', reply_route_reason: 'mai_without_connection' });
});

test('the connection\'s own thread goes direct even with the client on n8n', async () => {
  const f = await fixture({ mode: 'n8n', ownThread: true, linked: true });
  const r = await sendMessageAction(f.s.clientId, f.conversationId, 'Hilo propio');
  assert.ok(r.ok);
  assert.deepEqual([graph.length, hook.length], [1, 0]);
  assert.deepEqual((await rows(f.conversationId))[0].metadata, { reply_route: 'direct', reply_route_reason: 'own_thread' });
});

test('link-on-send refused when the customer already has another thread on that connection: nothing sent, MAI alerted', async () => {
  const f = await fixture({ mode: 'mai' });
  const other = await getOrCreateConversation(f.s.tenantId, `inbox-channel:${f.accountId}`, f.ref);
  await query(`INSERT INTO inbox_channel_conversations (tenant_id, client_id, account_id, conversation_id, recipient_address) VALUES ($1, $2, $3, $4, $5)`,
    [f.s.tenantId, f.s.clientId, f.accountId, other.id, f.ref]);
  const before = humanReplyCounters().link_failed ?? 0;
  const r = await sendMessageAction(f.s.clientId, f.conversationId, 'Choque de enlace');
  assert.equal(r.ok, false);
  if (!r.ok) assert.match(r.error, /No pudimos enlazar/);
  assert.deepEqual([graph.length, hook.length], [0, 0], 'never falls back to n8n silently');
  assert.equal((await rows(f.conversationId)).length, 0);
  const [a] = await alerts(f.s.clientId);
  assert.equal(a.detail.code, 'link_failed');
  assert.equal(humanReplyCounters().link_failed, before + 1);
});

test('a failed reply raises human_send_failed for MAI on both routes (one open alert per client, counted); a sent one does not', async () => {
  const d = await fixture({ mode: 'mai', linked: true });
  assert.ok((await sendMessageAction(d.s.clientId, d.conversationId, 'ok')).ok);
  assert.equal((await alerts(d.s.clientId)).length, 0);
  graphMode = 'rejected';
  await sendMessageAction(d.s.clientId, d.conversationId, 'rechazado 1');
  await sendMessageAction(d.s.clientId, d.conversationId, 'rechazado 2');
  const [a] = await alerts(d.s.clientId);
  assert.equal(a.count, 2);
  assert.equal(a.detail.route, 'direct');
  assert.equal(a.detail.code, 'meta_rejected');
  assert.ok(!JSON.stringify(a.detail).includes('rechazado'), 'never the text');

  const w = await fixture({ mode: 'n8n', linked: true });
  hookMode = 'error';
  await sendMessageAction(w.s.clientId, w.conversationId, 'falla n8n');
  const [b] = await alerts(w.s.clientId);
  assert.equal(b.detail.route, 'workflow');
  assert.equal(b.detail.code, 'DELIVERY_FAILED');
});

test('«Reintentar» follows the same rule: a failed direct reply is retried direct, a failed n8n reply through n8n', async () => {
  const d = await fixture({ mode: 'mai', linked: true });
  graphMode = 'rejected';
  await sendMessageAction(d.s.clientId, d.conversationId, 'reintento directo');
  const [failed] = await rows(d.conversationId);
  graphMode = 'sent';
  assert.ok((await retrySendAction(d.s.clientId, d.conversationId, failed.id)).ok);
  assert.deepEqual([graph.length, hook.length], [2, 0]);
  assert.equal((await rows(d.conversationId))[0].status, 'sent');

  const w = await fixture({ mode: 'n8n', linked: true });
  hookMode = 'error';
  await sendMessageAction(w.s.clientId, w.conversationId, 'reintento n8n');
  const [wf] = await rows(w.conversationId);
  hookMode = 'sent';
  assert.ok((await retrySendAction(w.s.clientId, w.conversationId, wf.id)).ok);
  assert.deepEqual([graph.length, hook.length], [0, 2]);
});

test('retiro de la instancia: mismo hilo histórico, envío humano directo y ningún desvío si se pierde el enlace', async () => {
  const f = await fixture({ mode: 'mai' });
  const { tenantId, clientId } = f.s;
  const actor = await seedMember(tenantId, { role: 'owner' });
  const base = 'https://synthetic-304.app.n8n.cloud';
  const id = (await query('UPDATE n8n_connections SET n8n_base_url=$2 WHERE tenant_id=$1 RETURNING id', [tenantId, base])).rows[0].id;
  await query('UPDATE handoff_webhooks SET url=$2 WHERE tenant_id=$1', [tenantId, base + '/webhook/test']);
  await query("UPDATE inbox_channel_accounts SET state='verification_pending',send_verified_at=now(),webhook_verified_at=NULL WHERE id=$1", [f.accountId]);
  assert.equal((await retireN8nCloud(tenantId, actor, id)).ok, false);
  assert.equal((await query('SELECT enabled FROM handoff_webhooks WHERE tenant_id=$1', [tenantId])).rows[0].enabled, true);
  await query("UPDATE inbox_channel_accounts SET state='connected',webhook_verified_at=now() WHERE id=$1", [f.accountId]);
  assert.deepEqual(await retireN8nCloud(tenantId, actor, id), { ok: true, webhooks: 1, destinations: 0 });
  assert.equal((await query("SELECT 1 FROM handoff_webhook_audit WHERE tenant_id=$1 AND action='disabled'", [tenantId])).rowCount, 1);
  assert.ok((await sendMessageAction(clientId, f.conversationId, 'Prueba de continuidad')).ok);
  assert.equal((await rows(f.conversationId))[0].metadata?.reply_route, 'direct');
  assert.deepEqual([graph.length, hook.length], [1, 0]);
  const other = await getOrCreateConversation(tenantId, f.wf, 'missing-recipient');
  await query("UPDATE conversations SET mode='human',assigned_agent_user_id=$2,last_user_message_at=now() WHERE id=$1", [other.id, f.userId]);
  const blocked = await sendMessageAction(clientId, other.id, 'No debe salir');
  assert.ok(!blocked.ok && blocked.code === 'disabled');
  assert.deepEqual([graph.length, hook.length], [1, 0]);
  assert.equal((await rows(other.id)).length, 0);
});
