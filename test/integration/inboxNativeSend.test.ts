import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, mock, test } from 'node:test';
import { query } from '../../src/db/client.js';
import { setClientModuleEnabled } from '../../src/db/repositories/clientModules.js';
import { getOrCreateConversation } from '../../src/db/repositories/handoff.js';
import { getChannelAccount } from '../../src/db/repositories/inboxChannels.js';
import { STAGING_BLOCKED_CODE } from '../../src/egress.js';
import { cleanupTenant, closeDb, seedMember, seedScenario, seedWorkflow } from './fixtures.js';

let CURRENT: { id: string; email: string } | null = null;
mock.module('../../web/lib/session.ts', { namedExports: { getServerSession: async () => CURRENT ? { user: CURRENT, session: {} } : null } });
const req = createRequire(pathToFileURL(resolve(process.cwd(), 'web/lib/access.ts')));
const urlOf = (spec: string) => pathToFileURL(req.resolve(spec)).href;
mock.module(urlOf('next/navigation'), { namedExports: { redirect: () => { throw new Error('redirect'); }, notFound: () => { throw new Error('notFound'); } } });
mock.module(urlOf('next/headers'), { namedExports: { headers: async () => new Headers(), cookies: async () => ({ get: () => undefined, getAll: () => [] }) } });
mock.module(urlOf('next/cache'), { namedExports: { revalidatePath: () => {}, revalidateTag: () => {} } });
// Replace only provider setup/credentials. Real action, policy, DB claims, permissions and CAS run.
mock.module('../../src/inboxChannels/credentials.ts', { namedExports: { getChannelCredentials: async (tenantId: string, clientId: string, accountId: string) => {
  const a = await getChannelAccount(tenantId, clientId, accountId);
  return a?.state === 'connected' && a.kind === 'whatsapp' ? { accountId, kind: 'whatsapp', state: 'connected', providerReady: true, accessToken: 'fake-native-token', graphVersion: 'v27.0', wabaId: '12345', phoneNumberId: '6789' } : null;
} } });
mock.module('../../src/inboxChannels/meta.ts', { namedExports: { readMetaConfiguration: () => ({ appId: '12345', appSecret: 'fake-app-secret', configId: '12345', graphVersion: 'v27.0', webhookVerifyToken: 'fake-verify-token' }) } });
const { sendMessageAction, retrySendAction } = await import('../../web/lib/sendActions.js');
const { takeConversationAction, dismissConversationAction, returnConversationToBotAction } = await import('../../web/lib/inboxActions.js');
const tenants: string[] = [];
const originalFetch = globalThis.fetch;
type TransportMode = 'sent' | 'timeout' | 'rejected' | 'server-error' | 'malformed-success' | 'receipt-sent-timeout' | 'receipt-failed-success';
let transportMode: TransportMode = 'sent';
const posts: Array<{ messaging_product: string; to?: string; recipient?: string; type: string; text: { body: string }; biz_opaque_callback_data: string }> = [];
globalThis.fetch = async (url, init) => {
  const parsed = new URL(String(url));
  assert.equal(parsed.host, 'graph.facebook.com', 'all provider requests are intercepted, never sent');
  assert.equal(parsed.pathname, '/v27.0/6789/messages');
  assert.ok(parsed.searchParams.get('appsecret_proof'));
  assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer fake-native-token');
  assert.equal(init?.method, 'POST');
  const body = JSON.parse(String(init?.body)); posts.push(body);
  if (transportMode === 'receipt-sent-timeout' || transportMode === 'receipt-failed-success') {
    const status = transportMode === 'receipt-sent-timeout' ? 'sent' : 'failed';
    await query(`UPDATE handoff_messages SET status=$2,external_message_id=$5,failure_code=$3,
      metadata=jsonb_build_object('meta_delivery_status',$4::text) WHERE id=$1`, [body.biz_opaque_callback_data, status, status === 'failed' ? 'meta_delivery_failed' : null, status === 'sent' ? 'delivered' : 'failed', `wamid.receipt-${body.biz_opaque_callback_data}`]);
  }
  if (transportMode === 'timeout' || transportMode === 'receipt-sent-timeout') throw new Error('test timeout');
  if (transportMode === 'server-error') return new Response('{}', { status: 503 });
  if (transportMode === 'malformed-success') return new Response('{}');
  if (transportMode === 'rejected') return new Response('{"error":{"code":131000}}', { status: 400 });
  return new Response(JSON.stringify({ messages: [{ id: `wamid.native-${randomUUID()}` }] }));
};
after(async () => { globalThis.fetch = originalFetch; for (const id of tenants) await cleanupTenant(id); await closeDb(); });
const asUser = (id: string) => { CURRENT = { id, email: `${id}@test.local` }; };
async function fixture() {
  posts.length = 0; transportMode = 'sent';
  const s = await seedScenario(); tenants.push(s.tenantId);
  await setClientModuleEnabled({ tenantId: s.tenantId, clientId: s.clientId, moduleKey: 'inbox', enabled: true });
  const userId = await seedMember(s.tenantId, { role: 'member', clientId: s.clientId }); asUser(userId);
  const wf = `native-${randomUUID()}`; await seedWorkflow(s.tenantId, s.clientId, wf);
  const conv = await getOrCreateConversation(s.tenantId, wf, `native-${randomUUID()}`);
  await query(`UPDATE conversations SET mode='human',assigned_agent_user_id=$2,last_user_message_at=now()-interval '1 hour' WHERE id=$1`, [conv.id, userId]);
  const accountId = (await query<{ id: string }>(`INSERT INTO inbox_channel_accounts(tenant_id,client_id,kind,transport,label,address,state,external_account_id,waba_id,access_token_encrypted,last_verified_at,webhook_verified_at)
    VALUES($1,$2,'whatsapp','meta','Cuenta nativa de prueba','+57 300 000 0000','connected',$3,'12345','fake-encrypted',now(),now()) RETURNING id`, [s.tenantId, s.clientId, `test-${randomUUID()}`])).rows[0].id;
  await query(`INSERT INTO inbox_channel_conversations(tenant_id,client_id,account_id,conversation_id,recipient_address) VALUES($1,$2,$3,$4,'573001234567')`, [s.tenantId, s.clientId, accountId, conv.id]);
  // saas-4A-2: a linked workflow thread replies directly only when MAI answers this client; on n8n the
  // same thread goes through the workflow's webhook (test/integration/humanReplyRoute.test.ts).
  await query(`INSERT INTO client_assistant_settings (tenant_id, client_id, mode) VALUES ($1, $2, 'mai')`, [s.tenantId, s.clientId]);
  return { ...s, userId, accountId, conversationId: conv.id };
}
const messages = async (id: string) => (await query('SELECT * FROM handoff_messages WHERE conversation_id=$1 ORDER BY created_at', [id])).rows;

