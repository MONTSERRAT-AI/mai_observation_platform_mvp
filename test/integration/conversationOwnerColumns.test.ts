import { randomUUID } from 'node:crypto';
import { strict as assert } from 'node:assert';
import { after, before, test } from 'node:test';
import { query, withTransaction } from '../../src/db/client.js';
import {
  countOwnerStampActions,
  getOwnerColumnDisagreementCount,
  getOwnerStampFailureCount,
  isConversationOwnedBy,
  listOwnerColumnDisagreements,
  resolveConversationOwner,
  resolveConversationOwners,
  stampConversationOwner,
} from '../../src/conversations/owner.js';
import { runOwnerBackfill } from '../../src/conversations/ownerBackfill.js';
import { runOwnerColumnCheck } from '../../src/conversations/ownerColumnCheck.js';
import { getOrCreateConversation, listConversationsForClient } from '../../src/db/repositories/handoff.js';
import { assignWorkflowToClient, deleteClient } from '../../src/db/repositories/clients.js';
import { cleanupTenant, closeDb, seedScenario, type Scenario } from './fixtures.js';

/**
 * saas-2.2 — the owner columns (conversations.client_id / channel_account_id / site_id):
 *  - the creators stamp them at creation, with what the resolver answers, and never fail for it;
 *  - the backfill fills existing rows the same way — dry-run, partial, resumed and re-run;
 *  - the resolver reads them, falls back when NULL, and on disagreement answers TODAY's rule
 *    (logged + counted), so emptying the columns or reverting the code changes no answer;
 *  - a workflow that changes client re-derives its conversations' columns.
 */

let s: Scenario;
let conn = '';
const ref = () => `573${Math.floor(Math.random() * 1e9).toString().padStart(9, '0')}`;

async function workflowRow(n8nId: string, clientId: string, syncedAgo = '1 hour', connection = conn): Promise<string> {
  return (
    await query<{ id: string }>(
      `INSERT INTO workflows (tenant_id, n8n_connection_id, n8n_workflow_id, name, client_id, last_synced_at)
         VALUES ($1, $2, $3, $3 || ' name', $4, now() - $5::interval) RETURNING id`,
      [s.tenantId, connection, n8nId, clientId, syncedAgo],
    )
  ).rows[0].id;
}

/** A conversation inserted RAW (like every row that existed before this piece): columns NULL. */
async function rawConv(namespace: string): Promise<string> {
  return (
    await query<{ id: string }>(
      `INSERT INTO conversations (tenant_id, n8n_workflow_id, conversation_ref, last_message_at)
         VALUES ($1, $2, $3, now()) RETURNING id`,
      [s.tenantId, namespace, ref()],
    )
  ).rows[0].id;
}

async function columns(id: string) {
  return (
    await query<{ client_id: string | null; channel_account_id: string | null; site_id: string | null }>(
      `SELECT client_id, channel_account_id, site_id FROM conversations WHERE id = $1`,
      [id],
    )
  ).rows[0];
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
  conn = (
    await query<{ id: string }>(
      `INSERT INTO n8n_connections (tenant_id, name, n8n_base_url, n8n_api_key_encrypted)
         VALUES ($1, 'conn', 'https://n8n.local', 'x') RETURNING id`,
      [s.tenantId],
    )
  ).rows[0].id;
});

after(async () => {
  await cleanupTenant(s.tenantId);
  await closeDb();
});

