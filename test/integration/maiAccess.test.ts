import { after, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { query } from '../../src/db/client.js';
import { setClientModuleEnabled } from '../../src/db/repositories/clientModules.js';
import { cleanupTenant, closeDb, seedMember, seedScenario, seedWorkflow } from './fixtures.js';

let sessionUser: string | null = null;
mock.module('../../web/lib/session.ts', { namedExports: {
  getServerSession: async () => sessionUser ? { user: { id: sessionUser }, session: {} } : null,
} });
const fromWeb = createRequire(pathToFileURL(resolve(process.cwd(), 'web/lib/access.ts')));
const moduleUrl = (name: string) => pathToFileURL(fromWeb.resolve(name)).href;
mock.module(moduleUrl('next/navigation'), { namedExports: { redirect: () => { throw new Error('unexpected redirect'); }, notFound: () => { throw new Error('unexpected notFound'); } } });
mock.module(moduleUrl('next/headers'), { namedExports: { headers: async () => new Headers(), cookies: async () => ({ get: () => undefined, getAll: () => [] }) } });
const { GET, POST } = await import('../../web/app/api/inbox/[clientId]/mai/route.js');
after(closeDb);

const context = (clientId: string) => ({ params: Promise.resolve({ clientId }) });
const get = (clientId: string) => GET(new Request(`http://localhost/api/inbox/${clientId}/mai`), context(clientId));
const snooze = (clientId: string, kind: string, taskId: string) => POST(new Request(`http://localhost/api/inbox/${clientId}/mai`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind, taskId }),
}), context(clientId));

test('MAI route checks fresh session/business/modules/permissions; personal snooze needs no send permission', async () => {
  const s = await seedScenario({ enableScheduling: true });
  const viewer = await seedMember(s.tenantId, { role: 'member', clientId: s.clientId });
  const users = [viewer];
  try {
    assert.equal((await get(s.clientId)).status, 401);
    sessionUser = viewer;
    assert.equal((await get('not-a-uuid')).status, 404);
    assert.equal((await get(s.clientId)).status, 404, 'Inbox module is absent');
    await setClientModuleEnabled({ tenantId: s.tenantId, clientId: s.clientId, moduleKey: 'inbox', enabled: true });
    await setClientModuleEnabled({ tenantId: s.tenantId, clientId: s.otherClientId, moduleKey: 'inbox', enabled: true });
    const role = (await query<{ id: string }>(`INSERT INTO access_roles (tenant_id,client_id,name) VALUES ($1,$2,'Read only MAI') RETURNING id`, [s.tenantId, s.clientId])).rows[0].id;
    await query(`INSERT INTO access_role_permissions (role_id,permission_key) VALUES ($1,'inbox.view')`, [role]);
    await query(`UPDATE tenant_members SET client_role='custom',access_role_id=$1 WHERE user_id=$2`, [role, viewer]);
    const workflowId = `mai-access-${randomUUID()}`;
    await seedWorkflow(s.tenantId, s.clientId, workflowId);
    const taskId = (await query<{ id: string }>(`INSERT INTO conversations (tenant_id,n8n_workflow_id,conversation_ref,mode)
      VALUES ($1,$2,$3,'pending') RETURNING id`, [s.tenantId, workflowId, randomUUID()])).rows[0].id;

    const response = await get(s.clientId);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('Cache-Control'), 'private, no-store');
    assert.equal((await response.json()).pendingConversations, 1);
    assert.equal((await get(s.otherClientId)).status, 404);
    const snoozed = await snooze(s.clientId, 'conversation', taskId);
    assert.equal(snoozed.status, 200, 'a read-only user may postpone their own reminder');
    const body = await snoozed.json();
    assert.equal(body.total, 1);
    assert.ok(body.conversations[0].snoozedUntil);
    assert.equal((await snooze(s.clientId, 'send_problem', randomUUID())).status, 400);
    assert.equal((await snooze(s.clientId, 'appointment', randomUUID())).status, 409, 'no agenda.view');
    assert.equal((await snooze(s.clientId, 'conversation', randomUUID())).status, 409);
    assert.equal((await snooze(s.otherClientId, 'conversation', taskId)).status, 404);
    const state = (await query<{ mode: string }>('SELECT mode FROM conversations WHERE id=$1', [taskId])).rows[0];
    assert.equal(state.mode, 'pending', 'opening/postponing never changes actual state');

    await query('DELETE FROM access_role_permissions WHERE role_id=$1', [role]);
    assert.equal((await get(s.clientId)).status, 404, 'revoked access applies on the next poll');
    assert.equal((await snooze(s.clientId, 'conversation', taskId)).status, 404);
  } finally {
    sessionUser = null;
    await cleanupTenant(s.tenantId);
    await query('DELETE FROM "user" WHERE id=ANY($1::text[])', [users]);
  }
});
