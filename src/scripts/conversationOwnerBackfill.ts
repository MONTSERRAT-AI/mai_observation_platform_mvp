import { pool } from '../db/client.js';
import { runOwnerBackfill, type OwnerCounts } from '../conversations/ownerBackfill.js';

/**
 * saas-2.2 — fill conversations.client_id / channel_account_id from the owner resolver.
 *
 *   npm run conversation-owner:backfill                  # DRY-RUN (default): read-only, counts only
 *   npm run conversation-owner:backfill -- --apply       # write, in batches
 *     [--batch=200] [--pause-ms=200] [--after=<uuid>] [--max-batches=N] [--tenant=<uuid>]
 *
 * Reads DATABASE_URL. Prints counts and ids only (never names, phone numbers or message text).
 * Idempotent and safe to re-run; `--after` resumes a partial run from the cursor it printed.
 */
function arg(name: string): string | undefined {
  const hit = process.argv.find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (!hit) return undefined;
  return hit.includes('=') ? hit.slice(hit.indexOf('=') + 1) : 'true';
}

function target(): string {
  try {
    const u = new URL(process.env.DATABASE_URL ?? '');
    return `${u.hostname}:${u.port || '5432'}${u.pathname}`;
  } catch {
    return '(DATABASE_URL not parseable)';
  }
}

function lines(title: string, c: OwnerCounts): string[] {
  return [
    title,
    `  total conversations:                         ${c.total}`,
    `  already filled, agrees with the resolver:    ${c.filled_agrees}`,
    `  already filled, DISAGREES (kept, counted):   ${c.filled_disagrees}`,
    `  NULL → fill (owned through its workflow):    ${c.fill_workflow}`,
    `  NULL → fill (owned through native account):  ${c.fill_native}`,
    `  NULL → stays NULL, unresolved:               ${c.skip_unresolved}`,
    `  NULL → stays NULL, ambiguous workflow id:    ${c.skip_ambiguous}`,
    `  NULL → stays NULL, client of another tenant: ${c.skip_foreign_client}`,
  ];
}

async function main(): Promise<void> {
  const apply = arg('apply') === 'true';
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const after = arg('after');
  if (after !== undefined && !uuid.test(after)) throw new Error('--after must be a conversation id (uuid)');
  const tenant = arg('tenant');
  if (tenant !== undefined && !uuid.test(tenant)) throw new Error('--tenant must be a tenant id (uuid)');
  const num = (name: string): number | undefined => {
    const v = arg(name);
    if (v === undefined) return undefined;
    const n = Number(v);
    if (!Number.isInteger(n) || n < 0) throw new Error(`--${name} must be a non-negative integer`);
    return n;
  };
  const out: string[] = [`=== saas-2.2 conversation owner backfill — ${apply ? 'APPLY' : 'DRY-RUN (read-only)'} — ${target()}${tenant ? ` — tenant ${tenant}` : ''} ===`];
  const report = await runOwnerBackfill({
    apply,
    tenantId: tenant ?? null,
    after: after ?? null,
    batchSize: num('batch'),
    pauseMs: num('pause-ms'),
    maxBatches: num('max-batches'),
    onBatch: (b) =>
      // eslint-disable-next-line no-console
      console.log(`  batch ${b.batch}: scanned ${b.scanned}, written ${b.written}, cursor ${b.cursor}`),
  });
  out.push(`owner columns exist: ${report.columnsExist ? 'yes' : 'NO (migration 1851000000000 not run; read as NULL)'}`);
  out.push(...lines('before:', report.before));
  if (report.mode === 'dry-run') {
    out.push(`would write: ${report.wouldWrite}`);
  } else {
    out.push(`written: ${report.written} in ${report.batches} batch(es); completed: ${report.completed ? 'yes' : `no — resume with --after=${report.cursor}`}`);
    if (report.after) out.push(...lines('after:', report.after));
  }
  // eslint-disable-next-line no-console
  console.log(out.join('\n'));
}

main()
  .then(() => pool.end())
  .catch((err) => {
    // eslint-disable-next-line no-console
    console.error(err);
    return pool.end().finally(() => process.exit(1));
  });