test('writers: getOrCreateConversation stamps a new conversation with the resolver answer, and only a new one', async () => {
  const A = s.clientId;
  await workflowRow('wr-A', A);
  const r = ref();
  const created = await getOrCreateConversation(s.tenantId, 'wr-A', r);
  assert.equal(created.client_id, A, 'the returned row carries the stamp');
  assert.deepEqual(await columns(created.id), { client_id: A, channel_account_id: null, site_id: null });

  // An existing row is returned as is (no second stamp, no rewrite).
  await query(`UPDATE conversations SET client_id = NULL WHERE id = $1`, [created.id]);
  const again = await getOrCreateConversation(s.tenantId, 'wr-A', r);
  assert.equal(again.id, created.id);
  assert.equal((await columns(created.id)).client_id, null, 'only creation stamps; the backfill fills the rest');

  // Unresolvable and ambiguous namespaces are created with NULL columns (never guessed).
  const orphan = await getOrCreateConversation(s.tenantId, 'wr-never-synced', ref());
  assert.equal(orphan.client_id, null);
  const conn2 = (
    await query<{ id: string }>(
      `INSERT INTO n8n_connections (tenant_id, name, n8n_base_url, n8n_api_key_encrypted) VALUES ($1, 'c2', 'https://n8n2.local', 'x') RETURNING id`,
      [s.tenantId],
    )
  ).rows[0].id;
  await workflowRow('wr-amb', A, '2 days');
  await workflowRow('wr-amb', s.otherClientId, '1 hour', conn2);
  const amb = await getOrCreateConversation(s.tenantId, 'wr-amb', ref());
  assert.equal(amb.client_id, null);
  assert.equal((await resolveConversationOwner(s.tenantId, amb.id))!.clientId, s.otherClientId, 'the resolver still answers the canonical row');
});

test('writers: inside a caller transaction the stamp runs in a SAVEPOINT and never aborts the caller', async () => {
  await workflowRow('wr-txn', s.clientId);
  const failuresBefore = getOwnerStampFailureCount();
  const id = await withTransaction(async (db) => {
    const conv = await getOrCreateConversation(s.tenantId, 'wr-txn', ref(), db);
    assert.equal(conv.client_id, s.clientId);
    // A stamp that errors (an id Postgres rejects) is swallowed and counted …
    assert.equal(await stampConversationOwner(s.tenantId, 'not-a-uuid', db), null);
    // … and the transaction is still usable and commits.
    await db.query(`UPDATE conversations SET mode = 'pending' WHERE id = $1`, [conv.id]);
    return conv.id;
  });
  assert.equal(getOwnerStampFailureCount(), failuresBefore + 1);
  const row = (await query<{ mode: string; client_id: string }>(`SELECT mode, client_id FROM conversations WHERE id = $1`, [id])).rows[0];
  assert.deepEqual(row, { mode: 'pending', client_id: s.clientId });
});

test('writers: a native conversation is stamped with its client and channel account', async () => {
  const acc = await nativeAccount(s.clientId);
  const id = await rawConv(`inbox-channel:${acc}`);
  assert.equal(await stampConversationOwner(s.tenantId, id), null, 'no link yet → unresolved → nothing written');
  await link(acc, s.clientId, id);
  const stamped = await stampConversationOwner(s.tenantId, id);
  assert.deepEqual(stamped, { id, client_id: s.clientId, channel_account_id: acc });
  assert.equal(await stampConversationOwner(s.tenantId, id), null, 'idempotent');
  assert.equal(await stampConversationOwner(randomUUID(), id), null, 'another tenant never stamps it');
});

