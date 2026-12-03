import { randomUUID } from 'node:crypto';
import { strict as assert } from 'node:assert';
import { after, before, test } from 'node:test';
import { query } from '../../src/db/client.js';
import {
  isConversationOwnedBy,
  ownerJoin,
  resolveConversationOwner,
  resolveConversationOwners,
} from '../../src/conversations/owner.js';
import {
  countPendingForClient,
  getConversationForClient,
  getHandoffConversationIdByRef,
  listConversationsForClient,
  listConversationsForWorkflow,
  releaseAgentConversations,
} from '../../src/db/repositories/handoff.js';
import { cleanupTenant, closeDb, seedScenario, type Scenario } from './fixtures.js';

/**
 * saas-2.1 — the single conversation-owner resolver. Every resolution path (workflow, native,
 * unresolved, ambiguous, cross-tenant), the readers moved onto it, and an equality check against
 * the owner rules MAI used before (copied verbatim below as the «legacy» SQL).
 */

let s: Scenario;
let foreignTenant: Scenario;
const ids: Record<string, string> = {};
const refs: Record<string, string> = {};
let conn1 = '';
let conn2 = '';
let agentUserId = '';
let accountA = '';

async function conv(name: string, namespace: string, mode = 'bot'): Promise<string> {
  refs[name] = `573${Math.floor(Math.random() * 1e9).toString().padStart(9, '0')}`;
  const r = await query<{ id: string }>(
    `INSERT INTO conversations (tenant_id, n8n_workflow_id, conversation_ref, mode, last_message_at)
       VALUES ($1, $2, $3, $4, now()) RETURNING id`,
    [s.tenantId, namespace, refs[name], mode],
  );
  ids[name] = r.rows[0].id;
  return ids[name];
}

async function workflowRow(conn: string, n8nId: string, clientId: string, syncedAgo: string): Promise<void> {
  await query(
    `INSERT INTO workflows (tenant_id, n8n_connection_id, n8n_workflow_id, name, client_id, last_synced_at)
       VALUES ($1, $2, $3, $3 || ' name', $4, now() - $5::interval)`,
    [s.tenantId, conn, n8nId, clientId, syncedAgo],
  );
}

async function nativeAccount(clientId: string): Promise<string> {
  return (
    await query<{ id: string }>(
      `INSERT INTO inbox_channel_accounts (tenant_id, client_id, kind, transport, label, address, state, external_account_id)
         VALUES ($1, $2, 'whatsapp', 'meta', 'Cuenta', '+57 300 000 0000', 'configuring', $3) RETURNING id`,
      [s.tenantId, clientId, `test-${randomUUID()}`],
    )
  ).rows[0].id;
}

async function link(accountId: string, clientId: string, conversationId: string): Promise<void> {
  await query(
    `INSERT INTO inbox_channel_conversations (tenant_id, client_id, account_id, conversation_id, recipient_address)
       VALUES ($1, $2, $3, $4, $5)`,
    [s.tenantId, clientId, accountId, conversationId, `57${Math.floor(Math.random() * 1e10)}`],
  );
}

