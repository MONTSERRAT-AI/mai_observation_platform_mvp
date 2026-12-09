import { strict as assert } from 'node:assert';
import { after, test } from 'node:test';
import { query } from '../../src/db/client.js';
import { closeDb } from './fixtures.js';

/**
 * saas-2.9 — the cascade half of the replay protection (the statement half is
 * test/unit/executionsProtection.test.ts). Against the migrated schema: the ONLY tables whose row
 * deletion cascades into `executions` are tenants and n8n_connections — exactly the parents the
 * unit guard watches. A new foreign key that cascades into executions from anywhere else (clients,
 * workflows, …) would let an ordinary delete wipe replay turns without any DELETE FROM executions,
 * so it fails here first. No trigger may delete from or rewrite executions either.
 */

after(closeDb);

test('only tenants and n8n_connections cascade into executions', async () => {
  const r = await query<{ ancestor: string }>(`
    WITH RECURSIVE up(tbl, depth) AS (
      SELECT 'executions'::regclass, 0
      UNION
      SELECT c.confrelid::regclass, u.depth + 1
        FROM pg_constraint c JOIN up u ON c.conrelid = u.tbl
       WHERE c.contype = 'f' AND c.confdeltype = 'c' AND u.depth < 10)
    SELECT DISTINCT tbl::text AS ancestor FROM up WHERE depth > 0 ORDER BY 1`);
  assert.deepEqual(r.rows.map((x) => x.ancestor), ['n8n_connections', 'tenants']);
});

test('executions keeps exactly its two foreign keys, and no trigger on it', async () => {
  const fks = await query<{ conname: string; target: string; action: string }>(
    `SELECT conname, confrelid::regclass::text AS target, confdeltype::text AS action
       FROM pg_constraint WHERE conrelid = 'executions'::regclass AND contype = 'f' ORDER BY conname`,
  );
  assert.deepEqual(fks.rows, [
    { conname: 'executions_n8n_connection_id_fkey', target: 'n8n_connections', action: 'c' },
    { conname: 'executions_tenant_id_fkey', target: 'tenants', action: 'c' },
  ]);
  const triggers = await query(`SELECT tgname FROM pg_trigger WHERE tgrelid = 'executions'::regclass AND NOT tgisinternal`);
  assert.equal(triggers.rowCount, 0);
  // The tool calls live in raw_data: the column must stay.
  const col = await query(`SELECT 1 FROM information_schema.columns WHERE table_name = 'executions' AND column_name = 'raw_data' AND data_type = 'jsonb'`);
  assert.equal(col.rowCount, 1);
});