test('backfill: dry-run counts only; apply fills in batches; partial run resumes; re-runs write nothing', async () => {
  // A fresh tenant so the counts are exact.
  const t = await seedScenario();
  try {
    const connT = (
      await query<{ id: string }>(
        `INSERT INTO n8n_connections (tenant_id, name, n8n_base_url, n8n_api_key_encrypted) VALUES ($1, 'c', 'https://n8n.local', 'x') RETURNING id`,
        [t.tenantId],
      )
    ).rows[0].id;
    const wf = (n8nId: string, clientId: string, connId = connT) =>
      query(
        `INSERT INTO workflows (tenant_id, n8n_connection_id, n8n_workflow_id, name, client_id, last_synced_at) VALUES ($1, $2, $3, 'w', $4, now())`,
        [t.tenantId, connId, n8nId, clientId],
      );
    const conv = async (ns: string) =>
      (
        await query<{ id: string }>(
          `INSERT INTO conversations (tenant_id, n8n_workflow_id, conversation_ref) VALUES ($1, $2, $3) RETURNING id`,
          [t.tenantId, ns, ref()],
        )
      ).rows[0].id;
    await wf('bf-A', t.clientId);
    const owned = [await conv('bf-A'), await conv('bf-A'), await conv('bf-A'), await conv('bf-A'), await conv('bf-A')];
    const acc = (
      await query<{ id: string }>(
        `INSERT INTO inbox_channel_accounts (tenant_id, client_id, kind, transport, label, state, external_account_id)
           VALUES ($1, $2, 'whatsapp', 'meta', 'c', 'configuring', $3) RETURNING id`,
        [t.tenantId, t.clientId, `test-${randomUUID()}`],
      )
    ).rows[0].id;
    const native = await conv(`inbox-channel:${acc}`);
    await query(
      `INSERT INTO inbox_channel_conversations (tenant_id, client_id, account_id, conversation_id, recipient_address) VALUES ($1, $2, $3, $4, '573000000001')`,
      [t.tenantId, t.clientId, acc, native],
    );
    const orphan = await conv('bf-never-synced');
    const connT2 = (
      await query<{ id: string }>(
        `INSERT INTO n8n_connections (tenant_id, name, n8n_base_url, n8n_api_key_encrypted) VALUES ($1, 'c2', 'https://n8n2.local', 'x') RETURNING id`,
        [t.tenantId],
      )
    ).rows[0].id;
    await wf('bf-amb', t.clientId);
    await wf('bf-amb', t.otherClientId, connT2);
    const amb = await conv('bf-amb');

    // DRY-RUN: exact counts, nothing written.
    const dry = await runOwnerBackfill({ apply: false, tenantId: t.tenantId });
    assert.equal(dry.mode, 'dry-run');
    assert.equal(dry.columnsExist, true);
    assert.deepEqual(
      { ...dry.before },
      {
        total: 8, filled_agrees: 0, filled_disagrees: 0, fill_workflow: 5, fill_native: 1,
        skip_unresolved: 1, skip_ambiguous: 1, skip_foreign_client: 0,
      },
    );
    assert.equal(dry.wouldWrite, 6);
    assert.equal(dry.written, 0);
    for (const id of [...owned, native]) assert.equal((await columns(id)).client_id, null, 'dry-run wrote nothing');

    // PARTIAL apply: one batch of 3.
    const part = await runOwnerBackfill({ apply: true, tenantId: t.tenantId, batchSize: 3, maxBatches: 1, pauseMs: 0 });
    assert.equal(part.batches, 1);
    assert.equal(part.completed, false);
    assert.ok(part.cursor);
    const filledAfterPart = part.after!.filled_agrees;
    assert.equal(filledAfterPart, part.written);
    assert.ok(part.written >= 1 && part.written <= 3);

    // RESUME after the cursor: the rest is filled.
    const rest = await runOwnerBackfill({ apply: true, tenantId: t.tenantId, batchSize: 3, after: part.cursor, pauseMs: 0 });
    assert.equal(rest.completed, true);
    assert.equal(part.written + rest.written, 6);
    assert.deepEqual(
      { ...rest.after! },
      {
        total: 8, filled_agrees: 6, filled_disagrees: 0, fill_workflow: 0, fill_native: 0,
        skip_unresolved: 1, skip_ambiguous: 1, skip_foreign_client: 0,
      },
    );
    for (const id of owned) assert.deepEqual(await columns(id), { client_id: t.clientId, channel_account_id: null, site_id: null });
    assert.deepEqual(await columns(native), { client_id: t.clientId, channel_account_id: acc, site_id: null });
    assert.equal((await columns(orphan)).client_id, null, 'unresolved stays NULL');
    assert.equal((await columns(amb)).client_id, null, 'ambiguous stays NULL');

    // RE-RUN from scratch: writes nothing.
    const again = await runOwnerBackfill({ apply: true, tenantId: t.tenantId, pauseMs: 0 });
    assert.equal(again.written, 0);
    assert.equal(again.completed, true);

    // A column that disagrees is counted, never overwritten by the backfill.
    await query(`UPDATE conversations SET client_id = $2 WHERE id = $1`, [owned[0], t.otherClientId]);
    const withBad = await runOwnerBackfill({ apply: true, tenantId: t.tenantId, pauseMs: 0 });
    assert.equal(withBad.written, 0);
    assert.equal(withBad.after!.filled_disagrees, 1);
    assert.equal((await columns(owned[0])).client_id, t.otherClientId);

    // A tenant-scoped run never touches another tenant.
    const otherCounts = await countOwnerStampActions({ tenantId: s.tenantId });
    assert.ok(otherCounts.total > 0);
  } finally {
    await cleanupTenant(t.tenantId);
  }
});

