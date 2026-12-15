import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { query } from '../../src/db/client.js';
import { encrypt } from '../../src/crypto.js';
import { syncWorkflowsForConnection } from '../../src/ingestion/syncWorkflows.js';
import { recordWorkflowVersions, runningVersion } from '../../src/watcher/n8nVersionWatch.js';
import type { N8nConnectionRow } from '../../src/db/types.js';
import { cleanupTenant, closeDb, seedScenario } from './fixtures.js';

/**
 * saas-3.4-0 (piece 6) — the n8n drift watch, through the REAL workflow sync with n8n's GET /workflows
 * stubbed (fetch). First sighting records; a new running version of an active workflow that answers
 * conversations opens one `bot_workflow_changed` alert per workflow; other workflows only record.
 */

const tenants: string[] = [];
after(async () => {
  for (const t of tenants) {
    await query(`DELETE FROM ops_alerts WHERE tenant_id = $1`, [t]);
    await cleanupTenant(t);
  }
  await closeDb();
});

type Wf = { id: string; name: string; active: boolean; versionId?: string | null; activeVersionId?: string | null };
let listing: Wf[] = [];
const realFetch = globalThis.fetch;
const n8nCalls: string[] = [];
globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
  const url = String(input instanceof Request ? input.url : input);
  if (!url.startsWith('https://n8n.watch.test/')) return realFetch(input, init);
  n8nCalls.push(`${init?.method ?? 'GET'} ${new URL(url).pathname}`);
  // n8n's list carries the full workflow; the watch reads only the version ids.
  return Response.json({ data: listing.map((w) => ({ ...w, nodes: [{ name: 'secret-free node' }], connections: {} })), nextCursor: null });
}) as typeof fetch;
after(() => { globalThis.fetch = realFetch; });

async function setup() {
  const s = await seedScenario();
  tenants.push(s.tenantId);
  const conn = await query<N8nConnectionRow>(
    `INSERT INTO n8n_connections (tenant_id, name, n8n_base_url, n8n_api_key_encrypted) VALUES ($1, 'watch', 'https://n8n.watch.test', $2) RETURNING *`,
    [s.tenantId, encrypt('test-key')]);
  return { ...s, connection: conn.rows[0] };
}
const bot = `bot-${randomUUID().slice(0, 8)}`;
async function stored(tenantId: string) {
  return (await query<{ n8n_workflow_id: string; n8n_version_id: string | null }>(
    `SELECT n8n_workflow_id, n8n_version_id FROM workflows WHERE tenant_id=$1 ORDER BY n8n_workflow_id`, [tenantId])).rows;
}
async function alerts(tenantId: string) {
  return (await query<{ kind: string; subject_ref: string; count: number; detail: Record<string, unknown>; resolved_at: Date | null }>(
    `SELECT kind, subject_ref, count, detail, resolved_at FROM ops_alerts WHERE tenant_id=$1 ORDER BY first_at`, [tenantId])).rows;
}

test('runningVersion: the published version when n8n has publishing, else the saved one', () => {
  assert.equal(runningVersion({ versionId: 'saved', activeVersionId: 'live' }), 'live');
  assert.equal(runningVersion({ versionId: 'saved', activeVersionId: null }), 'saved');
  assert.equal(runningVersion({ versionId: null, activeVersionId: null }), null);
});

test('first sighting records without alerting; same version does nothing; one GET per sync, no other call', async () => {
  const s = await setup();
  listing = [{ id: bot, name: 'Bot', active: true, versionId: 'aaaaaaaa-1', activeVersionId: 'aaaaaaaa-1' }];
  n8nCalls.length = 0;
  assert.equal((await syncWorkflowsForConnection(s.connection)).ok, true);
  assert.deepEqual(await stored(s.tenantId), [{ n8n_workflow_id: bot, n8n_version_id: 'aaaaaaaa-1' }]);
  await syncWorkflowsForConnection(s.connection);
  assert.deepEqual(await alerts(s.tenantId), []);
  assert.deepEqual(n8nCalls, ['GET /api/v1/workflows', 'GET /api/v1/workflows']);
});

