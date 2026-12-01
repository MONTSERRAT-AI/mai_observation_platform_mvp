import { logger } from '../logger.js';
import { listOwnerColumnDisagreements, recordOwnerColumnDisagreement } from './owner.js';

/**
 * saas-2.2 — the periodic owner-column check. The resolver logs and counts a disagreement when it
 * resolves ONE conversation in code (resolveConversationOwner / resolveConversationOwners, which the
 * gates use), but list readers (the Inbox list, reports) use the SQL fragment and cannot log per row.
 * This job covers them: every interval it lists the conversations whose stored owner columns
 * disagree with the workflow/native rule and records each one (warn log + counter).
 *
 * READ-ONLY: it never writes, so it cannot change any answer. Fail-safe like the other worker jobs:
 * an error is logged and the next cycle tries again. Default hourly (OWNER_COLUMN_CHECK_INTERVAL_SECONDS).
 */
const DEFAULT_INTERVAL_SECONDS = 3600;
const MAX_LOGGED = 50;

let handle: NodeJS.Timeout | null = null;
let running = false;

export async function runOwnerColumnCheck(): Promise<number> {
  const rows = await listOwnerColumnDisagreements(MAX_LOGGED);
  for (const r of rows) {
    recordOwnerColumnDisagreement({
      tenantId: r.tenant_id,
      conversationId: r.id,
      columnClientId: r.column_client_id,
      resolvedClientId: r.client_id,
      via: r.via,
      source: 'ownerColumnCheck',
    });
  }
  if (rows.length > 0) {
    logger.warn({ disagreements: rows.length, capped: rows.length === MAX_LOGGED }, 'conversation owner column check: disagreements found');
  }
  return rows.length;
}

async function cycle(): Promise<void> {
  if (running) return;
  running = true;
  try {
    await runOwnerColumnCheck();
  } catch (err) {
    logger.warn({ err: String(err) }, 'conversation owner column check failed; will retry next cycle');
  } finally {
    running = false;
  }
}

export function startOwnerColumnCheck(env: NodeJS.ProcessEnv = process.env): void {
  if (handle) return;
  const secs = Number(env.OWNER_COLUMN_CHECK_INTERVAL_SECONDS) || DEFAULT_INTERVAL_SECONDS;
  handle = setInterval(() => void cycle(), secs * 1000);
  handle.unref();
  logger.info({ intervalSeconds: secs }, 'conversation owner column check started');
}

export function stopOwnerColumnCheck(): void {
  if (handle) {
    clearInterval(handle);
    handle = null;
  }
}
