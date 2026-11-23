import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { query } from '../../src/db/client.js';
import { listPipelineColumn, readPipelinePage, type OpportunityStage } from '../../src/db/repositories/pipeline.js';
import { markOpportunityLost, onAppointmentStatusChanged } from '../../src/pipeline/engine.js';
import { cleanupTenant, closeDb, seedContact, seedScenario } from './fixtures.js';

/**
 * pipeline-board-2 §4 — «Perdidas» by stage: a lost sale sits in the column of the stage it was in
 * WHEN it was lost (its latest "→ lost" event), a no-show sits in Reservó, and the column headers
 * count lost sales per stage under the same period/origin/search and reason chip.
 */
const tenants: string[] = [];
after(async () => { for (const t of tenants) await cleanupTenant(t); await closeDb(); });
type S = Awaited<ReturnType<typeof seedScenario>>;
async function fixture(): Promise<S> { const s = await seedScenario({ enableCrm: true }); tenants.push(s.tenantId); return s; }

async function sale(s: S, stage: OpportunityStage, name = `Persona ${randomUUID().slice(0, 6)}`): Promise<{ id: string; contact: string }> {
  const contact = await seedContact(s.tenantId, s.clientId, { name });
  const r = await query<{ id: string }>(
    `INSERT INTO opportunities (tenant_id, client_id, contact_id, stage, status, lead_at, booked_at) VALUES ($1,$2,$3,$4,'open', now(), CASE WHEN $4 = 'booked' THEN now() END) RETURNING id`,
    [s.tenantId, s.clientId, contact, stage],
  );
  return { id: r.rows[0].id, contact };
}
const ids = async (s: S, stage: OpportunityStage, extra: Record<string, unknown> = {}) =>
  (await listPipelineColumn(s.tenantId, s.clientId, { tab: 'lost', ...extra }, stage)).rows.map((r) => r.id).sort();

test('a lost sale is placed in its PRE-LOSS stage, even when its stage field drifted afterwards', async () => {
  const s = await fixture();
  const actor = { kind: 'system' as const };
  // Lost at Calificado through the real engine (writes the "→ lost" event with to_stage = qualified)…
  const drifted = await sale(s, 'qualified');
  await markOpportunityLost(s.tenantId, s.clientId, drifted.id, 'precio', null, actor);
  // …then its stage field moved later (a legacy write / repair): the board must not follow it.
  await query(`UPDATE opportunities SET stage = 'lead' WHERE id = $1`, [drifted.id]);
  const plain = await sale(s, 'lead');
  await markOpportunityLost(s.tenantId, s.clientId, plain.id, 'no_respondio', null, actor);
  // A lost row with no event at all (old data) falls back to its stage field.
  const legacy = await sale(s, 'qualified');
  await query(`UPDATE opportunities SET status = 'lost', lost_reason = 'horario', closed_at = now() WHERE id = $1`, [legacy.id]);

  assert.deepEqual(await ids(s, 'qualified'), [drifted.id, legacy.id].sort());
  assert.deepEqual(await ids(s, 'lead'), [plain.id]);
  const page = await readPipelinePage(s.tenantId, s.clientId, { tab: 'lost' });
  assert.deepEqual(page.columns, { lead: 1, qualified: 2, booked: 0, attended: 0, paid: 0 });
  // The open view is untouched by any of this.
  assert.deepEqual((await readPipelinePage(s.tenantId, s.clientId, {})).columns, { lead: 0, qualified: 0, booked: 0, attended: 0, paid: 0 });
  // The stage chip in Perdidas uses the same placement.
  assert.equal((await readPipelinePage(s.tenantId, s.clientId, { tab: 'lost', stage: 'qualified' })).total, 2);
});

test('a no-show sits in Reservó; header counts follow the reason chip and the search', async () => {
  const s = await fixture();
  const booked = await sale(s, 'booked', 'Marta Inasistencia');
  const appt = await query<{ id: string }>(
    `INSERT INTO appointments (tenant_id, client_id, site_id, staff_id, service_id, start_at, service_end_at, blocked_from, blocked_until,
        service_name_snapshot, duration_min_snapshot, price_snapshot, buffer_before_min_snapshot, buffer_after_min_snapshot, status, origin, created_by_type, contact_id, opportunity_id)
     VALUES ($1,$2,$3,$4,$5, now() - interval '3 hours', now() - interval '2 hours', now() - interval '3 hours', now() - interval '2 hours',
        'Corte', 60, '60000', 0, 0, 'scheduled', 'n8n', 'n8n', $6, $7) RETURNING *`,
    [s.tenantId, s.clientId, s.siteId, s.staffA, s.serviceHaircut, booked.contact, booked.id],
  );
  await onAppointmentStatusChanged(appt.rows[0] as never, 'no_show', { kind: 'system' });
  assert.equal((await query<{ status: string }>(`SELECT status FROM opportunities WHERE id = $1`, [booked.id])).rows[0].status, 'lost');
  // A manual «No asistió» chosen on a sale whose stage field says Calificado still reads as a no-show → Reservó.
  const manual = await sale(s, 'qualified', 'Pedro Inasistencia');
  await markOpportunityLost(s.tenantId, s.clientId, manual.id, 'no_asistio', null, { kind: 'system' });
  const priced = await sale(s, 'lead', 'Marta Precio');
  await markOpportunityLost(s.tenantId, s.clientId, priced.id, 'precio', null, { kind: 'system' });

  assert.deepEqual(await ids(s, 'booked'), [booked.id, manual.id].sort());
  assert.deepEqual((await readPipelinePage(s.tenantId, s.clientId, { tab: 'lost' })).columns, { lead: 1, qualified: 0, booked: 2, attended: 0, paid: 0 });
  assert.deepEqual((await readPipelinePage(s.tenantId, s.clientId, { tab: 'lost', lossReason: 'precio' })).columns, { lead: 1, qualified: 0, booked: 0, attended: 0, paid: 0 });
  assert.deepEqual((await readPipelinePage(s.tenantId, s.clientId, { tab: 'lost', search: 'marta' })).columns, { lead: 1, qualified: 0, booked: 1, attended: 0, paid: 0 });
  assert.deepEqual(await ids(s, 'booked', { lossReason: 'no_asistio', search: 'pedro' }), [manual.id]);
  // The reason chips themselves keep counting the whole lost view, as before.
  assert.deepEqual((await readPipelinePage(s.tenantId, s.clientId, { tab: 'lost', search: 'marta' })).summary.losses, { precio: 1, horario: 0, no_respondio: 0, no_asistio: 2, otro: 0 });
});
