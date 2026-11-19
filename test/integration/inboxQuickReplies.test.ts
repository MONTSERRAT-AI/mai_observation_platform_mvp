import { after, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { query } from '../../src/db/client.js';
import { setClientModuleEnabled } from '../../src/db/repositories/clientModules.js';
import { cleanupTenant, closeDb, seedMember, seedScenario, seedWorkflow } from './fixtures.js';

let currentUser: string | null = null;
mock.module('../../web/lib/session.ts', { namedExports: {
  getServerSession: async () => currentUser ? { user: { id: currentUser }, session: {} } : null,
} });
const fromWeb = createRequire(pathToFileURL(resolve(process.cwd(), 'web/lib/access.ts')));
const moduleUrl = (name: string) => pathToFileURL(fromWeb.resolve(name)).href;
mock.module(moduleUrl('next/navigation'), { namedExports: { redirect: () => { throw new Error('login-required'); }, notFound: () => { throw new Error('not-found'); } } });
mock.module(moduleUrl('next/headers'), { namedExports: { headers: async () => new Headers(), cookies: async () => ({ get: () => undefined, getAll: () => [] }) } });
const actions = await import('../../web/lib/quickReplyActions.js');
after(closeDb);

async function customMember(tenantId: string, clientId: string, permissions: string[]) {
  const userId = await seedMember(tenantId, { role: 'member', clientId });
  const roleId = (await query<{ id: string }>(`INSERT INTO access_roles (tenant_id,client_id,name) VALUES ($1,$2,$3) RETURNING id`, [tenantId, clientId, `Test ${randomUUID()}`])).rows[0].id;
  for (const permission of permissions) await query('INSERT INTO access_role_permissions (role_id,permission_key) VALUES ($1,$2)', [roleId, permission]);
  await query(`UPDATE tenant_members SET client_role='custom',access_role_id=$1 WHERE user_id=$2`, [roleId, userId]);
  return { userId, roleId };
}

test('quick reply actions separate consultation, sending and supervision without sending or changing conversations', async () => {
  const s = await seedScenario();
  const users: string[] = [];
  const originalFetch = globalThis.fetch;
  let networkCalls = 0;
  globalThis.fetch = async () => { ++networkCalls; throw new Error('No provider calls allowed in quick reply actions'); };
  try {
    await setClientModuleEnabled({ tenantId: s.tenantId, clientId: s.clientId, moduleKey: 'inbox', enabled: true });
    const viewer = await customMember(s.tenantId, s.clientId, ['inbox.view']); users.push(viewer.userId);
    const sender = await customMember(s.tenantId, s.clientId, ['inbox.view', 'inbox.reply']); users.push(sender.userId);
    const supervisor = await customMember(s.tenantId, s.clientId, ['inbox.view', 'inbox.reply', 'inbox.supervise']); users.push(supervisor.userId);
    const incomplete = await customMember(s.tenantId, s.clientId, ['inbox.view', 'inbox.supervise']); users.push(incomplete.userId);
    const wf = `quick-replies-${randomUUID()}`;
    await seedWorkflow(s.tenantId, s.clientId, wf);
    const convId = (await query<{ id: string }>(`INSERT INTO conversations (tenant_id,n8n_workflow_id,conversation_ref,mode)
      VALUES ($1,$2,$3,'pending') RETURNING id`, [s.tenantId, wf, randomUUID()])).rows[0].id;
    await query(`INSERT INTO handoff_messages (tenant_id,conversation_id,sender,status,text,occurred_at) VALUES ($1,$2,'human_agent','failed','Existing unsent text',now())`, [s.tenantId, convId]);
    const snapshot = async () => ({
      conversations: (await query('SELECT id,mode,assigned_agent_user_id,last_user_message_at FROM conversations WHERE tenant_id=$1 ORDER BY id', [s.tenantId])).rows,
      messages: (await query('SELECT id,conversation_id,status,text,metadata FROM handoff_messages WHERE tenant_id=$1 ORDER BY id', [s.tenantId])).rows,
    });
    const before = await snapshot();
    const input = { title: '  Welcome  ', body: '  This is a reusable test reply.  ' };

    for (const user of [viewer, sender, incomplete]) {
      currentUser = user.userId;
      const loaded = await actions.loadQuickReplies(s.clientId);
      assert.equal(loaded.ok, true);
      if (!loaded.ok) throw new Error('expected readable quick replies');
      assert.equal(loaded.canManage, false);
      assert.deepEqual(loaded.replies, []);
      assert.equal((await actions.saveQuickReplyAction(s.clientId, input)).ok, false);
      assert.equal((await actions.deleteQuickReplyAction(s.clientId, randomUUID())).ok, false);
    }

    currentUser = supervisor.userId;
    assert.equal((await actions.saveQuickReplyAction(s.clientId, input)).ok, true);
    const loaded = await actions.loadQuickReplies(s.clientId);
    assert.equal(loaded.ok, true);
    if (!loaded.ok) throw new Error('expected own quick replies');
    assert.equal(loaded.canManage, true);
    assert.equal(loaded.replies.length, 1);
    const row = loaded.replies[0];
    assert.equal(row.title, 'Welcome'); assert.equal(row.body, input.body.trim());
    currentUser = viewer.userId;
    const consulted = await actions.loadQuickReplies(s.clientId);
    assert.ok(consulted.ok && consulted.replies[0].id === row.id);
    assert.equal((await actions.saveQuickReplyAction(s.clientId, { ...input, id: row.id, body: 'Forbidden change' })).ok, false);
    assert.equal((await actions.deleteQuickReplyAction(s.clientId, row.id)).ok, false);

    currentUser = supervisor.userId;
    for (const invalid of [{ title: ' ', body: 'x' }, { title: 'x', body: ' ' }, { title: 'x'.repeat(81), body: 'x' }, { title: 'x', body: 'x'.repeat(4001) }, { id: 'not-a-uuid', title: 'x', body: 'x' }]) {
      assert.equal((await actions.saveQuickReplyAction(s.clientId, invalid)).ok, false);
    }
    assert.equal((await actions.saveQuickReplyAction(s.clientId, { id: row.id, title: 'Updated', body: 'Updated test reply' })).ok, true);
    assert.deepEqual(await snapshot(), before, 'editing saved text never sends, retries, assigns or resolves a conversation');
    assert.equal(networkCalls, 0);
    await query(`DELETE FROM access_role_permissions WHERE role_id=$1 AND permission_key='inbox.supervise'`, [supervisor.roleId]);
    assert.equal((await actions.saveQuickReplyAction(s.clientId, { id: row.id, title: 'Revoked', body: 'Forbidden' })).ok, false);
    assert.equal((await actions.deleteQuickReplyAction(s.clientId, row.id)).ok, false);
    await query(`INSERT INTO access_role_permissions (role_id,permission_key) VALUES ($1,'inbox.supervise')`, [supervisor.roleId]);
    assert.equal((await actions.deleteQuickReplyAction(s.clientId, row.id)).ok, true);
    assert.deepEqual(await snapshot(), before);
    currentUser = null;
    await assert.rejects(actions.loadQuickReplies(s.clientId), /login-required/);
  } finally {
    globalThis.fetch = originalFetch; currentUser = null;
    await cleanupTenant(s.tenantId);
    await query('DELETE FROM "user" WHERE id=ANY($1::text[])', [users]);
  }
});

test('quick reply actions recheck tenant, client and Inbox module for reads, edits and deletes', async () => {
  const a = await seedScenario(); const b = await seedScenario();
  const users: string[] = [];
  try {
    for (const s of [a, b]) for (const clientId of [s.clientId, s.otherClientId]) {
      await setClientModuleEnabled({ tenantId: s.tenantId, clientId, moduleKey: 'inbox', enabled: true });
    }
    const agency = await seedMember(a.tenantId); users.push(agency);
    const member = await customMember(a.tenantId, a.clientId, ['inbox.view', 'inbox.reply', 'inbox.supervise']); users.push(member.userId);
    const seed = async (tenantId: string, clientId: string, title: string) => (await query<{ id: string }>(
      `INSERT INTO inbox_quick_replies (tenant_id,client_id,title,body) VALUES ($1,$2,$3,'Test text') RETURNING id`, [tenantId, clientId, title])).rows[0].id;
    const own = await seed(a.tenantId, a.clientId, 'Own');
    const otherBusiness = await seed(a.tenantId, a.otherClientId, 'Other business');
    const otherTenant = await seed(b.tenantId, b.clientId, 'Other tenant');
    currentUser = member.userId;
    const ownList = await actions.loadQuickReplies(a.clientId);
    assert.ok(ownList.ok && ownList.replies.length === 1 && ownList.replies[0].id === own);
    for (const [clientId, id] of [[a.otherClientId, otherBusiness], [b.clientId, otherTenant]]) {
      assert.equal((await actions.loadQuickReplies(clientId)).ok, false);
      assert.equal((await actions.saveQuickReplyAction(clientId, { id, title: 'Forged', body: 'Forbidden' })).ok, false);
      assert.equal((await actions.deleteQuickReplyAction(clientId, id)).ok, false);
    }
    for (const foreignId of [otherBusiness, otherTenant]) {
      assert.equal((await actions.saveQuickReplyAction(a.clientId, { id: foreignId, title: 'Forged', body: 'Forbidden' })).ok, false);
      await actions.deleteQuickReplyAction(a.clientId, foreignId); // Generic no-op; no row outside this scope can be deleted.
      assert.equal((await query('SELECT id FROM inbox_quick_replies WHERE id=$1', [foreignId])).rows.length, 1);
    }
    currentUser = agency;
    assert.equal((await actions.loadQuickReplies(b.clientId)).ok, false, 'agency still cannot cross tenants');
    const otherList = await actions.loadQuickReplies(a.otherClientId);
    assert.ok(otherList.ok && otherList.replies[0].id === otherBusiness, 'agency can read another client of its own tenant');
    await query(`UPDATE client_modules SET enabled=false WHERE tenant_id=$1 AND client_id=$2 AND module_key='inbox'`, [a.tenantId, a.clientId]);
    assert.equal((await actions.loadQuickReplies(a.clientId)).ok, false);
    assert.equal((await actions.saveQuickReplyAction(a.clientId, { title: 'Module off', body: 'Forbidden' })).ok, false);
    assert.equal((await actions.deleteQuickReplyAction(a.clientId, own)).ok, false);
    assert.equal((await query('SELECT id FROM inbox_quick_replies WHERE id=$1', [own])).rows.length, 1);
  } finally {
    currentUser = null; await cleanupTenant(a.tenantId); await cleanupTenant(b.tenantId);
    await query('DELETE FROM "user" WHERE id=ANY($1::text[])', [users]);
  }
});
