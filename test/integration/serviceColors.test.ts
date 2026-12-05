import { randomUUID } from 'node:crypto';
import { strict as assert } from 'node:assert';
import { after, test } from 'node:test';
import { query, withTransaction } from '../../src/db/client.js';
import { createService, createServiceWithSites, listServicesForSite, updateService } from '../../src/db/repositories/scheduling/services.js';
import { colorForFamily, nextServiceColor } from '../../src/scheduling/serviceColors.js';
import { down, up } from '../../migrations/1851200000000_service-colors.js';
import { cleanupTenant, closeDb, seedScenario } from './fixtures.js';

/**
 * fase-2 A — migration 1851200000000 (services.color) against PostgreSQL: a new service gets the
 * next colour none of the client's ACTIVE services wears, a chosen colour is kept, the CHECK
 * refuses anything outside the palette, the column reaches the Agenda's read, and the backfill
 * gives a service that already had a colour (a stored family) that colour as its starting value.
 */
const tenants: string[] = [];
after(async () => {
  for (const t of tenants) await cleanupTenant(t);
  await closeDb();
});

const usedColors = async (tenantId: string, clientId: string) =>
  (await query<{ color: string | null; category: string | null }>(`SELECT color, category FROM services WHERE tenant_id = $1 AND client_id = $2 AND active = true`, [tenantId, clientId])).rows.map(
    (r) => r.color ?? (r.category ? colorForFamily(r.category) : null),
  );

test('a new service gets the next unused colour; a chosen one is kept; the CHECK holds', async () => {
  const s = await seedScenario({ enableScheduling: true });
  tenants.push(s.tenantId);
  const tag = randomUUID().slice(0, 6);

  const expected1 = nextServiceColor(await usedColors(s.tenantId, s.clientId));
  const a = await createServiceWithSites({ tenantId: s.tenantId, clientId: s.clientId, name: `Corte ${tag}`, durationMin: 30 }, [s.siteId]);
  assert.equal(a.color, expected1, 'the first free colour in palette order');

  const expected2 = nextServiceColor(await usedColors(s.tenantId, s.clientId));
  assert.notEqual(expected2, expected1);
  const b = await createService({ tenantId: s.tenantId, clientId: s.clientId, name: `Barba ${tag}`, durationMin: 20 });
  assert.equal(b.color, expected2, 'the next one skips the colour just taken');

  const c = await createService({ tenantId: s.tenantId, clientId: s.clientId, name: `Color ${tag}`, durationMin: 60, color: 'plum' });
  assert.equal(c.color, 'plum', 'a chosen colour is stored as chosen');

  // An archived service frees its colour for the next one.
  await query(`UPDATE services SET active = false WHERE id = $1`, [a.id]);
  assert.equal(nextServiceColor(await usedColors(s.tenantId, s.clientId)), expected1, 'its colour is the next one again');

  const moved = await updateService(s.tenantId, s.clientId, b.id, { color: 'teal' });
  assert.equal(moved?.color, 'teal');
  const cleared = await updateService(s.tenantId, s.clientId, b.id, { color: null });
  assert.equal(cleared?.color, null, 'null = back to the family colour');
  await assert.rejects(() => updateService(s.tenantId, s.clientId, b.id, { color: '#ff0000' as never }), /services_color_valid/, 'no free colours');

  const atSite = await listServicesForSite(s.tenantId, s.siteId);
  assert.ok(atSite.every((x) => 'color' in x), 'the Agenda read projects the colour');
});

test('the backfill keeps the colour a service already had (its family); uncategorised stay NULL', async () => {
  const s = await seedScenario({ enableScheduling: true });
  tenants.push(s.tenantId);
  const ROLLBACK = new Error('rollback');
  await withTransaction(async (tx) => {
    const pgm = { sql: (sql: string) => tx.query(sql) } as unknown as Parameters<typeof up>[0];
    await down(pgm);
    const ids: Record<string, string> = {};
    for (const [name, category] of [['Corte', 'cut'], ['Barba', 'grooming'], ['Mechas', 'color'], ['Keratina', 'feature'], ['Lavado', null]] as const) {
      const r = await tx.query<{ id: string }>(
        `INSERT INTO services (tenant_id, client_id, name, duration_min, category) VALUES ($1, $2, $3, 30, $4) RETURNING id`,
        [s.tenantId, s.clientId, `${name} ${randomUUID().slice(0, 6)}`, category],
      );
      ids[name] = r.rows[0].id;
    }
    await up(pgm);
    const got = await tx.query<{ id: string; color: string | null }>(`SELECT id, color FROM services WHERE id = ANY($1::uuid[])`, [Object.values(ids)]);
    const by = new Map(got.rows.map((r) => [r.id, r.color]));
    assert.equal(by.get(ids.Corte), 'blue');
    assert.equal(by.get(ids.Barba), 'orange');
    assert.equal(by.get(ids.Mechas), 'violet');
    assert.equal(by.get(ids.Keratina), 'green');
    assert.equal(by.get(ids.Lavado), null, 'no catalogue decision for an uncategorised service');
    throw ROLLBACK; // the down/up and the rows never leave this transaction
  }).catch((err) => {
    if (err !== ROLLBACK) throw err;
  });
  const still = await query(`SELECT 1 FROM information_schema.columns WHERE table_name = 'services' AND column_name = 'color'`);
  assert.equal(still.rowCount, 1, 'the real column is untouched (the down/up ran inside a rolled-back transaction)');
});