test('a new running version of an active bot (it answers conversations) opens one alert; a further change updates it', async () => {
  const s = await setup();
  listing = [{ id: bot, name: 'Bot', active: true, versionId: 'v1-saved', activeVersionId: 'v1-live-0000' }];
  await syncWorkflowsForConnection(s.connection);
  await query(`INSERT INTO conversations (tenant_id, n8n_workflow_id, conversation_ref) VALUES ($1,$2,'573000000001')`, [s.tenantId, bot]);
  const wfId = (await query<{ id: string; client_id: string }>(`SELECT id, client_id FROM workflows WHERE tenant_id=$1 AND n8n_workflow_id=$2`, [s.tenantId, bot])).rows[0];

  // A saved-but-unpublished draft does not change what runs: nothing.
  listing = [{ id: bot, name: 'Bot', active: true, versionId: 'v2-draft', activeVersionId: 'v1-live-0000' }];
  await syncWorkflowsForConnection(s.connection);
  assert.deepEqual(await alerts(s.tenantId), []);

  listing = [{ id: bot, name: 'Bot', active: true, versionId: 'v2-draft', activeVersionId: 'v2-live-1111' }];
  await syncWorkflowsForConnection(s.connection);
  let a = await alerts(s.tenantId);
  assert.equal(a.length, 1);
  assert.equal(a[0].kind, 'bot_workflow_changed');
  assert.equal(a[0].subject_ref, wfId.id);
  assert.deepEqual(a[0].detail, { n8n_workflow_id: bot, from_version: 'v1-live-', to_version: 'v2-live-' });
  const client = (await query<{ client_id: string }>(`SELECT client_id FROM ops_alerts WHERE tenant_id=$1`, [s.tenantId])).rows[0].client_id;
  assert.equal(client, wfId.client_id);

  listing = [{ id: bot, name: 'Bot', active: true, versionId: 'v3', activeVersionId: 'v3-live-2222' }];
  await syncWorkflowsForConnection(s.connection);
  a = await alerts(s.tenantId);
  assert.equal(a.length, 1, 'still one open alert for the workflow');
  assert.equal(a[0].count, 2);
  assert.deepEqual(a[0].detail, { n8n_workflow_id: bot, from_version: 'v2-live-', to_version: 'v3-live-' });
});

test('workflows that answer no conversations, and inactive bots, only record', async () => {
  const s = await setup();
  const handoff = `handoff-${randomUUID().slice(0, 8)}`;
  const sleeping = `sleep-${randomUUID().slice(0, 8)}`;
  listing = [
    { id: handoff, name: 'Handoff', active: true, versionId: 'h1' },
    { id: sleeping, name: 'Old bot', active: false, versionId: 's1' },
  ];
  await syncWorkflowsForConnection(s.connection);
  await query(`INSERT INTO conversations (tenant_id, n8n_workflow_id, conversation_ref) VALUES ($1,$2,'573000000002')`, [s.tenantId, sleeping]);
  listing = [
    { id: handoff, name: 'Handoff', active: true, versionId: 'h2' },
    { id: sleeping, name: 'Old bot', active: false, versionId: 's2' },
  ];
  await syncWorkflowsForConnection(s.connection);
  assert.deepEqual((await stored(s.tenantId)).map((r) => r.n8n_version_id).sort(), ['h2', 's2']);
  assert.deepEqual(await alerts(s.tenantId), []);
});

test('an n8n without version ids, or an unreadable store, changes nothing and never throws', async () => {
  const s = await setup();
  listing = [{ id: bot, name: 'Bot', active: true }];
  assert.equal((await syncWorkflowsForConnection(s.connection)).ok, true);
  assert.deepEqual(await stored(s.tenantId), [{ n8n_workflow_id: bot, n8n_version_id: null }]);
  // Another tenant's connection id: matches nothing, records nothing.
  assert.deepEqual(await recordWorkflowVersions(s.tenantId, randomUUID(), [{ n8nWorkflowId: bot, version: 'x' }]), { recorded: 0, changed: 0, alerted: 0 });
  // A malformed tenant id makes the query fail: logged, not thrown.
  assert.deepEqual(await recordWorkflowVersions('not-a-uuid', randomUUID(), [{ n8nWorkflowId: bot, version: 'x' }]), { recorded: 0, changed: 0, alerted: 0 });
});