test('backfill: dry-run reads a database that has not run the migration (columns read as NULL)', async () => {
  // Same SQL the production dry-run uses before migration 1851000000000, on a scratch copy of the
  // conversations table with the owner columns dropped — inside a transaction that is rolled back.
  const rollback = new Error('rollback on purpose');
  let counts: Awaited<ReturnType<typeof countOwnerStampActions>> | null = null;
  await assert.rejects(
    withTransaction(async (db) => {
      // countOwnerStampActions({ columnsExist: false }) must not reference the columns: prove it by
      // running it with the real table hidden behind a column-less temp view (searched first).
      await db.query(`CREATE TEMP VIEW conversations AS
                        SELECT id, tenant_id, n8n_workflow_id, conversation_ref, mode, assigned_agent_user_id,
                               last_message_at, created_at, updated_at, last_user_message_at, contact_id
                          FROM public.conversations`);
      counts = await countOwnerStampActions({ columnsExist: false, tenantId: s.tenantId, db });
      throw rollback;
    }),
    (e) => e === rollback,
  );
  assert.ok(counts!.total > 0);
  assert.equal(counts!.filled_agrees + counts!.filled_disagrees, 0, 'nothing reads as filled before the migration');
});

test('resolver: column agrees → its answer; NULL → falls back; disagrees → TODAY\'s answer, logged and counted', async () => {
  const A = s.clientId;
  const B = s.otherClientId;
  await workflowRow('rs-A', A);
  const agree = await rawConv('rs-A');
  const empty = await rawConv('rs-A');
  const wrong = await rawConv('rs-A');
  const orphan = await rawConv('rs-never-synced');
  await query(`UPDATE conversations SET client_id = $2 WHERE id = $1`, [agree, A]);
  await query(`UPDATE conversations SET client_id = $2 WHERE id = $1`, [wrong, B]);
  await query(`UPDATE conversations SET client_id = $2 WHERE id = $1`, [orphan, A]);
  const acc = await nativeAccount(A);
  const acc2 = await nativeAccount(A);
  const nat = await rawConv(`inbox-channel:${acc}`);
  await link(acc, A, nat);
  await query(`UPDATE conversations SET client_id = $2, channel_account_id = $3 WHERE id = $1`, [nat, A, acc2]);

  const before = getOwnerColumnDisagreementCount();
  const o = async (id: string) => (await resolveConversationOwner(s.tenantId, id))!;
  assert.deepEqual([(await o(agree)).clientId, (await o(agree)).columnState], [A, 'agrees']);
  assert.deepEqual([(await o(empty)).clientId, (await o(empty)).columnState], [A, 'empty']);
  const w = await o(wrong);
  assert.deepEqual([w.clientId, w.via, w.columnClientId, w.columnState], [A, 'workflow', B, 'disagrees']);
  const u = await o(orphan);
  assert.deepEqual([u.clientId, u.via, u.columnState], [null, 'unresolved', 'disagrees'], 'a stored client never resolves an unresolved conversation');
  const n = await o(nat);
  assert.deepEqual([n.clientId, n.via, n.nativeAccountId, n.columnState], [A, 'native', acc, 'disagrees'], 'a different channel account disagrees');
  assert.equal(getOwnerColumnDisagreementCount(), before + 3, 'each disagreeing resolution is counted');

  const many = await resolveConversationOwners(s.tenantId, [agree, wrong]);
  assert.equal(many.get(wrong)!.clientId, A);
  assert.equal(getOwnerColumnDisagreementCount(), before + 4);

  // Every reader answers today's rule: the gate and the SQL-fragment lists.
  assert.equal(await isConversationOwnedBy(s.tenantId, A, wrong), true);
  assert.equal(await isConversationOwnedBy(s.tenantId, B, wrong), false);
  assert.equal(await isConversationOwnedBy(s.tenantId, A, orphan), false);
  const listB = new Set((await listConversationsForClient(s.tenantId, B)).map((c) => c.id));
  assert.ok(!listB.has(wrong), 'the stored (wrong) client never sees it');
  const listA = new Set((await listConversationsForClient(s.tenantId, A)).map((c) => c.id));
  assert.ok(listA.has(wrong) && listA.has(agree) && listA.has(empty) && !listA.has(orphan));

  // The periodic check finds them (read-only) and records them.
  const listed = new Set((await listOwnerColumnDisagreements(1000)).map((r) => r.id));
  for (const id of [wrong, orphan, nat]) assert.ok(listed.has(id));
  assert.ok(!listed.has(agree));
  const beforeCheck = getOwnerColumnDisagreementCount();
  const found = await runOwnerColumnCheck();
  assert.ok(found >= 3);
  assert.equal(getOwnerColumnDisagreementCount(), beforeCheck + found);

  // ROLLBACK property: emptying the columns (what a code revert amounts to) changes no answer.
  const answers = async () => [agree, empty, wrong, orphan, nat].map(async (id) => (await o(id)).clientId);
  const withColumns = await Promise.all(await answers());
  await query(`UPDATE conversations SET client_id = NULL, channel_account_id = NULL WHERE id = ANY($1::uuid[])`, [[agree, wrong, orphan, nat]]);
  assert.deepEqual(await Promise.all(await answers()), withColumns);
});

