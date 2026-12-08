import { logger } from '../logger.js';
import { beat } from '../ops/heartbeat.js';
import { syncDueOpenAiConnections } from './syncOpenAi.js';

/**
 * saas-2.7 (design saas-1 §11.3 row 14): OpenAI billing in ITS OWN worker cycle, out of the n8n
 * ingestion cycle — so a slow OpenAI never delays ingestion, and billing keeps running when n8n
 * ingestion is switched off in phase 7. Same rule as before: each agency that connected an Admin key
 * is synced at most every 6 hours (attempts included); best-effort, never throws.
 * OPENAI_BILLING_INTERVAL_SECONDS (default 10 min) is only how often it LOOKS for due agencies.
 */
const DEFAULT_INTERVAL_SECONDS = 10 * 60;

let handle: NodeJS.Timeout | null = null;
let current: Promise<void> | null = null;

async function cycle(): Promise<void> {
  try {
    await syncDueOpenAiConnections();
    await beat('openai_billing', 'ok', {});
  } catch (err) {
    await beat('openai_billing', 'error', {});
    logger.error({ err }, 'openai billing cycle failed; will retry');
  }
}

function tick(): void {
  if (current) return; // overlap guard
  current = cycle().finally(() => {
    current = null;
  });
}

export function startOpenAiBilling(env: NodeJS.ProcessEnv = process.env): void {
  if (handle) return;
  const secs = Number(env.OPENAI_BILLING_INTERVAL_SECONDS) || DEFAULT_INTERVAL_SECONDS;
  tick();
  handle = setInterval(tick, secs * 1000);
  handle.unref();
  logger.info({ intervalSeconds: secs }, 'openai billing cycle started');
}

export async function stopOpenAiBilling(): Promise<void> {
  if (handle) {
    clearInterval(handle);
    handle = null;
  }
  if (current) await current;
}