test('native send uses the associated account and verified recipient, persists delivery and never advances customer window', async () => {
  const s = await fixture();
  const before = (await query('SELECT last_user_message_at FROM conversations WHERE id=$1', [s.conversationId])).rows[0].last_user_message_at;
  const result = await sendMessageAction(s.clientId, s.conversationId, 'Respuesta de prueba');
  assert.ok(result.ok); if (result.ok) { assert.equal(result.message.status, 'sent'); assert.equal(result.message.failureCode, null); }
  assert.equal(posts.length, 1); assert.equal(posts[0].to, '573001234567'); assert.equal(posts[0].type, 'text'); assert.equal(posts[0].text.body, 'Respuesta de prueba');
  assert.equal(posts[0].biz_opaque_callback_data, (await messages(s.conversationId))[0].id);
  assert.equal((await query('SELECT last_user_message_at FROM conversations WHERE id=$1', [s.conversationId])).rows[0].last_user_message_at.toISOString(), before.toISOString());
});
test('closed or never-opened window and disconnected or attention account reject server-side without a send or outgoing row', async () => {
  const s = await fixture();
  await query(`UPDATE conversations SET last_user_message_at=now()-interval '25 hours' WHERE id=$1`, [s.conversationId]);
  assert.equal((await sendMessageAction(s.clientId, s.conversationId, 'No enviar')).ok, false);
  await query('UPDATE conversations SET last_user_message_at=NULL WHERE id=$1', [s.conversationId]);
  assert.equal((await sendMessageAction(s.clientId, s.conversationId, 'No enviar')).ok, false);
  await query(`UPDATE conversations SET last_user_message_at=now()-interval '1 hour' WHERE id=$1`, [s.conversationId]);
  for (const state of ['disconnected', 'attention']) {
    await query('UPDATE inbox_channel_accounts SET state=$2 WHERE id=$1', [s.accountId, state]);
    assert.equal((await sendMessageAction(s.clientId, s.conversationId, 'No enviar')).ok, false);
  }
  assert.equal(posts.length, 0); assert.equal((await messages(s.conversationId)).length, 0);
});
test('consultation-only and other business or tenant cannot send directly through the action', async () => {
  const s = await fixture();
  const reader = await seedMember(s.tenantId, { role: 'member', clientId: s.clientId });
  const role = (await query<{ id: string }>(`INSERT INTO access_roles(tenant_id,client_id,name) VALUES($1,$2,'Consulta nativa') RETURNING id`, [s.tenantId, s.clientId])).rows[0].id;
  await query(`INSERT INTO access_role_permissions(role_id,permission_key) VALUES($1,'inbox.view')`, [role]);
  await query(`UPDATE tenant_members SET client_role='custom',access_role_id=$3 WHERE tenant_id=$1 AND user_id=$2`, [s.tenantId, reader, role]);
  asUser(reader); assert.equal((await sendMessageAction(s.clientId, s.conversationId, 'No enviar')).ok, false);
  const otherMember = await seedMember(s.tenantId, { role: 'member', clientId: s.otherClientId }); asUser(otherMember);
  assert.equal((await sendMessageAction(s.clientId, s.conversationId, 'No enviar')).ok, false);
  assert.equal((await sendMessageAction(s.otherClientId, s.conversationId, 'No enviar')).ok, false);
  const foreign = await seedScenario(); tenants.push(foreign.tenantId); const foreignUser = await seedMember(foreign.tenantId); asUser(foreignUser);
  assert.equal((await sendMessageAction(s.clientId, s.conversationId, 'No enviar')).ok, false);
  assert.equal(posts.length, 0); assert.equal((await messages(s.conversationId)).length, 0);
});
test('timeout, server failure and malformed success persist unknown and can never enter retry action', async () => {
  const s = await fixture();
  for (const mode of ['timeout', 'server-error', 'malformed-success'] as const) {
    transportMode = mode;
    const result = await sendMessageAction(s.clientId, s.conversationId, `Texto ${mode}`);
    assert.ok(result.ok); if (!result.ok) continue;
    assert.equal(result.message.status, 'failed'); assert.equal(result.message.failureCode, 'META_DELIVERY_UNKNOWN');
    const count = posts.length;
    assert.equal((await retrySendAction(s.clientId, s.conversationId, result.message.id)).ok, false); assert.equal(posts.length, count);
  }
  assert.equal(posts.length, 3); assert.ok((await messages(s.conversationId)).every(m => m.status === 'failed' && m.failure_code === 'META_DELIVERY_UNKNOWN'));
});
test('confirmed provider rejection permits one atomic explicit retry; template rows never become native text retries', async () => {
  const s = await fixture(); transportMode = 'rejected';
  const rejected = await sendMessageAction(s.clientId, s.conversationId, 'Rechazo de prueba');
  assert.ok(rejected.ok); if (!rejected.ok) return;
  assert.equal(rejected.message.failureCode, 'meta_rejected');
  transportMode = 'sent';
  const replies = await Promise.all([retrySendAction(s.clientId, s.conversationId, rejected.message.id), retrySendAction(s.clientId, s.conversationId, rejected.message.id)]);
  assert.equal(replies.filter(r => r.ok).length, 1); assert.equal(posts.length, 2); assert.equal((await messages(s.conversationId)).length, 1);
  assert.equal(posts[0].biz_opaque_callback_data, posts[1].biz_opaque_callback_data);
  await query(`UPDATE handoff_messages SET status='failed',failure_code='TEMPLATE_REJECTED',metadata='{"official_template":{"name":"prueba"}}'::jsonb WHERE id=$1`, [rejected.message.id]);
  assert.equal((await retrySendAction(s.clientId, s.conversationId, rejected.message.id)).ok, false); assert.equal(posts.length, 2);
});
test('receipt-confirmed sent or failed state wins over a later timeout or success HTTP response', async () => {
  const s = await fixture();
  for (const mode of ['receipt-sent-timeout', 'receipt-failed-success'] as const) {
    transportMode = mode;
    const result = await sendMessageAction(s.clientId, s.conversationId, mode);
    assert.ok(result.ok); if (!result.ok) continue;
    assert.equal(result.message.status, mode === 'receipt-sent-timeout' ? 'sent' : 'failed');
    assert.equal(result.message.failureCode, mode === 'receipt-sent-timeout' ? null : 'meta_delivery_failed');
    assert.equal((await query('SELECT external_message_id FROM handoff_messages WHERE id=$1', [result.message.id])).rows[0].external_message_id, `wamid.receipt-${result.message.id}`);
  }
  assert.equal(posts.length, 2);
});
test('native pending conversations can be taken but cannot be dismissed or returned to a nonexistent bot', async () => {
  const s = await fixture();
  await query(`UPDATE conversations SET mode='pending',assigned_agent_user_id=NULL WHERE id=$1`, [s.conversationId]);
  const dismissed = await dismissConversationAction(s.clientId, s.conversationId);
  assert.equal(dismissed.ok, false); assert.match(dismissed.error ?? '', /no tiene un asistente conectado/);
  let state = (await query('SELECT mode,assigned_agent_user_id FROM conversations WHERE id=$1', [s.conversationId])).rows[0];
  assert.equal(state.mode, 'pending'); assert.equal(state.assigned_agent_user_id, null);
  const taken = await takeConversationAction(s.clientId, s.conversationId);
  assert.equal(taken.ok, true); assert.equal(taken.header?.mode, 'human');
  const returned = await returnConversationToBotAction(s.clientId, s.conversationId);
  assert.equal(returned.ok, false); assert.match(returned.error ?? '', /no tiene un asistente conectado/);
  state = (await query('SELECT mode,assigned_agent_user_id FROM conversations WHERE id=$1', [s.conversationId])).rows[0];
  assert.equal(state.mode, 'human'); assert.equal(state.assigned_agent_user_id, s.userId);
  const transitions = await query('SELECT from_mode,to_mode FROM conversation_mode_transitions WHERE conversation_id=$1', [s.conversationId]);
  assert.deepEqual(transitions.rows, [{ from_mode: 'pending', to_mode: 'human' }]);
  assert.equal(posts.length, 0);
});
test('an explicitly associated automation account keeps its existing dismiss, take and return behavior', async () => {
  const s = await fixture();
  await query(`UPDATE inbox_channel_accounts SET transport='automation' WHERE id=$1`, [s.accountId]);
  await query(`UPDATE conversations SET mode='pending',assigned_agent_user_id=NULL WHERE id=$1`, [s.conversationId]);
  assert.equal((await dismissConversationAction(s.clientId, s.conversationId)).ok, true);
  assert.equal((await takeConversationAction(s.clientId, s.conversationId)).ok, true);
  assert.equal((await returnConversationToBotAction(s.clientId, s.conversationId)).ok, true);
  assert.equal((await query('SELECT mode FROM conversations WHERE id=$1', [s.conversationId])).rows[0].mode, 'bot');
  assert.equal(posts.length, 0);
});

