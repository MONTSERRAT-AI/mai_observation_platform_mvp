import { strict as assert } from 'node:assert';
import { createRequire } from 'node:module';
import { resolve as resolvePath } from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, mock, test } from 'node:test';
import { query, withTransaction } from '../../src/db/client.js';
import { emitOutboundEvent } from '../../src/outbound/emit.js';
import { runFanoutOnce } from '../../src/outbound/fanout.js';
import { runDispatchOnce } from '../../src/outbound/dispatch.js';
import { setOutboundNetworkForTests } from '../../src/outbound/service.js';
import type { TransportRequest, TransportResult } from '../../src/outbound/transport.js';
import { cleanupTenant, closeDb, seedMember, seedScenario } from './fixtures.js';

/**
 * HOOKS-2 API additions, through the real route handlers (same harness as outboundApi.test.ts):
 *   - delivery rows carry trigger_name / destination_name, kept after deletion; the list never
 *     returns the payload; the detail returns `body` = the exact bytes sent;
 *   - include_tests=only; the virtual status=retrying;
 *   - summary failed_24h;
 *   - the test send takes the unsaved trigger's `fields` and rejects a non-uuid trigger_id (422, not 500).
 */

let CURRENT: { id: string; email: string } | null = null;
mock.module('../../web/lib/session.ts', {
  namedExports: { getServerSession: async () => (CURRENT ? { user: { id: CURRENT.id, email: CURRENT.email }, session: {} } : null) },
});
const reqFromWeb = createRequire(pathToFileURL(resolvePath(process.cwd(), 'web/lib/access.ts')));
const urlOf = (spec: string) => pathToFileURL(reqFromWeb.resolve(spec)).href;
mock.module(urlOf('next/navigation'), { namedExports: { redirect: () => { throw new Error('redirect'); }, notFound: () => { throw new Error('notFound'); } } });
mock.module(urlOf('next/headers'), { namedExports: { headers: async () => new Headers(), cookies: async () => ({ get: () => undefined, getAll: () => [] }) } });
mock.module(urlOf('next/cache'), { namedExports: { revalidatePath: () => {}, revalidateTag: () => {} } });
const asUser = (id: string) => {
  CURRENT = { id, email: `${id.slice(0, 8)}@test.local` };
};

const R = {
  destinations: await import('../../web/app/api/outbound/[clientId]/destinations/route.ts'),
  destination: await import('../../web/app/api/outbound/[clientId]/destinations/[destinationId]/route.ts'),
  destinationAction: await import('../../web/app/api/outbound/[clientId]/destinations/[destinationId]/[action]/route.ts'),
  triggers: await import('../../web/app/api/outbound/[clientId]/triggers/route.ts'),
  trigger: await import('../../web/app/api/outbound/[clientId]/triggers/[triggerId]/route.ts'),
  triggerAction: await import('../../web/app/api/outbound/[clientId]/triggers/[triggerId]/[action]/route.ts'),
  deliveries: await import('../../web/app/api/outbound/[clientId]/deliveries/route.ts'),
  delivery: await import('../../web/app/api/outbound/[clientId]/deliveries/[deliveryId]/route.ts'),
  summary: await import('../../web/app/api/outbound/[clientId]/summary/route.ts'),
};

const sent: TransportRequest[] = [];
const respond: (r: TransportRequest) => TransportResult = () => ({ kind: 'response', status: 200, retryAfter: null, body: '{"external_id":"ok-1"}', latencyMs: 3 });
const lookup = async () => [{ address: '93.184.216.34', family: 4 }];
setOutboundNetworkForTests({ lookup, transport: async (r) => (sent.push(r), respond(r)) });
const workerDeps = () => ({ lookup, transport: async (r: TransportRequest) => (sent.push(r), respond(r)), now: () => new Date(), random: () => 0.5 });

