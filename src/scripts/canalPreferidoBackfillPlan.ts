/**
 * PHASE 3 §3 — backfill / recompute the DERIVED "Canal preferido" (preferred_booking_channel),
 * DRY-RUN BY DEFAULT. Migration 1841 adds the columns EMPTY (no in-migration fill), so the operator
 * runs this to preview the distribution first, then writes with --apply. The app maintains the value
 * live afterwards (every booking / cancellation / merge); the derivation is single-sourced in
 * recomputePreferredChannel(). Idempotent — a second --apply is a no-op.
 *
 * Usage (worker console; read-only unless --apply):
 *   npm run canal-preferido:backfill                 # DRY RUN — prints the distribution + what WOULD change
 *   npm run canal-preferido:backfill -- --apply      # writes (idempotent)
 *   npm run canal-preferido:backfill -- --tenant=<uuid> [--apply]
 */
import { query, pool } from '../db/client.js';
import { preferredChannelSelect, recomputePreferredChannel } from '../db/repositories/contacts.js';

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
  const scope = tenantId ? (params.push(tenantId), `ct.tenant_id = $1`) : 'true';

  // The target distribution + how many rows differ from what is stored now (and how many are the
  // first-contact fallback rather than a real booking history).
  const dist = await query<{ target: string; n: number; changed: number; first_contact: number }>(
    `SELECT COALESCE(v.ch, '(ninguno)') AS target,
            count(*)::int AS n,
            count(*) FILTER (WHERE v.ch IS DISTINCT FROM c.preferred_booking_channel
                               OR v.is_first IS DISTINCT FROM c.preferred_booking_channel_is_first_contact)::int AS changed,
            count(*) FILTER (WHERE v.is_first)::int AS first_contact
       FROM (${preferredChannelSelect(scope)}) v
       JOIN contacts c ON c.id = v.id
      GROUP BY v.ch
      ORDER BY v.ch`,
    params,
  );

  console.log('=== §3 canal-preferido backfill ===');
  console.log(tenantId ? `scope: tenant ${tenantId}` : 'scope: ALL tenants');
  let totalChanged = 0;
  for (const r of dist.rows) {
    const firstNote = r.first_contact > 0 ? `  [${r.first_contact} por primer contacto]` : '';
    console.log(`  ${r.target.padEnd(16)} ${String(r.n).padStart(6)}  (${r.changed} would change)${firstNote}`);
    totalChanged += r.changed;
  }
  console.log(`rows that ${apply ? 'WILL' : 'would'} change: ${totalChanged}`);

  if (apply) {
    const changed = await recomputePreferredChannel({ tenantId });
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
