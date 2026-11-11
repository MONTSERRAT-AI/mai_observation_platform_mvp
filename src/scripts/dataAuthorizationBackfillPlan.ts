/**
 * PHASE 2 §4 (B-02) — reconstruct booking-page data authorization. DRY-RUN BY DEFAULT.
 *
 * The booking page's privacy checkbox was mandatory to submit, so every contact created/updated by a
 * booking-page booking DID accept — but it was never stored (~51 contacts in production). This records
 * them as authorized (source booking_page, reconstructed = true, policy_version "reconstructed", with
 * the booking's timestamp). Idempotent: only touches contacts with no authorization yet.
 *
 * Usage (worker console; read-only unless --apply):
 *   npm run data-authorization:backfill                # DRY RUN — prints what WOULD change
 *   npm run data-authorization:backfill -- --apply     # writes (idempotent)
 *   npm run data-authorization:backfill -- --tenant=<uuid> [--apply]
 */
import { backfillDataAuthorization } from '../db/repositories/dataAuthorizationBackfill.js';
import { pool } from '../db/client.js';

function arg(name: string): string | undefined {
  const hit = process.argv.find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (!hit) return undefined;
  const eq = hit.indexOf('=');
  return eq === -1 ? '' : hit.slice(eq + 1);
}

async function main(): Promise<void> {
  const apply = arg('apply') !== undefined;
  const tenantId = arg('tenant') || undefined;

  const s = await backfillDataAuthorization({ tenantId, apply });

  console.log('=== §4 data-authorization backfill (B-02) ===');
  console.log(tenantId ? `scope: tenant ${tenantId}` : 'scope: ALL tenants');
  console.log(`booking-page contacts without authorization: ${s.scanned}`);
  console.log(apply ? `  reconstructed (written): ${s.updated}` : '  (dry run — nothing written; re-run with --apply)');
}

main()
  .then(() => pool.end())
  .catch((err) => {
    console.error(err);
    return pool.end().finally(() => process.exit(1));
  });