const BASE = 'http://127.0.0.1:3000';
type Handler = (req: Request, ctx: { params: Promise<Record<string, string>> }) => Promise<Response>;
async function call(h: unknown, method: string, params: Record<string, string>, body?: unknown) {
  const headers: Record<string, string> = { 'sec-fetch-site': 'same-origin' };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const req = new Request(`${BASE}/api/outbound/${params.clientId}/x`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const res = await (h as Handler)(req, { params: Promise.resolve(params) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null, raw: text };
}
async function list(clientId: string, qs: string) {
  const res = await R.deliveries.GET(new Request(`${BASE}/api/outbound/${clientId}/deliveries?${qs}`), { params: Promise.resolve({ clientId }) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

const tenants: string[] = [];
after(async () => {
  setOutboundNetworkForTests(null);
  for (const t of tenants) await cleanupTenant(t);
  await closeDb();
});

/** A fresh client with one destination + one trigger, logged in as its agency owner. */
async function world(destName = 'n8n', trigName = 'Cita creada → n8n') {
  const t = await seedScenario();
  tenants.push(t.tenantId);
  asUser(await seedMember(t.tenantId, { role: 'owner' }));
  const C = { clientId: t.clientId };
  const d = await call(R.destinations.POST, 'POST', C, { name: destName, url: 'https://n8n.example.com/webhook/mai' });
  assert.equal(d.status, 201);
  const trg = await call(R.triggers.POST, 'POST', C, { name: trigName, event_type: 'appointment.created', destination_id: d.body.destination.id, fields: ['appointment.id'] });
  assert.equal(trg.status, 201);
  const emit = async (n: number) => {
    for (let i = 0; i < n; i++) {
      await withTransaction((c) => emitOutboundEvent(c, { tenantId: t.tenantId, clientId: t.clientId, type: 'appointment.created', entityType: 'appointment', entityId: `e${Math.random()}`, snapshot: { 'appointment.id': `a${i}` }, source: 'bot', isTestData: false }));
    }
    await runFanoutOnce({ tenantId: t.tenantId });
  };
  return { t, C, destId: d.body.destination.id as string, trigId: trg.body.id as string, emit };
}

test('delivery rows carry trigger_name / destination_name (kept after deletion); list has no payload; detail body = exact bytes sent', async () => {
  const w = await world('Mi n8n', 'Citas nuevas');
  await w.emit(1);
  sent.length = 0;
  await runDispatchOnce(workerDeps(), { tenantId: w.t.tenantId });
  assert.equal(sent.length, 1);

  const l = await list(w.t.clientId, '');
  assert.equal(l.status, 200);
  assert.equal(l.body.deliveries.length, 1);
  const row = l.body.deliveries[0];
  assert.equal(row.trigger_name, 'Citas nuevas');
  assert.equal(row.destination_name, 'Mi n8n');
  assert.ok(!('payload' in row), 'the list never returns the payload');
  assert.ok(!('body' in row));

  const det = await call(R.delivery.GET, 'GET', { ...w.C, deliveryId: row.id });
  assert.equal(det.status, 200);
  assert.equal(det.body.trigger_name, 'Citas nuevas');
  assert.equal(det.body.destination_name, 'Mi n8n');
  assert.equal(det.body.body, sent[0].body, 'body is byte-for-byte what was sent (and signed)');
  assert.deepEqual(JSON.parse(det.body.body), det.body.payload);

  // Disable + delete the trigger, then delete the destination: the log keeps both names.
  assert.equal((await call(R.triggerAction.POST, 'POST', { ...w.C, triggerId: w.trigId, action: 'disable' })).status, 200);
  assert.ok([200, 204].includes((await call(R.trigger.DELETE, 'DELETE', { ...w.C, triggerId: w.trigId })).status));
  assert.ok([200, 204].includes((await call(R.destination.DELETE, 'DELETE', { ...w.C, destinationId: w.destId })).status));
  const l2 = await list(w.t.clientId, '');
  assert.equal(l2.body.deliveries[0].trigger_name, 'Citas nuevas');
  assert.equal(l2.body.deliveries[0].destination_name, 'Mi n8n');
  const det2 = await call(R.delivery.GET, 'GET', { ...w.C, deliveryId: row.id });
  assert.equal(det2.body.trigger_name, 'Citas nuevas');
  assert.equal(det2.body.destination_name, 'Mi n8n');

  // Purged payload → body null.
  await query(`UPDATE outbound_deliveries SET payload = NULL, payload_purged_at = now() WHERE client_id = $1`, [w.t.clientId]);
  const det3 = await call(R.delivery.GET, 'GET', { ...w.C, deliveryId: row.id });
  assert.equal(det3.body.payload, null);
  assert.equal(det3.body.body, null);
});

test('include_tests: absent = real only, 1 = real + tests, only = tests only; a test without trigger has trigger_name null', async () => {
  const w = await world();
  await w.emit(1);
  await runDispatchOnce(workerDeps(), { tenantId: w.t.tenantId });
  const tst = await call(R.destinationAction.POST, 'POST', { ...w.C, destinationId: w.destId, action: 'test' }, { event_type: 'appointment.created' });
  assert.equal(tst.status, 200);
  assert.equal(tst.body.trigger_name, null);
  assert.equal(tst.body.destination_name, 'n8n');

  const real = await list(w.t.clientId, '');
  assert.deepEqual(real.body.deliveries.map((x: { is_test: boolean }) => x.is_test), [false]);
  const both = await list(w.t.clientId, 'include_tests=1');
  assert.deepEqual(both.body.deliveries.map((x: { is_test: boolean }) => x.is_test).sort(), [false, true]);
  const only = await list(w.t.clientId, 'include_tests=only');
  assert.deepEqual(only.body.deliveries.map((x: { is_test: boolean }) => x.is_test), [true]);
  assert.equal(only.body.deliveries[0].id, tst.body.id);
});

test('status=retrying = pending after ≥ 1 attempt or sending on a 2nd+ attempt; other unknown statuses still 400', async () => {
  const w = await world();
  await w.emit(5);
  const ids = (await query<{ id: string }>(`SELECT id FROM outbound_deliveries WHERE client_id = $1 ORDER BY id`, [w.t.clientId])).rows.map((r) => r.id);
  assert.equal(ids.length, 5);
  const set = (id: string, status: string, attempts: number) =>
    query(`UPDATE outbound_deliveries SET status = $2, attempt_count = $3, next_attempt_at = now() + interval '1 hour' WHERE id = $1`, [id, status, attempts]);
  await set(ids[0], 'pending', 0); // first attempt not made yet: not retrying
  await set(ids[1], 'pending', 2); // waiting for a retry
  await set(ids[2], 'sending', 2); // a retry in flight: retrying
  await set(ids[3], 'failed', 3);
  await set(ids[4], 'sending', 1); // first attempt in flight (the claim sets sending + attempt 1): not retrying

  const r = await list(w.t.clientId, 'status=retrying');
  assert.equal(r.status, 200);
  const got = r.body.deliveries.map((x: { id: string }) => x.id).sort();
  const want = [ids[1], ids[2]].map((id) => `dlv_${id.replace(/-/g, '')}`).sort();
  assert.deepEqual(got, want);
  // Combines with other filters.
  assert.equal((await list(w.t.clientId, `status=retrying&trigger_id=${w.trigId}`)).body.deliveries.length, 2);
  // Real statuses unchanged.
  assert.equal((await list(w.t.clientId, 'status=pending')).body.deliveries.length, 2);
  const bad = await list(w.t.clientId, 'status=reintentando');
  assert.equal(bad.status, 400);
  assert.equal(bad.body.error, 'Estado no válido.');
});

test('summary failed_24h: real failed/expired or waiting-for-retry, last 24 h only; tests excluded', async () => {
  const w = await world();
  await w.emit(9);
  const ids = (await query<{ id: string }>(`SELECT id FROM outbound_deliveries WHERE client_id = $1 ORDER BY id`, [w.t.clientId])).rows.map((r) => r.id);
  assert.equal(ids.length, 9);
  const set = (id: string, status: string, attempts: number, ageHours = 0) =>
    query(`UPDATE outbound_deliveries SET status = $2, attempt_count = $3, next_attempt_at = now() + interval '1 hour', created_at = now() - ($4::int * interval '1 hour') WHERE id = $1`, [id, status, attempts, ageHours]);
  await set(ids[0], 'failed', 6); // counts
  await set(ids[1], 'expired', 4); // counts
  await set(ids[2], 'pending', 1); // waiting for a retry: counts
  await set(ids[3], 'pending', 0); // not yet attempted: no
  await set(ids[4], 'succeeded', 1); // no
  await set(ids[5], 'failed', 6, 30); // older than 24 h: no
  await set(ids[6], 'cancelled', 0); // no
  await set(ids[7], 'sending', 1); // first attempt in flight: no
  await set(ids[8], 'sending', 2); // a retry in flight: counts
  // A failing test does not count.
  await query(
    `INSERT INTO outbound_deliveries (tenant_id, client_id, trigger_id, destination_id, status, attempt_count, is_test) VALUES ($1, $2, $3, $4, 'failed', 1, true)`,
    [w.t.tenantId, w.t.clientId, w.trigId, w.destId],
  );
  const sum = await call(R.summary.GET, 'GET', w.C);
  assert.equal(sum.status, 200);
  const ts = sum.body.triggers.find((x: { id: string }) => x.id === w.trigId);
  const ds = sum.body.destinations.find((x: { id: string }) => x.id === w.destId);
  assert.equal(ts.failed_24h, 4);
  assert.equal(ds.failed_24h, 4);
  assert.equal(ts.failed_7d, 3, 'unchanged: failed/expired in 7 days, real only');
});

test('test send: fields with event_type match the preview selection; bad fields 422; non-uuid trigger_id 422 (not 500)', async () => {
  const w = await world();
  const P = { ...w.C, destinationId: w.destId, action: 'test' };
  const age = () => query(`UPDATE outbound_deliveries SET created_at = now() - interval '1 minute' WHERE destination_id = $1 AND is_test`, [w.destId]);

  sent.length = 0;
  const ok = await call(R.destinationAction.POST, 'POST', P, { event_type: 'appointment.created', fields: ['appointment.id', 'appointment.id'] });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.status, 'succeeded');
  const body = JSON.parse(sent[0].body);
  assert.deepEqual(Object.keys(body.data), ['appointment']);
  assert.deepEqual(Object.keys(body.data.appointment), ['id']);

  // Default (no fields) = the event's default fields: more than just the id.
  await age();
  sent.length = 0;
  assert.equal((await call(R.destinationAction.POST, 'POST', P, { event_type: 'appointment.created' })).status, 200);
  assert.ok(Object.keys(JSON.parse(sent[0].body).data.appointment).length > 1);

  await age();
  const unknown = await call(R.destinationAction.POST, 'POST', P, { event_type: 'appointment.created', fields: ['nope.field'] });
  assert.equal(unknown.status, 422);
  assert.match(unknown.body.error, /^Dato desconocido para este evento/);
  const empty = await call(R.destinationAction.POST, 'POST', P, { event_type: 'appointment.created', fields: [] });
  assert.equal(empty.status, 422);
  assert.equal(empty.body.error, 'Elige al menos un dato para enviar.');

  for (const trigger_id of ['nope', '1234', null, 42]) {
    const r = await call(R.destinationAction.POST, 'POST', P, { trigger_id });
    assert.equal(r.status, 422, `trigger_id ${JSON.stringify(trigger_id)}`);
    assert.equal(r.body.error, 'Disparador no válido.');
  }
  // A well-formed but unknown uuid is still 404.
  assert.equal((await call(R.destinationAction.POST, 'POST', P, { trigger_id: '00000000-0000-4000-8000-000000000000' })).status, 404);
});