test('a workflow that changes client re-derives its conversations\' columns (reassign + client delete)', async () => {
  const A = s.clientId;
  const B = s.otherClientId;
  const wfId = await workflowRow('mv-1', A);
  const c1 = (await getOrCreateConversation(s.tenantId, 'mv-1', ref())).id;
  const c2 = (await getOrCreateConversation(s.tenantId, 'mv-1', ref())).id;
  assert.equal((await columns(c1)).client_id, A);

  assert.equal(await assignWorkflowToClient({ tenantId: s.tenantId, workflowId: wfId, clientId: B }), true);
  for (const id of [c1, c2]) {
    assert.equal((await columns(id)).client_id, B);
    assert.equal((await resolveConversationOwner(s.tenantId, id))!.columnState, 'agrees');
  }
  // A cross-tenant target is refused and changes nothing.
  assert.equal(await assignWorkflowToClient({ tenantId: s.tenantId, workflowId: wfId, clientId: randomUUID() }), false);
  assert.equal((await columns(c1)).client_id, B);

  // Deleting a client moves its workflows to the default client; the columns follow.
  const C = (await query<{ id: string }>(`INSERT INTO clients (tenant_id, name) VALUES ($1, 'C') RETURNING id`, [s.tenantId])).rows[0].id;
  assert.equal(await assignWorkflowToClient({ tenantId: s.tenantId, workflowId: wfId, clientId: C }), true);
  assert.equal((await columns(c1)).client_id, C);
  assert.equal(await deleteClient({ tenantId: s.tenantId, clientId: C }), 'deleted');
  for (const id of [c1, c2]) {
    assert.equal((await columns(id)).client_id, s.defaultClientId);
    assert.equal((await resolveConversationOwner(s.tenantId, id))!.columnState, 'agrees');
  }
});
