/**
 * PHASE 1 §7 (G-01) — backfill / recompute the derived "Tipo de cliente" (customer_type),
 * DRY-RUN BY DEFAULT. Migration 1833 already populates it on deploy; this script re-derives it
 * on demand (e.g. after importing historical appointments) and reports the distribution. The app
 * maintains the column live (completion / correction / cancellation / merge + a periodic worker
 * refresh), so a re-run only ever corrects drift. Idempotent.
 *
 * Usage (worker console; read-only unless --apply):
 *   npm run customer-type:backfill                 # DRY RUN — prints the distribution + what WOULD change
 *   npm run customer-type:backfill -- --apply      # writes (idempotent)
 *   npm run customer-type:backfill -- --tenant=<uuid> [--apply]
 */
import { query, pool } from '../db/client.js';
import { CUSTOMER_TYPE_CASE, recomputeCustomerType, CUSTOMER_TYPE_INACTIVE_DAYS } from '../db/repositories/contacts.js';

function arg(name: string): string | undefined {
  const hit = process.argv.find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (!hit) return undefined;
  const eq = hit.indexOf('=');
  return eq === -1 ? '' : hit.slice(eq + 1);
}

async function main(): Promise<void> {
  const apply = arg('apply') !== undefined;
  const tenantId = arg('tenant') || undefined;
  const params: unknown[] = [];
  const scope = tenantId ? (params.push(tenantId), `WHERE ct.tenant_id = $1`) : '';

  // The target distribution + how many rows differ from what is stored now.
  const dist = await query<{ target: string; n: number; changed: number }>(
    `SELECT s.target, count(*)::int AS n, count(*) FILTER (WHERE s.target IS DISTINCT FROM s.current)::int AS changed
       FROM (
         SELECT ct.id, ct.customer_type AS current, ${CUSTOMER_TYPE_CASE} AS target
           FROM contacts ct
           LEFT JOIN appointments a ON a.contact_id = ct.id AND a.tenant_id = ct.tenant_id
         ${scope}
         GROUP BY ct.id, ct.customer_type
       ) s
      GROUP BY s.target
      ORDER BY s.target`,
    params,
  );

  console.log('=== §7 customer-type backfill ===');
  console.log(tenantId ? `scope: tenant ${tenantId}` : 'scope: ALL tenants');
  console.log(`inactivity window: ${CUSTOMER_TYPE_INACTIVE_DAYS} days`);
  let totalChanged = 0;
  for (const r of dist.rows) {
    console.log(`  ${r.target.padEnd(12)} ${String(r.n).padStart(6)}  (${r.changed} would change)`);
    totalChanged += r.changed;
  }
  console.log(`rows that ${apply ? 'WILL' : 'would'} change: ${totalChanged}`);

  if (apply) {
    const changed = await recomputeCustomerType({ tenantId });
    console.log(`applied: ${changed} rows updated.`);
  } else {
    console.log('\nRe-run with  --apply  to write. Idempotent: a second --apply is a no-op.');
  }
}

main()
  .then(() => pool.end())
  .catch((err) => {
    console.error(err);
    return pool.end().finally(() => process.exit(1));
  });
