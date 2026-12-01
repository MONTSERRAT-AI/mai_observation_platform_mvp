import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { resolve as resolvePath } from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, mock, test } from 'node:test';
import { query } from '../../src/db/client.js';
import { getOrCreateConversation } from '../../src/db/repositories/handoff.js';
import {
  decodePipelineColumnCursor,
  encodePipelineColumnCursor,
  listPipelineColumn,
  readPipelinePage,
  type OpportunityStage,
  type PipelinePageFilters,
} from '../../src/db/repositories/pipeline.js';
import { cleanupTenant, closeDb, seedContact, seedMember, seedScenario, seedWorkflow } from './fixtures.js';

/**
 * pipeline-board-2 §1 — every board column loads on its own: first 20, then 20 more, keyset on the
 * column's existing order. These run the real SQL: no duplicates, no gaps (equal and µs-apart
 * timestamps included), the header total equals what the pages add up to, search/tab narrow both,
 * and the server action keeps the money rule (payments.view alone; a Setter sees amounts).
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
const asUser = (id: string) => { CURRENT = { id, email: `${id.slice(0, 8)}@test.local` }; };
const { loadPipelineColumnAction } = await import('../../web/lib/pipelineActions.js');

const tenants: string[] = [];
after(async () => { for (const t of tenants) await cleanupTenant(t); await closeDb(); });
type S = Awaited<ReturnType<typeof seedScenario>>;
async function fixture(): Promise<S> { const s = await seedScenario({ enableCrm: true }); tenants.push(s.tenantId); return s; }

async function opp(s: S, o: { stage?: OpportunityStage; status?: string; lead?: string; name?: string; reason?: string } = {}): Promise<{ id: string; contact: string }> {
  const contact = await seedContact(s.tenantId, s.clientId, { name: o.name ?? `Persona ${randomUUID().slice(0, 8)}` });
  const status = o.status ?? 'open';
  const r = await query<{ id: string }>(
    `INSERT INTO opportunities (tenant_id, client_id, contact_id, stage, status, lead_at, created_at, closed_at, lost_reason)
       VALUES ($1,$2,$3,$4,$5,$6::timestamptz,'2025-10-01T05:00:00Z', CASE WHEN $5 <> 'open' THEN now() END, CASE WHEN $5 = 'lost' THEN $7 END)
     RETURNING id`,
    [s.tenantId, s.clientId, contact, o.stage ?? 'lead', status, o.lead ?? '2025-11-05T15:00:00Z', o.reason ?? 'precio'],
  );
  return { id: r.rows[0].id, contact };
}

/** Walk a column to the end the way the board does, returning every id in order. */
async function walk(s: S, filters: PipelinePageFilters, stage: OpportunityStage, size = 20): Promise<{ ids: string[]; pages: number[] }> {
  const ids: string[] = [], pages: number[] = [];
  let cursor: string | null = null;
  for (let guard = 0; guard < 100; guard++) {
    const page: Awaited<ReturnType<typeof listPipelineColumn>> = await listPipelineColumn(s.tenantId, s.clientId, filters, stage, decodePipelineColumnCursor(cursor), size);
    ids.push(...page.rows.map((r) => r.id));
    pages.push(page.rows.length);
    if (!page.nextCursor) break;
    cursor = page.nextCursor;
  }
  return { ids, pages };
}

