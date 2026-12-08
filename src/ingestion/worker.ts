import { config } from '../config.js';
import { logger } from '../logger.js';
import { listActiveConnections } from '../db/repositories/n8nConnections.js';
import { ingestExecutionsForConnection, type IngestResult } from './ingestExecutions.js';
import { syncWorkflowsForConnection, type SyncResult } from './syncWorkflows.js';
import { deriveTurnsForExecutionIds, type DeriveCounts } from '../conversations/deriveTurns.js';
import { deriveLlmUsageForExecutionIds, type LlmUsageCounts } from '../analytics/deriveLlmUsage.js';
import type { N8nConnectionRow } from '../db/types.js';

/**
 * Max connections processed concurrently per cycle. Separate from (and outer to)
 * the per-execution CONCURRENCY inside ingestExecutionsForConnection — keeps one
 * slow connection's n8n from blocking the others.
 */
export const CONNECTION_CONCURRENCY = 5;

let intervalHandle: NodeJS.Timeout | null = null;
let isRunning = false;
let currentCycle: Promise<void> | null = null;
let cycleCount = 0;

interface ConnectionOutcome {
  sync: SyncResult;
  ingest: IngestResult;
  derive: DeriveCounts;
  llm: LlmUsageCounts;
}

const EMPTY_LLM: LlmUsageCounts = { processed: 0, withCalls: 0, withoutData: 0, errors: 0 };

const EMPTY_DERIVE: DeriveCounts = {
  processed: 0,
  upserted: 0,
  deleted: 0,
  skipped: 0,
  errors: 0,
};

/**
 * Sync workflows, ingest executions, then derive conversation turns for the
 * just-ingested executions (only workflows with conversation mappings produce
 * turns). Derivation is best-effort: its failure is logged but never breaks the
 * connection's ingestion outcome.
 */
async function processConnection(connection: N8nConnectionRow): Promise<ConnectionOutcome> {
  const sync = await syncWorkflowsForConnection(connection);
  const ingest = await ingestExecutionsForConnection(connection);

  let derive = EMPTY_DERIVE;
  try {
    derive = await deriveTurnsForExecutionIds({
      tenantId: connection.tenant_id,
      executionIds: ingest.newExecutionIds,
    });
  } catch (err) {
    logger.error(
      { err, connection: connection.name, connectionId: connection.id },
      'turn derivation step failed for connection; continuing',
    );
  }

  // COSTOS DE IA: token usage of the same new executions. Best-effort, like turns.
  let llm = EMPTY_LLM;
  try {
    llm = await deriveLlmUsageForExecutionIds({
      tenantId: connection.tenant_id,
      executionIds: ingest.newExecutionIds,
    });
  } catch (err) {
    logger.error(
      { err, connection: connection.name, connectionId: connection.id },
      'llm usage derivation step failed for connection; continuing',
    );
  }

  return { sync, ingest, derive, llm };
}

/** One cycle across all active connections. Never throws (logs instead). */
async function runCycle(): Promise<void> {
  const cycle = ++cycleCount;
  const startedAt = Date.now();

  try {
    const connections = await listActiveConnections();
    logger.info({ cycle, activeConnections: connections.length }, 'ingestion cycle start');

    let processed = 0;
    let totalSynced = 0;
    let totalNew = 0;
    let totalErrors = 0;
    let totalSkipped = 0;
    let totalTurns = 0;

    for (let i = 0; i < connections.length; i += CONNECTION_CONCURRENCY) {
      const chunk = connections.slice(i, i + CONNECTION_CONCURRENCY);
      const settled = await Promise.allSettled(chunk.map((c) => processConnection(c)));

      settled.forEach((outcome, idx) => {
        const connection = chunk[idx];
        processed += 1;
        if (outcome.status === 'fulfilled') {
          const { sync, ingest, derive, llm } = outcome.value;
          totalSynced += sync.synced;
          totalNew += ingest.new;
          totalErrors += ingest.errors + derive.errors;
          totalSkipped += ingest.skipped;
          totalTurns += derive.upserted;
          logger.info(
            {
              cycle,
              connection: connection.name,
              connectionId: connection.id,
              workflowsSynced: sync.synced,
              fetched: ingest.fetched,
              new: ingest.new,
              errors: ingest.errors,
              skipped: ingest.skipped,
              newCursor: ingest.newCursor,
              turnsUpserted: derive.upserted,
              turnsDeleted: derive.deleted,
              deriveErrors: derive.errors,
              llmExecutions: llm.withCalls,
              llmErrors: llm.errors,
            },
            'connection processed',
          );
        } else {
          totalErrors += 1;
          logger.error(
            { cycle, connection: connection.name, connectionId: connection.id, err: outcome.reason },
            'connection processing rejected',
          );
        }
      });
    }

    logger.info(
      {
        cycle,
        connectionsProcessed: processed,
        totalWorkflowsSynced: totalSynced,
        totalNew,
        totalErrors,
        totalSkipped,
        totalTurns,
        durationMs: Date.now() - startedAt,
      },
      'ingestion cycle complete',
    );

    // COSTOS DE IA billing (what OpenAI billed) moved to its own cycle in saas-2.7
    // (src/analytics/openaiBillingCycle.ts), so it never delays ingestion.
  } catch (err) {
    // e.g. listActiveConnections failed — never let a cycle crash the worker.
    logger.error({ cycle, err, durationMs: Date.now() - startedAt }, 'ingestion cycle failed');
  }
}

/** Fire a cycle unless one is already running (overlap guard). */
function tick(): void {
  if (isRunning) {
    logger.warn('cycle still running, skipping tick');
    return;
  }
  isRunning = true;
  currentCycle = runCycle().finally(() => {
    isRunning = false;
  });
}

/**
 * Start the polling worker: run one cycle immediately, then every
 * config.POLL_INTERVAL_SECONDS. Idempotent — calling twice is a no-op.
 */
export function startWorker(): void {
  if (intervalHandle) {
    logger.warn('startWorker called but worker is already running');
    return;
  }
  const intervalMs = config.POLL_INTERVAL_SECONDS * 1000;
  logger.info(
    { intervalSeconds: config.POLL_INTERVAL_SECONDS, connectionConcurrency: CONNECTION_CONCURRENCY },
    'polling worker started',
  );

  tick(); // run immediately, don't wait the first interval
  intervalHandle = setInterval(tick, intervalMs);
}

/**
 * Stop the worker: clear the interval and wait for any in-flight cycle to
 * finish so the DB pool can be closed cleanly afterwards.
 */
export async function stopWorker(): Promise<void> {
  if (intervalHandle) {
    clearInterval(intervalHandle);
    intervalHandle = null;
  }
  if (currentCycle) {
    logger.info('waiting for in-flight ingestion cycle to finish');
    await currentCycle;
    currentCycle = null;
  }
  logger.info('polling worker stopped');
}
