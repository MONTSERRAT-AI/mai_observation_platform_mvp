import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { resolve as resolvePath } from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, mock, test } from 'node:test';
import { cleanupTenant, closeDb, seedMember, seedScenario, seedWorkflow } from './fixtures.js';
import { query } from '../../src/db/client.js';
import { encrypt } from '../../src/crypto.js';
import { retireN8nCloud } from '../../src/connections/retireN8n.js';
import { listActiveConnections, getConnectionById } from '../../src/db/repositories/n8nConnections.js';
import { listExecutionDays } from '../../src/db/repositories/n8nExecutionsUsage.js';
import { issueToken, findActiveByHash, hashHandoffToken } from '../../src/db/repositories/handoffTokens.js';
import { syncWorkflowsForConnection } from '../../src/ingestion/syncWorkflows.js';
import { ingestExecutionsForConnection } from '../../src/ingestion/ingestExecutions.js';
import { cloudHost } from '../../src/n8n/cloudHost.js';
import { setDestinationPaused, sendTest } from '../../src/outbound/service.js';

let CURRENT: { id: string; email: string } | null = null;
mock.module('../../web/lib/session.ts', { namedExports: { getServerSession: async () => (CURRENT ? { user: { id: CURRENT.id, email: CURRENT.email }, session: {} } : null) } });
const reqFromWeb = createRequire(pathToFileURL(resolvePath(process.cwd(), 'web/lib/access.ts')));
const urlOf = (spec: string) => pathToFileURL(reqFromWeb.resolve(spec)).href;
mock.module(urlOf('next/navigation'), { namedExports: { redirect: () => { throw new Error('redirect'); }, notFound: () => { throw new Error('notFound'); } } });
mock.module(urlOf('next/headers'), { namedExports: { headers: async () => new Headers(), cookies: async () => ({ get: () => undefined, getAll: () => [] }) } });
mock.module(urlOf('next/cache'), { namedExports: { revalidatePath: () => {}, revalidateTag: () => {} } });
const asUser = (id: string) => { CURRENT = { id, email: `${id.slice(0, 8)}@test.local` }; };

const { retireConnectionAction, setConnectionActiveAction } = await import('../../web/lib/connectionActions.js');
const tenants: string[] = [];
after(async () => {
  for (const id of tenants) await cleanupTenant(id);
  await closeDb();
});
const base = 'https://synthetic-304.app.n8n.cloud';