test('saas-B: a person replies from the Inbox to a customer known only by a BSUID — `recipient`, no `to`', async () => {
  const s = await fixture();
  await query(`UPDATE inbox_channel_conversations SET recipient_address='CO.2405000000000002' WHERE conversation_id=$1`, [s.conversationId]);
  const result = await sendMessageAction(s.clientId, s.conversationId, 'Hola, te escribe el equipo');
  assert.ok(result.ok); if (result.ok) assert.equal(result.message.status, 'sent');
  assert.equal(posts.length, 1);
  assert.equal(posts[0].recipient, 'CO.2405000000000002');
  assert.equal('to' in posts[0], false);
});
test('saas-B: a thread address that is neither a phone nor a BSUID is refused before any send', async () => {
  const s = await fixture();
  await query(`UPDATE inbox_channel_conversations SET recipient_address='laura.prueba' WHERE conversation_id=$1`, [s.conversationId]);
  const result = await sendMessageAction(s.clientId, s.conversationId, 'Hola');
  // Same contract as before saas-B: the row is claimed, the send refuses it, the draft text is kept.
  if (result.ok) { assert.equal(result.message.status, 'failed'); assert.equal(result.message.failureCode, 'channel_unavailable'); }
  assert.equal(posts.length, 0);
});

test('saas-4A staging: the reply leaves only through an allowed connection to a test phone; otherwise a definite «not sent»', async () => {
  const saved = { MAI_ENV: process.env.MAI_ENV, P: process.env.STAGING_META_PHONE_ALLOW, R: process.env.STAGING_ENGINE_RECIPIENT_ALLOW };
  try {
    process.env.MAI_ENV = 'staging';
    process.env.STAGING_META_PHONE_ALLOW = '6789';
    let s = await fixture();
    const blocked = await sendMessageAction(s.clientId, s.conversationId, 'Respuesta bloqueada');
    assert.equal(posts.length, 0, 'no request without the test recipient');
    assert.ok(blocked.ok); if (blocked.ok) { assert.equal(blocked.message.status, 'failed'); assert.equal(blocked.message.failureCode, STAGING_BLOCKED_CODE); }
    process.env.STAGING_ENGINE_RECIPIENT_ALLOW = '573001234567';
    s = await fixture();
    const sent = await sendMessageAction(s.clientId, s.conversationId, 'Respuesta de prueba');
    assert.ok(sent.ok); if (sent.ok) assert.equal(sent.message.status, 'sent');
    assert.equal(posts.length, 1); assert.equal(posts[0].to, '573001234567');
    process.env.STAGING_META_PHONE_ALLOW = '1111';
    s = await fixture();
    const other = await sendMessageAction(s.clientId, s.conversationId, 'Otra conexión');
    assert.equal(posts.length, 0, 'a connection not listed never calls Meta');
    assert.ok(other.ok); if (other.ok) assert.equal(other.message.failureCode, STAGING_BLOCKED_CODE);
  } finally {
    for (const [k, v] of [['MAI_ENV', saved.MAI_ENV], ['STAGING_META_PHONE_ALLOW', saved.P], ['STAGING_ENGINE_RECIPIENT_ALLOW', saved.R]] as const) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
});
