import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { pool, query } from '../../src/db/client.js';
import { getContactCardById, listIdentitiesForContact } from '../../src/db/repositories/contactIdentities.js';
import { cleanupTenant, closeDb, seedScenario } from './fixtures.js';

/**
 * saas-3.2 (debt from 3.1) — a contact's identities are ordered by created_at, then by id. Identities
 * written in ONE transaction (a first CRM upsert writes phone + email) share created_at; without the
 * id tiebreaker Postgres may return them in any order. Same approach as #127 (appointments).
 * The ids are handed out so that insertion order is the REVERSE of id order: without the tiebreaker
 * Postgres returns the physical (insertion) order and the test fails.
 */

const tenants: string[] = [];
after(async () => {
  for (const t of tenants) await cleanupTenant(t);
  await closeDb();
});

const TIES = 8;

async function seedTiedIdentities() {
  const s = await seedScenario({ enableCrm: true });
  tenants.push(s.tenantId);
  const contactId = (await query<{ id: string }>(
    `INSERT INTO contacts (tenant_id, client_id, channel, channel_user_id, name) VALUES ($1, $2, 'whatsapp', $3, 'Cliente') RETURNING id`,
    [s.tenantId, s.clientId, randomUUID()],
  )).rows[0].id;
  const ids = Array.from({ length: TIES }, () => randomUUID()).sort();
  const client = await pool.connect();
  try {
    await client.query('BEGIN'); // one transaction → one now() → every created_at ties
    for (const [i, id] of [...ids].reverse().entries()) {
      await client.query(
        `INSERT INTO contact_identities (id, tenant_id, client_id, contact_id, kind, value) VALUES ($1, $2, $3, $4, 'phone', $5)`,
        [id, s.tenantId, s.clientId, contactId, `+5730000002${String(i).padStart(2, '0')}`],
      );
    }
    await client.query('COMMIT');
  } finally {
    client.release();
  }
  const valueOf = new Map((await query<{ id: string; value: string }>(`SELECT id, value FROM contact_identities WHERE contact_id = $1`, [contactId])).rows.map((r) => [r.id, r.value]));
  const tied = await query<{ n: string }>(`SELECT count(DISTINCT created_at) AS n FROM contact_identities WHERE contact_id = $1`, [contactId]);
  assert.equal(tied.rows[0].n, '1', 'fixture: every identity has the same created_at');
  return { s, contactId, ids, valueOf };
}

test('identities tied on created_at come back ordered by id', async () => {
  const { s, contactId, ids } = await seedTiedIdentities();
  const got = await listIdentitiesForContact(s.tenantId, s.clientId, contactId);
  assert.deepEqual(got.map((r) => r.id), ids, 'ties ordered by id, not by insertion');
});

test("the contact card's main identity among tied phones is the lowest id", async () => {
  const { s, contactId, ids, valueOf } = await seedTiedIdentities();
  const card = await getContactCardById(s.tenantId, s.clientId, contactId);
  assert.equal(card?.primary_identity, valueOf.get(ids[0]), 'the lowest id wins the tie');
});