test('column pages: first 20 then 20 more; equal timestamps never skip or repeat; header total = rows', async () => {
  const s = await fixture();
  // 47 leads entering at the SAME microsecond (only the id breaks the tie), plus µs-apart neighbours.
  for (let i = 0; i < 47; i++) await opp(s, { lead: '2025-11-05T15:00:00.123456Z' });
  for (const us of ['123455', '123457', '123458', '123459', '123461', '123462']) await opp(s, { lead: `2025-11-05T15:00:00.${us}Z` });
  for (let i = 0; i < 3; i++) await opp(s, { stage: 'booked' });

  const { ids, pages } = await walk(s, {}, 'lead');
  assert.deepEqual(pages, [20, 20, 13], 'first 20, then 20 more, then the rest');
  assert.equal(ids.length, 53);
  assert.equal(new Set(ids).size, 53, 'no duplicates');

  const page = await readPipelinePage(s.tenantId, s.clientId, { pageSize: 100 });
  assert.equal(page.columns.lead, 53, 'header total = every row the column can load');
  assert.equal(page.columns.booked, 3);
  assert.deepEqual([page.columns.qualified, page.columns.attended, page.columns.paid], [0, 0, 0]);
  // Same order as the list view's order restricted to the column (the column's existing order).
  const listOrder = page.rows.filter((r) => r.stage === 'lead').map((r) => r.id);
  assert.deepEqual(ids, listOrder, 'keyset pages follow the existing order exactly — no gaps');
  // Header totals are part of the read, not of `summary` (local filters never change the snapshot).
  assert.equal('columns' in page.summary, false);
});

test('column order keeps "customer waiting" first; the attention tabs page oldest wait first', async () => {
  const s = await fixture();
  const wf = `cols-${randomUUID()}`;
  await seedWorkflow(s.tenantId, s.clientId, wf);
  const waiting: string[] = [];
  for (let i = 0; i < 25; i++) {
    const o = await opp(s, { lead: `2025-11-${String(1 + (i % 20)).padStart(2, '0')}T12:00:00Z` });
    if (i % 2 === 0) {
      const c = await getOrCreateConversation(s.tenantId, wf, `cols-${i}`);
      await query('UPDATE conversations SET contact_id = $1 WHERE id = $2', [o.contact, c.id]);
      await query('UPDATE opportunities SET conversation_id = $1 WHERE id = $2', [c.id, o.id]);
      // Every second one shares the same message instant — the id must break that tie too.
      await query(`INSERT INTO handoff_messages (tenant_id, conversation_id, sender, status, text, content_type, occurred_at, created_at)
                   VALUES ($1,$2,'user','received','¿Precio?','text',now(), $3::timestamptz)`, [s.tenantId, c.id, i % 4 === 0 ? '2025-11-20T10:00:00Z' : `2025-11-20T1${i % 10}:00:00Z`]);
      waiting.push(o.id);
    }
  }
  const all = await walk(s, {}, 'lead', 7);
  assert.equal(all.ids.length, 25);
  assert.equal(new Set(all.ids).size, 25);
  assert.deepEqual(new Set(all.ids.slice(0, waiting.length)), new Set(waiting), 'the customer-waiting sales come first');

  const reply = await walk(s, { tab: 'reply' }, 'lead', 4);
  const list = await readPipelinePage(s.tenantId, s.clientId, { tab: 'reply', pageSize: 100 });
  assert.equal(list.columns.lead, waiting.length);
  assert.deepEqual(reply.ids, list.rows.map((r) => r.id), 'Por responder: oldest wait first, same as the list');
});

