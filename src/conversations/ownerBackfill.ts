import { query, withTransaction } from '../db/client.js';
import { countOwnerStampActions, stampConversationOwners, type OwnerStampAction } from './owner.js';

/**
 * saas-2.2 — the owner-column backfill. Fills conversations.client_id / channel_account_id for the
 * existing conversations with EXACTLY what the resolver answers (stampConversationOwners, the same
 * function every creator uses). Never guesses: unresolved, ambiguous and foreign-client
 * conversations stay NULL and are counted. A column that is already set is never overwritten — if
 * it disagrees, it is counted (and the resolver keeps answering the old rule).
 *
 *  - dry-run (default): ONE read-only transaction, counts only. Works before the migration has run
 *    (the columns are then read as NULL), which is how production is checked before asking for it.
 *  - apply: batches of `batchSize` NULL conversations in id order, each batch its own short
 *    transaction (lock_timeout 2 s, statement_timeout 30 s), with a pause between batches.
 *    Idempotent: a re-run only looks at rows still NULL, so it writes nothing new for rows it already
 *    filled. Resumable: `after` restarts after a given id; `maxBatches` stops early on purpose.
 */

export type OwnerCounts = Record<OwnerStampAction, number> & { total: number };

export interface OwnerBackfillOptions {
  apply: boolean;
  /** Only this tenant (default: every tenant). */
  tenantId?: string | null;
  batchSize?: number;
  /** Resume after this conversation id (exclusive). */
  after?: string | null;
  pauseMs?: number;
  /** Stop after this many batches (a deliberate partial run). */
  maxBatches?: number;
  onBatch?: (b: { batch: number; scanned: number; written: number; cursor: string }) => void;
}

export interface OwnerBackfillReport {
  mode: 'dry-run' | 'apply';
  columnsExist: boolean;
  before: OwnerCounts;
  /** dry-run: what apply would write now (fill_workflow + fill_native). */
  wouldWrite: number;
  /** apply only. */
  written: number;
  batches: number;
  /** apply only: the last id processed; pass it as `after` to resume a partial run. */
  cursor: string | null;
  /** apply only: false when stopped by maxBatches before the end. */
  completed: boolean;
  after: OwnerCounts | null;
}

const MIN_UUID = '00000000-0000-0000-0000-000000000000';

export async function ownerColumnsExist(): Promise<boolean> {
  const r = await query<{ n: number }>(
    `SELECT count(*)::int AS n FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = 'conversations'
        AND column_name IN ('client_id', 'channel_account_id', 'site_id')`,
  );
  return r.rows[0].n === 3;
}

async function readOnlyCounts(columnsExist: boolean, tenantId: string | null): Promise<OwnerCounts> {
  return withTransaction(async (db) => {
    await db.query('SET TRANSACTION READ ONLY');
    return countOwnerStampActions({ columnsExist, tenantId, db });
  });
}

export async function runOwnerBackfill(opts: OwnerBackfillOptions): Promise<OwnerBackfillReport> {
  const columnsExist = await ownerColumnsExist();
  const tenantId = opts.tenantId ?? null;
  const before = await readOnlyCounts(columnsExist, tenantId);
  const wouldWrite = before.fill_workflow + before.fill_native;
  const report: OwnerBackfillReport = {
    mode: opts.apply ? 'apply' : 'dry-run',
    columnsExist,
    before,
    wouldWrite,
    written: 0,
    batches: 0,
    cursor: null,
    completed: !opts.apply,
    after: null,
  };
  if (!opts.apply) return report;
  if (!columnsExist) {
    throw new Error('owner backfill: the owner columns do not exist yet (run migration 1851000000000 first)');
  }

  const batchSize = Math.max(1, Math.min(opts.batchSize ?? 200, 5000));
  const pauseMs = Math.max(0, opts.pauseMs ?? 200);
  let cursor = opts.after ?? MIN_UUID;
  for (;;) {
    if (opts.maxBatches !== undefined && report.batches >= opts.maxBatches) break;
    const ids = (
      await query<{ id: string }>(
        `SELECT id FROM conversations
          WHERE client_id IS NULL AND id > $1::uuid AND ($3::uuid IS NULL OR tenant_id = $3)
          ORDER BY id LIMIT $2`,
        [cursor, batchSize, tenantId],
      )
    ).rows.map((r) => r.id);
    if (ids.length === 0) {
      report.completed = true;
      break;
    }
    const written = await withTransaction(async (db) => {
      await db.query(`SET LOCAL lock_timeout = '2s'`);
      await db.query(`SET LOCAL statement_timeout = '30s'`);
      return (await stampConversationOwners(ids, { db, tenantId: tenantId ?? undefined })).length;
    });
    cursor = ids[ids.length - 1];
    report.batches += 1;
    report.written += written;
    report.cursor = cursor;
    opts.onBatch?.({ batch: report.batches, scanned: ids.length, written, cursor });
    if (ids.length < batchSize) {
      report.completed = true;
      break;
    }
    if (pauseMs > 0) await new Promise((r) => setTimeout(r, pauseMs));
  }
  report.after = await readOnlyCounts(true, tenantId);
  return report;
}