async function setup() {
  const s = await seedScenario();
  tenants.push(s.tenantId);
  const actor = await seedMember(s.tenantId, { role: 'owner' });
  const wf = randomUUID();
  const { connectionId: id } = await seedWorkflow(s.tenantId, s.clientId, wf);
  await query('UPDATE n8n_connections SET n8n_base_url=$1,n8n_api_key_encrypted=$2 WHERE id=$3', [base, encrypt(randomUUID()), id]);
  const ctx = { tenantId: s.tenantId, clientId: s.clientId, actorUserId: actor };
  const destination = async (url: string, clientId = s.clientId) => (await query<{ id: string }>(
    `INSERT INTO outbound_destinations (tenant_id,client_id,name,url,secret_encrypted) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
    [s.tenantId, clientId, randomUUID(), url, encrypt(randomUUID())],
  )).rows[0].id;
  const dst = await destination(base + '/webhook/demo');
  const retire = () => retireN8nCloud(s.tenantId, actor, id);
  const state = async () => (await query(
    'SELECT n.is_active,d.status FROM n8n_connections n JOIN outbound_destinations d ON d.tenant_id=n.tenant_id WHERE n.id=$1 AND d.id=$2', [id,dst],
  )).rows[0];
  return { s, id, wf, ctx, dst, destination, retire, state };
}

test('solo la instancia Cloud exacta, sin confundir un dominio parecido ni una URL en parámetros', () => {
  assert.equal(cloudHost(base.toUpperCase() + ':443/path'), cloudHost(base));
  assert.equal(cloudHost(base + '.example.org'), null);
  assert.equal(cloudHost('https://otro.example/?target=' + base), null);
  assert.equal(cloudHost('https://shared.example.org/n8n'), null);
});

test('retiro por cuenta, idempotente, conserva ejecuciones y deja intactos los destinos ajenos', async () => {
  const a = await setup(), b = await setup();
  const { s, id, wf, dst, retire, state, ctx } = a;
  const other = await a.destination('https://other.example.org/?origin=' + base, s.otherClientId);
  await query(`INSERT INTO executions (tenant_id,n8n_connection_id,n8n_execution_id,n8n_workflow_id,status,mode,started_at,raw_data)
    VALUES ($1,$2,$3,$4,'success','webhook','2026-10-10T15:00:00Z','{}')`, [s.tenantId,id,randomUUID(),wf]);
  const period = { tenantId: s.tenantId, clientId: s.clientId, from: new Date('2026-10-01T00:00:00Z'), to: new Date('2026-11-01T00:00:00Z'), timeZone: 'America/Bogota' };
  const before = await listExecutionDays(period);
  assert.ok(before.length > 0);
  const token = await issueToken(s.tenantId, id, ['handoff']);
  const hash = hashHandoffToken(token.rawToken);
  assert.ok(await findActiveByHash(hash));
  assert.equal((await retireN8nCloud(b.s.tenantId, b.ctx.actorUserId, id)).ok, false);
  const old = (await getConnectionById(id))!;
  assert.deepEqual(await retire(), { ok: true, destinations: 1, webhooks: 0 });
  assert.deepEqual(await retire(), { ok: true, destinations: 0, webhooks: 0 });
  assert.deepEqual(await state(), { is_active: false, status: 'paused' });
  assert.deepEqual(await b.state(), { is_active: true, status: 'active' });
  assert.equal((await query('SELECT status FROM outbound_destinations WHERE id=$1', [other])).rows[0].status, 'active');
  assert.deepEqual(await listExecutionDays(period), before);
  assert.equal(await findActiveByHash(hash), null);
  assert.equal((await query('SELECT revoked_at FROM handoff_tokens WHERE id=$1', [token.row.id])).rows[0].revoked_at, null);
  assert.ok(!(await listActiveConnections()).some(r => r.id === id));
  assert.equal((await setDestinationPaused(ctx, dst, false)).ok, false);
  const original = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = async () => { requests++; throw new Error('unexpected request'); };
  try {
    const manual = await sendTest(ctx, dst, { event_type: 'appointment.created' });
    assert.ok(!manual.ok && manual.status === 409);
    await syncWorkflowsForConnection(old);
    await ingestExecutionsForConnection(old);
    assert.equal(requests, 0);
  } finally { globalThis.fetch = original; }
});

test('si dos conexiones comparten instancia, no se cambia ninguna', async () => {
  const a = await setup();
  await query(`INSERT INTO n8n_connections (tenant_id,name,n8n_base_url,n8n_api_key_encrypted)
     VALUES ($1,'otra',$2,'synthetic')`, [a.s.tenantId, base + '/']);
  assert.equal((await a.retire()).ok, false);
  assert.deepEqual(await a.state(), { is_active: true, status: 'active' });
});

test('una regla activa ajena a los recordatorios de MAI impide el retiro parcial', async () => {
  const a = await setup();
  await query(`INSERT INTO outbound_triggers (tenant_id,client_id,name,enabled,enabled_at,kind,event_type,filters,fields,destination_id)
      VALUES ($1,$2,'Demo',true,now(),'event','appointment.created','{}',$3,$4)`,
    [a.s.tenantId,a.s.clientId,['appointment.id'],a.dst]);
  assert.equal((await a.retire()).ok, false);
  assert.deepEqual(await a.state(), { is_active: true, status: 'active' });
});

test('la acción solo permite al operador de la cuenta y no acepta el antiguo botón para saltarse los controles', async () => {
  const a = await setup();
  const b = await setup();
  asUser(await seedMember(a.s.tenantId, { role: 'member', clientId: a.s.clientId }));
  await assert.rejects(retireConnectionAction(a.id), /Forbidden/);
  asUser(b.ctx.actorUserId);
  assert.equal((await retireConnectionAction(a.id)).ok, false);
  asUser(a.ctx.actorUserId);
  assert.equal((await setConnectionActiveAction({ id: a.id, isActive: false })).ok, false);
  assert.deepEqual(await a.state(), { is_active: true, status: 'active' });
  assert.equal((await retireConnectionAction(a.id)).ok, true);
  assert.deepEqual(await a.state(), { is_active: false, status: 'paused' });
  CURRENT = null;
});