before(async () => {
  s = await seedScenario();
  foreignTenant = await seedScenario();
  const A = s.clientId;
  const B = s.otherClientId;
  const mkConn = async () =>
    (
      await query<{ id: string }>(
        `INSERT INTO n8n_connections (tenant_id, name, n8n_base_url, n8n_api_key_encrypted)
           VALUES ($1, 'conn', 'https://n8n.local', 'x') RETURNING id`,
        [s.tenantId],
      )
    ).rows[0].id;
  conn1 = await mkConn();
  conn2 = await mkConn();

  // 1. Plain workflow ownership.
  await workflowRow(conn1, 'wf-A', A, '1 hour');
  await conv('wfA', 'wf-A');
  // 2. AMBIGUOUS: the same n8n id synced under two connections for two clients; B synced last.
  await workflowRow(conn1, 'wf-amb', A, '2 days');
  await workflowRow(conn2, 'wf-amb', B, '1 hour');
  await conv('amb', 'wf-amb');
  // 3. Same client under two connections: not ambiguous, but two connections.
  await workflowRow(conn1, 'wf-dup', A, '2 days');
  await workflowRow(conn2, 'wf-dup', A, '1 hour');
  await conv('dup', 'wf-dup');
  // 4. NATIVE: exact namespace of a same-client account, linked.
  const accA = await nativeAccount(A);
  accountA = accA;
  await conv('native', `inbox-channel:${accA}`);
  await link(accA, A, ids.native);
  // 5. Linked, but the namespace is NOT that account's → unresolved (never a fallback).
  await conv('nativeBadNs', `inbox-channel:${randomUUID()}`);
  await link(accA, A, ids.nativeBadNs);
  // 6. Linked to A's account, but its namespace is a workflow of B → the workflow decides (B).
  await workflowRow(conn1, 'wf-B', B, '1 hour');
  await conv('wfLinked', 'wf-B');
  await link(accA, A, ids.wfLinked);
  // 7. No workflow row, no link → unresolved.
  await conv('orphan', 'wf-never-synced');
  // 8. Pending ones, for the counters.
  await conv('pendingA', 'wf-A', 'pending');
  await conv('pendingNative', `inbox-channel:${accA}`, 'pending');
  await link(accA, A, ids.pendingNative);

  agentUserId = `u-${randomUUID()}`;
  await query(`INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") VALUES ($1, 'Agente', $2, true, now(), now())`, [
    agentUserId,
    `${agentUserId}@example.invalid`,
  ]);
});

after(async () => {
  await query(`DELETE FROM "user" WHERE id = $1`, [agentUserId]);
  await cleanupTenant(s.tenantId);
  await cleanupTenant(foreignTenant.tenantId);
  await closeDb();
});

test('every resolution path, with the strict facts', async () => {
  const A = s.clientId;
  const B = s.otherClientId;
  const o = async (name: string) => (await resolveConversationOwner(s.tenantId, ids[name]))!;

  assert.deepEqual(
    { ...(await o('wfA')), workflowClientIds: undefined, workflowConnectionIds: undefined },
    { clientId: A, via: 'workflow', ambiguous: false, workflowName: 'wf-A name', workflowClientIds: undefined, workflowConnectionIds: undefined,
      nativeAccountId: null, columnClientId: null, columnState: 'empty' },
  );
  const amb = await o('amb');
  assert.equal(amb.clientId, B, 'the canonical (most recently synced) row wins');
  assert.equal(amb.via, 'workflow');
  assert.equal(amb.ambiguous, true);
  assert.deepEqual([...amb.workflowClientIds].sort(), [A, B].sort());

  const dup = await o('dup');
  assert.equal(dup.clientId, A);
  assert.equal(dup.ambiguous, false);
  assert.deepEqual(dup.workflowClientIds, [A]);
  assert.deepEqual([...dup.workflowConnectionIds].sort(), [conn1, conn2].sort());

  assert.deepEqual(await o('native'), {
    clientId: A, via: 'native', ambiguous: false, workflowName: null, workflowClientIds: [], workflowConnectionIds: [],
    nativeAccountId: accountA, columnClientId: null, columnState: 'empty',
  });
  assert.deepEqual(await o('nativeBadNs'), {
    clientId: null, via: 'unresolved', ambiguous: false, workflowName: null, workflowClientIds: [], workflowConnectionIds: [],
    nativeAccountId: null, columnClientId: null, columnState: 'empty',
  });
  const linked = await o('wfLinked');
  assert.equal(linked.clientId, B, 'a workflow row beats a native link');
  assert.equal(linked.via, 'workflow');
  assert.deepEqual(await o('orphan'), {
    clientId: null, via: 'unresolved', ambiguous: false, workflowName: null, workflowClientIds: [], workflowConnectionIds: [],
    nativeAccountId: null, columnClientId: null, columnState: 'empty',
  });

  // Cross-tenant: a conversation of tenant 1 never resolves from tenant 2.
  assert.equal(await resolveConversationOwner(foreignTenant.tenantId, ids.wfA), null);
  assert.equal(await isConversationOwnedBy(foreignTenant.tenantId, A, ids.wfA), false);
  // The gate.
  assert.equal(await isConversationOwnedBy(s.tenantId, A, ids.wfA), true);
  assert.equal(await isConversationOwnedBy(s.tenantId, B, ids.wfA), false);
  assert.equal(await isConversationOwnedBy(s.tenantId, A, ids.orphan), false);
  assert.equal(await isConversationOwnedBy(s.tenantId, '', ids.wfA), false);

  const many = await resolveConversationOwners(s.tenantId, [ids.wfA, ids.native, ids.orphan, randomUUID()]);
  assert.equal(many.size, 3);
  assert.equal(many.get(ids.native)?.via, 'native');
});

