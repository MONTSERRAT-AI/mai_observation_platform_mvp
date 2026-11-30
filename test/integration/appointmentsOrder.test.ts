import { strict as assert } from 'node:assert';
import { after, test } from 'node:test';
import { query } from '../../src/db/client.js';
import { zonedPartsToUtc } from '../../src/scheduling/timezone.js';
import { createAppointment } from '../../src/scheduling/booking.js';
import { listAppointments } from '../../src/db/repositories/scheduling/appointments.js';
import { cleanupTenant, closeDb, seedScenario } from './fixtures.js';

/**
 * listAppointments orders by start_at, then by id. Several artists often start at the same
 * minute; without the id tiebreaker Postgres may return those ties in any order, and that order
 * changed when a join changed the plan (saas-2.1 staging check). With it, the same data always
 * comes back in the same order, and a LIMIT that cuts through a tie keeps the same rows.
 */
const TZ = 'America/Bogota';
// Fixed past dates with an injected booking clock: never compared to the real wall clock.
const NOW0 = zonedPartsToUtc(2025, 8, 1, 0, 0, TZ);
const SLOT = zonedPartsToUtc(2025, 8, 6, 10, 0, TZ); // Wed, inside the 9–18 opening hours
const TIES = 8;

const tenants: string[] = [];
after(async () => {
  for (const t of tenants) await cleanupTenant(t);
  await closeDb();
});

test('appointments that start at the same instant come back ordered by id, also under LIMIT', async () => {
  const s = await seedScenario({ enableScheduling: true, enableCrm: true });
  tenants.push(s.tenantId);

  // TIES artists who can all do a haircut, each booked at the same instant.
  const staff = [s.staffA, s.staffB];
  for (let i = staff.length; i < TIES; i++) {
    const r = await query<{ id: string }>(
      `INSERT INTO staff (tenant_id, site_id, name, working_hours) VALUES ($1, $2, $3, '{}'::jsonb) RETURNING id`,
      [s.tenantId, s.siteId, `Artista ${i}`],
    );
    await query(`INSERT INTO staff_services (tenant_id, staff_id, service_id) VALUES ($1, $2, $3)`, [s.tenantId, r.rows[0].id, s.serviceHaircut]);
    staff.push(r.rows[0].id);
  }
  const ids: string[] = [];
  for (const [i, staffId] of staff.entries()) {
    const phone = `+5730000001${String(i).padStart(2, '0')}`;
    const r = await createAppointment({
      tenantId: s.tenantId, siteId: s.siteId, serviceId: s.serviceHaircut, staffId,
      startAt: SLOT, channel: 'whatsapp', channelUserId: phone, customerName: 'Cliente', customerPhone: phone,
      origin: 'n8n', createdByType: 'n8n', scopeClientId: s.clientId, idempotencyKey: null, now: NOW0,
    });
    assert.ok(r.ok, `booking ${i} ok`);
    if (r.ok) ids.push(r.value.id);
  }
  const byId = [...ids].sort();
  assert.notDeepEqual(ids, byId, 'fixture: booking order differs from id order, so the test can fail');

  const all = await listAppointments(s.tenantId, { clientId: s.clientId });
  assert.deepEqual(all.map((a) => a.id), byId, 'ties ordered by id');

  const firstThree = await listAppointments(s.tenantId, { clientId: s.clientId, limit: 3 });
  assert.deepEqual(firstThree.map((a) => a.id), byId.slice(0, 3), 'a LIMIT through a tie keeps the lowest ids');
});