test('search and tab narrow the header total and the rows together; a bad cursor is the first page', async () => {
  const s = await fixture();
  for (let i = 0; i < 4; i++) await opp(s, { stage: 'qualified', name: `Marta ${i}` });
  for (let i = 0; i < 6; i++) await opp(s, { stage: 'qualified', name: `Pedro ${i}` });
  await opp(s, { stage: 'qualified', status: 'lost', name: 'Marta perdida' });

  const searched = await readPipelinePage(s.tenantId, s.clientId, { search: 'marta' });
  assert.equal(searched.columns.qualified, 4, 'open tab: the lost Marta is not in this view');
  assert.equal((await walk(s, { search: 'marta' }, 'qualified')).ids.length, 4);
  const lost = await readPipelinePage(s.tenantId, s.clientId, { tab: 'lost', search: 'marta' });
  assert.equal(lost.columns.qualified, 1);
  assert.equal((await walk(s, { tab: 'lost', search: 'marta' }, 'qualified')).ids.length, 1);
  // A stage chip narrows the board to that column.
  const staged = await readPipelinePage(s.tenantId, s.clientId, { stage: 'booked' });
  assert.equal(staged.columns.qualified, 0);

  for (const bad of ['', 'nope', encodePipelineColumnCursor({ prio: 1, ts: "x'; DROP TABLE x;--", id: randomUUID() }), Buffer.from('[9,"2025-11-01 00:00:00+00","x"]').toString('base64url')]) {
    assert.equal(decodePipelineColumnCursor(bad), null, `rejects ${bad}`);
  }
  const first = await listPipelineColumn(s.tenantId, s.clientId, {}, 'qualified', decodePipelineColumnCursor('garbage'));
  assert.equal(first.rows.length, 10);
});

test('column action: pipeline.view gate, tenant scoped, and per-card amounts follow payments.view (Setter sees them)', async () => {
  const s = await fixture();
  const o = await opp(s, { stage: 'paid', status: 'won' });
  const appt = await query<{ id: string }>(
    `INSERT INTO appointments (tenant_id, client_id, site_id, staff_id, service_id, start_at, service_end_at, blocked_from, blocked_until,
        service_name_snapshot, duration_min_snapshot, price_snapshot, buffer_before_min_snapshot, buffer_after_min_snapshot,
        status, origin, created_by_type, contact_id, opportunity_id)
     VALUES ($1,$2,$3,$4,$5, now() - interval '2 days', now() - interval '47 hours', now() - interval '2 days', now() - interval '47 hours',
        'Corte', 60, '90000', 0, 0, 'completed', 'n8n', 'n8n', $6, $7) RETURNING id`,
    [s.tenantId, s.clientId, s.siteId, s.staffA, s.serviceHaircut, o.contact, o.id],
  );
  await query(`INSERT INTO payment_methods (tenant_id, client_id, key, label, sort_order) VALUES ($1,$2,'efectivo','Efectivo',0) ON CONFLICT DO NOTHING`, [s.tenantId, s.clientId]);
  await query(`INSERT INTO payments (tenant_id, client_id, appointment_id, method_key, total, recorded_by) VALUES ($1,$2,$3,'efectivo','90000','seed')`, [s.tenantId, s.clientId, appt.rows[0].id]);

  const setter = await seedMember(s.tenantId, { role: 'member', clientId: s.clientId, clientRole: 'setter' });
  asUser(setter);
  const r = await loadPipelineColumnAction(s.clientId, { tab: 'all' }, 'paid', null);
  assert.equal(r.ok, true);
  if (r.ok) {
    assert.equal(r.cards.length, 1);
    assert.equal(Number(r.cards[0].paidAmount), 90000, 'a Setter (payments.view, no analytics.view) still sees the amount');
    assert.equal(r.nextCursor, null);
  }
  // An unknown stage is refused; a scope full of junk is just "no filter".
  assert.equal((await loadPipelineColumnAction(s.clientId, {}, 'won', null)).ok, false);
  const junk = await loadPipelineColumnAction(s.clientId, { tab: 'drop', campaign: 'x', openedFrom: 'yesterday', q: 42 }, 'paid', 'garbage');
  assert.equal(junk.ok && junk.cards.length, 1);
  // Another client's member cannot read this client's column.
  const outsider = await seedMember(s.tenantId, { role: 'member', clientId: s.otherClientId, clientRole: 'owner' });
  asUser(outsider);
  assert.equal((await loadPipelineColumnAction(s.clientId, {}, 'paid', null)).ok, false);
  // Signed out → the app's sign-in redirect, like every other action.
  CURRENT = null;
  await assert.rejects(loadPipelineColumnAction(s.clientId, {}, 'paid', null), /redirect/);
});