test('client-role readers serve only what the resolver assigns to that client', async () => {
  const A = s.clientId;
  const B = s.otherClientId;
  // Thread gate.
  assert.ok(await getConversationForClient(s.tenantId, A, ids.wfA));
  assert.equal(await getConversationForClient(s.tenantId, B, ids.wfA), null);
  assert.ok(await getConversationForClient(s.tenantId, A, ids.native));
  assert.equal((await getConversationForClient(s.tenantId, A, ids.native))?.workflow_name, null);
  assert.equal(await getConversationForClient(s.tenantId, A, ids.orphan), null);
  assert.equal(await getConversationForClient(s.tenantId, B, ids.orphan), null);
  assert.ok(await getConversationForClient(s.tenantId, B, ids.amb));
  assert.equal(await getConversationForClient(s.tenantId, A, ids.amb), null);
  assert.equal(await getConversationForClient(s.tenantId, A, ids.nativeBadNs), null);

  // Inbox lists.
  const listA = new Set((await listConversationsForClient(s.tenantId, A)).map((r) => r.id));
  assert.deepEqual(listA, new Set([ids.wfA, ids.dup, ids.native, ids.pendingA, ids.pendingNative]));
  const listB = new Set((await listConversationsForClient(s.tenantId, B)).map((r) => r.id));
  assert.deepEqual(listB, new Set([ids.amb, ids.wfLinked]));
  assert.equal(await countPendingForClient(s.tenantId, A), 2);
  assert.equal(await countPendingForClient(s.tenantId, B), 0);

  // The per-workflow inbox now gates on the client, not on the workflow id alone.
  const wfA = (await listConversationsForWorkflow(s.tenantId, A, 'wf-A')).map((r) => r.id).sort();
  assert.deepEqual(wfA, [ids.wfA, ids.pendingA].sort());
  assert.deepEqual(await listConversationsForWorkflow(s.tenantId, B, 'wf-A'), []);
  assert.deepEqual(await listConversationsForWorkflow(s.tenantId, A, 'wf-amb'), []);

  // The execution panel's link.
  assert.equal(await getHandoffConversationIdByRef(s.tenantId, A, 'wf-A', refs.wfA), ids.wfA);
  assert.equal(await getHandoffConversationIdByRef(s.tenantId, B, 'wf-A', refs.wfA), null);
});

test('releaseAgentConversations follows the resolver, including native threads', async () => {
  const A = s.clientId;
  for (const n of ['wfA', 'native', 'amb']) {
    await query(`UPDATE conversations SET mode = 'human', assigned_agent_user_id = $2 WHERE id = $1`, [ids[n], agentUserId]);
  }
  // Removed from client A only → A's workflow AND native threads go back to pending; B's stays.
  assert.equal(await releaseAgentConversations(s.tenantId, agentUserId, { clientId: A }), 2);
  const modes = (await query<{ id: string; mode: string }>(`SELECT id, mode FROM conversations WHERE id = ANY($1::uuid[])`, [[ids.wfA, ids.native, ids.amb]])).rows;
  const byId = Object.fromEntries(modes.map((m) => [m.id, m.mode]));
  assert.equal(byId[ids.wfA], 'pending');
  assert.equal(byId[ids.native], 'pending');
  assert.equal(byId[ids.amb], 'human');
  // Demoted to client A → everything NOT owned by A is released (amb belongs to B).
  assert.equal(await releaseAgentConversations(s.tenantId, agentUserId, { exceptClientId: A }), 1);
  for (const n of ['wfA', 'native', 'amb', 'pendingA', 'pendingNative']) {
    await query(`UPDATE conversations SET mode = $2, assigned_agent_user_id = NULL WHERE id = $1`, [ids[n], n.startsWith('pending') ? 'pending' : 'bot']);
  }
});

