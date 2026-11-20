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
import { claimTemplateAttempt, finishTemplateAttempt, getOfficialCatalog, getTemplateAttempt, recordOfficialCatalogError, replaceOfficialCatalog } from '../../src/db/repositories/inboxTemplates.js';
import { normalizeTemplate } from '../../src/inboxTemplates/model.js';
import { cleanupTenant, closeDb, seedMember, seedScenario, seedWorkflow } from './fixtures.js';

let CURRENT: { id: string; email: string } | null = null;
mock.module('../../web/lib/session.ts', { namedExports: { getServerSession: async () => CURRENT ? { user: CURRENT, session: {} } : null } });
const req = createRequire(pathToFileURL(resolve(process.cwd(), 'web/lib/access.ts')));
const urlOf = (spec: string) => pathToFileURL(req.resolve(spec)).href;
mock.module(urlOf('next/navigation'), { namedExports: { redirect: () => { throw new Error('redirect'); }, notFound: () => { throw new Error('notFound'); } } });
mock.module(urlOf('next/headers'), { namedExports: { headers: async () => new Headers(), cookies: async () => ({ get: () => undefined, getAll: () => [] }) } });
mock.module(urlOf('next/cache'), { namedExports: { revalidatePath: () => {}, revalidateTag: () => {} } });
// Only the external credential boundary is replaced. Real authorization/repositories/actions run.
mock.module('../../src/inboxChannels/credentials.ts', { namedExports: { getChannelCatalogCredentials: async (tenantId: string, clientId: string, accountId: string) => {
  const a = await getChannelAccount(tenantId, clientId, accountId);
  return a && ['connected','verification_pending'].includes(a.state) && a.kind === 'whatsapp' ? { accountId, kind: 'whatsapp', accessToken: 'fake-unit-credential', graphVersion: 'v27.0', wabaId: '12345', phoneNumberId: '6789' } : null;
}, getChannelCredentials: async (tenantId: string, clientId: string, accountId: string) => {
  const a = await getChannelAccount(tenantId, clientId, accountId);
  return a?.state === 'connected' && a.kind === 'whatsapp' ? { accountId, kind: 'whatsapp', state: 'connected', providerReady: true, accessToken: 'fake-unit-credential', graphVersion: 'v27.0', wabaId: '12345', phoneNumberId: '6789' } : null;
} } });
const { loadTemplateCatalogAction, loadTemplateSelectorAction, refreshTemplateCatalogAction, sendTemplateAction } = await import('../../web/lib/templateActions.js');
const raw = { id: '1234', name: 'retomar_conversacion', language: 'es_CO', category: 'UTILITY', status: 'APPROVED', components: [{ type: 'BODY', text: 'Hola {{1}}, ¿te ayudamos?', example: { body_text: [['Andrea']] } }] };
const verifiedAt = '2020-01-01T10:00:00.000Z';
const template = normalizeTemplate(raw, verifiedAt)!;
const tenants: string[] = [];
const originalFetch = globalThis.fetch;
let posts = 0, remoteStatus = 'APPROVED', failRefresh = false, postUnknown = false;
globalThis.fetch = async (url, init) => {
  assert.equal(new URL(String(url)).host, 'graph.facebook.com', 'a test must never access a real account or arbitrary host');
  assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer fake-unit-credential');
  if (init?.method === 'POST') { posts++; if (postUnknown) throw new Error('test network loss'); return new Response(JSON.stringify({ messages: [{ id: `wamid.test-${randomUUID()}` }] })); }
  if (String(url).includes('/message_templates')) return failRefresh ? new Response('{}', { status: 503 }) : new Response(JSON.stringify({ data: [raw] }));
  return new Response(JSON.stringify({ ...raw, status: remoteStatus }));
};
after(async () => { globalThis.fetch = originalFetch; for (const id of tenants) await cleanupTenant(id); await closeDb(); });
const asUser = (id: string) => { CURRENT = { id, email: `${id}@test.local` }; };
async function fixture() {
  posts = 0; remoteStatus = 'APPROVED'; failRefresh = false; postUnknown = false;
  const s = await seedScenario(); tenants.push(s.tenantId);
  await setClientModuleEnabled({ tenantId: s.tenantId, clientId: s.clientId, moduleKey: 'inbox', enabled: true });
  const userId = await seedMember(s.tenantId); asUser(userId);
  const wf = `templates-${randomUUID()}`; await seedWorkflow(s.tenantId, s.clientId, wf);
  const conv = await getOrCreateConversation(s.tenantId, wf, `template-${randomUUID()}`);
  await query(`UPDATE conversations SET mode='human',assigned_agent_user_id=$2,last_user_message_at=now()-interval '48 hours' WHERE id=$1`, [conv.id, userId]);
  const account = (await query<{ id: string }>(`INSERT INTO inbox_channel_accounts(tenant_id,client_id,kind,transport,label,address,state,external_account_id,waba_id,access_token_encrypted,last_verified_at,webhook_verified_at)
    VALUES($1,$2,'whatsapp','meta','Cuenta de prueba','+57 300 000 0000','connected',$3,'12345','fake-encrypted-token',now(),now()) RETURNING id`, [s.tenantId, s.clientId, `test-${randomUUID()}`])).rows[0].id;
  await query(`INSERT INTO inbox_channel_conversations(tenant_id,client_id,account_id,conversation_id,recipient_address) VALUES($1,$2,$3,$4,'573001234567')`, [s.tenantId, s.clientId, account, conv.id]);
  const key = { tenantId: s.tenantId, clientId: s.clientId, accountId: account };
  await replaceOfficialCatalog(key, [template], verifiedAt);
  return { ...s, ...key, conversationId: conv.id, userId, input: { conversationId: conv.id, accountId: account, templateId: template.id, values: { 'body:1': 'Andrea' }, requestKey: randomUUID() } };
}

