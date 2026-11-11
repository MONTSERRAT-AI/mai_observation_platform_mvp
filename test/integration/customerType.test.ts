import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { query } from '../../src/db/client.js';
import { cleanupTenant, closeDb, seedContact, seedScenario } from './fixtures.js';
import { recomputeCustomerType } from '../../src/db/repositories/contacts.js';
import { mergeContacts } from '../../src/db/repositories/contactIdentities.js';
import { pipelineOnAppointmentStatusChanged } from '../../src/pipeline/hooks.js';
import type { AppointmentRow } from '../../src/db/repositories/scheduling/appointments.js';

/** PHASE 1 §7 (G-01) — the DERIVED "Tipo de cliente": 0 visits → sin_visitas, 1 → cliente,
 *  2+ → recurrente, visits but none in 60 days → inactivo. Maintained on completion + merge. */
const tenants: string[] = [];
after(async () => { for (const t of tenants) await cleanupTenant(t); await closeDb(); });
const one = async <T>(sql: string, p: unknown[]): Promise<T> => (await query<T>(sql, p)).rows[0];

let slot = 0;
async function completedAppt(s: { tenantId: string; clientId: string; siteId: string; staffA: string; serviceHaircut: string }, contactId: string, startAgoDays: number, status = 'completed'): Promise<AppointmentRow> {
  slot++;
  return one<AppointmentRow>(
    `INSERT INTO appointments (tenant_id, client_id, site_id, staff_id, service_id,
        start_at, service_end_at, blocked_from, blocked_until, service_name_snapshot, duration_min_snapshot,
        price_snapshot, buffer_before_min_snapshot, buffer_after_min_snapshot, status, origin, created_by_type, contact_id)
     VALUES ($1,$2,$3,$4,$5,
        now() - make_interval(days => $6::int), now() - make_interval(days => $6::int) + interval '60 min',
        now() - make_interval(days => $6::int), now() - make_interval(days => $6::int) + interval '60 min',
        'Haircut', 60, '50000', 0, 0, $7, 'public', 'public', $8) RETURNING *`,
    [s.tenantId, s.clientId, s.siteId, s.staffA, s.serviceHaircut, startAgoDays, status, contactId],
  );
}
const typeOf = async (contactId: string) => (await one<{ customer_type: string }>(`SELECT customer_type FROM contacts WHERE id=$1`, [contactId])).customer_type;

test('§7: customer_type derives sin_visitas / cliente / recurrente / inactivo from completed visits', async () => {
  const s = await seedScenario({ enableCrm: true });
  tenants.push(s.tenantId);
  const c = await seedContact(s.tenantId, s.clientId, { name: 'C', channelUserId: `wa:${randomUUID().slice(0, 8)}` });

  await recomputeCustomerType({ tenantId: s.tenantId, clientId: s.clientId, contactId: c });
  assert.equal(await typeOf(c), 'sin_visitas', 'no completed appointment');

  await completedAppt(s, c, 5); // one recent completed visit
  await recomputeCustomerType({ tenantId: s.tenantId, clientId: s.clientId, contactId: c });
  assert.equal(await typeOf(c), 'cliente', '1 completed → cliente');

  await completedAppt(s, c, 3); // a second recent visit
  await recomputeCustomerType({ tenantId: s.tenantId, clientId: s.clientId, contactId: c });
  assert.equal(await typeOf(c), 'recurrente', '2+ completed → recurrente');

  // A contact whose only visits are all older than 60 days → inactivo (wins over the count).
  const old = await seedContact(s.tenantId, s.clientId, { name: 'Old', channelUserId: `wa:${randomUUID().slice(0, 8)}` });
  await completedAppt(s, old, 90);
  await completedAppt(s, old, 100);
  await recomputeCustomerType({ tenantId: s.tenantId, clientId: s.clientId, contactId: old });
  assert.equal(await typeOf(old), 'inactivo', 'visits but none in 60 days → inactivo');

  // A no-show never counts as a visit.
  const ns = await seedContact(s.tenantId, s.clientId, { name: 'NS', channelUserId: `wa:${randomUUID().slice(0, 8)}` });
  await completedAppt(s, ns, 2, 'no_show');
  await recomputeCustomerType({ tenantId: s.tenantId, clientId: s.clientId, contactId: ns });
  assert.equal(await typeOf(ns), 'sin_visitas', 'a no-show is not a visit');
});

test('§7: completing an appointment maintains the type live (fail-safe hook)', async () => {
  const s = await seedScenario({ enableCrm: true });
  tenants.push(s.tenantId);
  const c = await seedContact(s.tenantId, s.clientId, { name: 'Live', channelUserId: `wa:${randomUUID().slice(0, 8)}` });
  const appt = await completedAppt(s, c, 1); // row created as completed
  await pipelineOnAppointmentStatusChanged(appt, 'completed', 'n8n', null);
  assert.equal(await typeOf(c), 'cliente', 'the completion hook recomputed the type');
});

test('§7: a merge recomputes the survivor from the absorbed visits', async () => {
  const s = await seedScenario({ enableCrm: true });
  tenants.push(s.tenantId);
  const keep = await seedContact(s.tenantId, s.clientId, { name: 'Keep', channelUserId: `wa:${randomUUID().slice(0, 8)}` });
  const drop = await seedContact(s.tenantId, s.clientId, { name: 'Drop', channelUserId: `wa:${randomUUID().slice(0, 8)}` });
  await completedAppt(s, keep, 5);
  await completedAppt(s, drop, 3);
  await recomputeCustomerType({ tenantId: s.tenantId, clientId: s.clientId });
  assert.equal(await typeOf(keep), 'cliente');
  assert.equal(await typeOf(drop), 'cliente');
  const res = await mergeContacts(s.tenantId, s.clientId, keep, drop, null);
  assert.equal(res.ok, true);
  assert.equal(await typeOf(keep), 'recurrente', 'survivor now has both visits → recurrente');
});