// ── Equality with the rules MAI used before saas-2.1 (verbatim copies) ───────────────────────
const LEGACY = {
  /** handoff.ts / maiTasks.ts — workflow (canonical) else native, per client $2. */
  scope: (clientParam: string) => `EXISTS (
    SELECT w.client_id FROM (
      SELECT DISTINCT ON (w.n8n_workflow_id) w.client_id FROM workflows w
       WHERE w.tenant_id = c.tenant_id AND w.n8n_workflow_id = c.n8n_workflow_id
       ORDER BY w.n8n_workflow_id, w.last_synced_at DESC NULLS LAST) w WHERE w.client_id = ${clientParam}
    UNION ALL
    SELECT cc.client_id FROM inbox_channel_conversations cc
      JOIN inbox_channel_accounts a ON a.id=cc.account_id AND a.tenant_id=cc.tenant_id AND a.client_id=cc.client_id
     WHERE cc.conversation_id=c.id AND cc.tenant_id=c.tenant_id AND cc.client_id=${clientParam}
       AND c.n8n_workflow_id='inbox-channel:'||a.id::text
       AND NOT EXISTS(SELECT 1 FROM workflows w WHERE w.tenant_id=c.tenant_id AND w.n8n_workflow_id=c.n8n_workflow_id))`,
  /** contacts / timeline / identities / appointments / snapshot / autoReturn — canonical only. */
  canonical: `(SELECT w.client_id FROM workflows w
    WHERE w.tenant_id = c.tenant_id AND w.n8n_workflow_id = c.n8n_workflow_id
    ORDER BY w.last_synced_at DESC NULLS LAST LIMIT 1)`,
  /** analytics / inbox sends / AI activity / referral backfill / reminder record — any row. */
  anyRow: (clientParam: string) => `EXISTS (SELECT 1 FROM workflows w
    WHERE w.tenant_id = c.tenant_id AND w.n8n_workflow_id = c.n8n_workflow_id AND w.client_id = ${clientParam})`,
  /** value dashboard Q0 — the only client of an unambiguous workflow id. */
  unambiguous: (clientParam: string) => `EXISTS (SELECT 1 FROM workflows w WHERE w.tenant_id = c.tenant_id
     AND w.n8n_workflow_id = c.n8n_workflow_id GROUP BY w.n8n_workflow_id
     HAVING count(DISTINCT w.client_id) = 1 AND bool_or(w.client_id = ${clientParam}))`,
};

test('legacy rules and the resolver agree on every fixture, except the documented cases', async () => {
  for (const client of [s.clientId, s.otherClientId]) {
    const r = await query<{ id: string; legacy_scope: boolean; legacy_canonical: string | null; legacy_any: boolean; legacy_unamb: boolean; own_client: string | null; own_via: string; own_amb: boolean }>(
      `SELECT c.id, ${LEGACY.scope('$2')} AS legacy_scope, ${LEGACY.canonical} AS legacy_canonical,
              ${LEGACY.anyRow('$2')} AS legacy_any, ${LEGACY.unambiguous('$2')} AS legacy_unamb,
              own.client_id AS own_client, own.via AS own_via, own.ambiguous AS own_amb
         FROM conversations c ${ownerJoin('c')}
        WHERE c.tenant_id = $1`,
      [s.tenantId, client],
    );
    for (const row of r.rows) {
      const name = Object.keys(ids).find((k) => ids[k] === row.id)!;
      // Inbox family: identical for every conversation, native included.
      assert.equal(row.legacy_scope, row.own_client === client, `scope ${name}`);
      // Canonical family: identical except native threads (the old rule could not see them).
      if (row.own_via !== 'native') assert.equal(row.legacy_canonical, row.own_client, `canonical ${name}`);
      else assert.equal(row.legacy_canonical, null, `canonical ${name} (native: newly resolved)`);
      // Any-row family: identical except AMBIGUOUS (old counted it under every client) and native.
      if (!row.own_amb && row.own_via !== 'native') assert.equal(row.legacy_any, row.own_client === client, `anyRow ${name}`);
      // Value-dashboard family: identical, ambiguous excluded on both sides.
      assert.equal(row.legacy_unamb, row.own_via === 'workflow' && !row.own_amb && row.own_client === client, `unambiguous ${name}`);
    }
  }
});