test('two concurrent explicit clicks create one provider POST and one message; a template never reopens the window', async () => {
  const s = await fixture();
  const before = (await query('SELECT last_user_message_at FROM conversations WHERE id=$1', [s.conversationId])).rows[0].last_user_message_at;
  const results = await Promise.all([sendTemplateAction(s.clientId, s.input), sendTemplateAction(s.clientId, s.input)]);
  assert.equal(posts, 1, JSON.stringify(results)); assert.ok(results.every(r => r.ok));
  const messages = await query(`SELECT * FROM handoff_messages WHERE conversation_id=$1 AND metadata ? 'official_template'`, [s.conversationId]);
  assert.equal(messages.rowCount, 1); assert.equal(messages.rows[0].status, 'sent');
  assert.equal(messages.rows[0].metadata.official_template.name, template.name);
  const after = (await query('SELECT last_user_message_at FROM conversations WHERE id=$1', [s.conversationId])).rows[0].last_user_message_at;
  assert.equal(after.toISOString(), before.toISOString());
  assert.equal((await sendTemplateAction(s.clientId, s.input)).ok, true); assert.equal(posts, 1);
});
test('view-only can inspect official library and detail but cannot send; business/account probes reveal no catalog', async () => {
  const s = await fixture();
  const reader = await seedMember(s.tenantId, { role: 'member', clientId: s.clientId });
  const role = (await query<{ id: string }>(`INSERT INTO access_roles(tenant_id,client_id,name) VALUES($1,$2,'Consulta de prueba') RETURNING id`, [s.tenantId, s.clientId])).rows[0].id;
  await query(`INSERT INTO access_role_permissions(role_id,permission_key) VALUES($1,'inbox.view')`, [role]);
  await query(`UPDATE tenant_members SET client_role='custom',access_role_id=$3 WHERE tenant_id=$1 AND user_id=$2`, [s.tenantId, reader, role]);
  asUser(reader);
  const library = await loadTemplateCatalogAction(s.clientId, s.accountId);
  assert.ok(library.ok); if (library.ok) { assert.equal(library.catalog.templates.length, 1); assert.equal(library.catalog.canSend, false); }
  assert.equal((await loadTemplateSelectorAction(s.clientId, s.conversationId, s.accountId)).ok, true);
  assert.equal((await sendTemplateAction(s.clientId, s.input)).ok, false);
  assert.equal((await loadTemplateCatalogAction(s.otherClientId, s.accountId)).ok, false);
  const foreign = await seedScenario(); tenants.push(foreign.tenantId);
  assert.equal((await loadTemplateCatalogAction(foreign.clientId, s.accountId)).ok, false);
  assert.equal(posts, 0);
});
test('failed refresh preserves verified catalog and timestamp; account-disconnected is unavailable, not successful verification', async () => {
  const s = await fixture(); failRefresh = true;
  const refreshed = await refreshTemplateCatalogAction(s.clientId, s.accountId);
  assert.ok(refreshed.ok); if (refreshed.ok) { assert.equal(refreshed.catalog.templates.length, 1); assert.equal(refreshed.catalog.verifiedAt, verifiedAt); assert.ok(refreshed.catalog.error); }
  failRefresh = false;
  const recovered = await refreshTemplateCatalogAction(s.clientId, s.accountId);
  assert.ok(recovered.ok); if (recovered.ok) assert.equal(recovered.catalog.error, null);
  await query(`UPDATE inbox_channel_accounts SET state='disconnected' WHERE id=$1`, [s.accountId]);
  assert.equal((await refreshTemplateCatalogAction(s.clientId, s.accountId)).ok, false);
  const read = await loadTemplateCatalogAction(s.clientId, s.accountId);
  assert.ok(read.ok); if (read.ok) { assert.equal(read.catalog.unavailable, true); assert.equal(read.catalog.templates.length, 1); assert.equal(read.catalog.canSend, false); }
  assert.equal(posts, 0);
});
test('catalog read and manual refresh work before reception is verified, while sending stays blocked', async () => {
  const s=await fixture();
  await query(`UPDATE inbox_channel_accounts SET state='verification_pending',webhook_verified_at=NULL WHERE id=$1`,[s.accountId]);
  const refreshed=await refreshTemplateCatalogAction(s.clientId,s.accountId);
  assert.ok(refreshed.ok);if(refreshed.ok){assert.equal(refreshed.catalog.unavailable,false);assert.equal(refreshed.catalog.canSend,false);assert.equal(refreshed.catalog.templates.length,1);}
  assert.equal((await sendTemplateAction(s.clientId,s.input)).ok,false);assert.equal(posts,0);
  assert.equal((await getChannelAccount(s.tenantId,s.clientId,s.accountId))!.webhook_verified_at,null);
});
test('unknown results are durable and never reposted; current Meta approval is enforced server side', async () => {
  const s = await fixture(); remoteStatus = 'PENDING';
  assert.equal((await sendTemplateAction(s.clientId, s.input)).ok, false); assert.equal(posts, 0);
  remoteStatus = 'APPROVED'; postUnknown = true;
  const unknown = await sendTemplateAction(s.clientId, s.input);
  assert.ok(unknown.ok, JSON.stringify(unknown)); if (unknown.ok) assert.equal(unknown.kind, 'unknown');
  const again = await sendTemplateAction(s.clientId, s.input); assert.ok(again.ok); if (again.ok) assert.equal(again.kind, 'unknown');
  assert.equal(posts, 1);
  const row = (await query('SELECT status,failure_code FROM handoff_messages WHERE conversation_id=$1', [s.conversationId])).rows[0];
  assert.equal(row.status, 'failed'); assert.equal(row.failure_code, 'TEMPLATE_DELIVERY_UNKNOWN');
});
test('receipt-confirmed delivery wins over a late transport timeout; cross-client claims and catalog writes are refused', async () => {
  const s = await fixture();
  const claim = await claimTemplateAttempt({ ...s, ...s.input, template, text: 'Hola Andrea', agentUserId: s.userId, fingerprint: 'test-fingerprint' });
  await query(`UPDATE handoff_messages SET status='sent',metadata=metadata||'{"meta_delivery_status":"delivered"}'::jsonb WHERE id=$1`, [claim.attempt.messageId]);
  await finishTemplateAttempt(s, claim.attempt, { kind: 'unknown', error: 'late timeout' });
  assert.equal((await getTemplateAttempt(s, s.conversationId, s.input.requestKey))?.outcome, 'sent');
  assert.equal((await query('SELECT status FROM handoff_messages WHERE id=$1', [claim.attempt.messageId])).rows[0].status, 'sent');
  const foreignScope = { ...s, clientId: s.otherClientId };
  await assert.rejects(claimTemplateAttempt({ ...foreignScope, ...s.input, requestKey: randomUUID(), template, text: 'x', agentUserId: s.userId, fingerprint: 'other-client' }));
  await assert.rejects(replaceOfficialCatalog(foreignScope, [], new Date().toISOString()));
  await recordOfficialCatalogError(foreignScope, 'must not alter other business');
  assert.equal((await getOfficialCatalog(s)).error, null);
});
