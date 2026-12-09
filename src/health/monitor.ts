import { logger } from '../logger.js';
import { raiseAlertSafely, resolveAlertSafely } from '../alerts/store.js';
import { beat } from '../ops/heartbeat.js';
import { computeHealth } from './signals.js';

/**
 * saas-2.7 — the worker's own look at /api/health's signals (src/health/signals.ts), every minute.
 * Failing for FAILING_RUNS runs in a row raises `health_failing` (installation-wide, critical); a
 * healthy run resolves it.
 *
 * One exception (stop point B, 2026-12-08): a «watcher: changed» signal is NOT counted here. That
 * change already raised its own immediate `entry_changed` alert and email, so counting it again
 * sent a second critical email for the same incident. /api/health still answers 503 for it; only
 * this monitor's alert skips it. A STALE watcher (the watcher itself stopped running) has no other
 * alert, so it still counts, as does every other failing signal. The external monitor (UptimeRobot / Better Stack) watches the same
 * signals from outside Railway and also covers «the worker itself is down».
 */

const DEFAULT_INTERVAL_SECONDS = 60;
export const FAILING_RUNS = 3;
const ALERT = { kind: 'health_failing' as const, subjectRef: 'health' };

let consecutive = 0;

/** The failing signals this monitor alerts on: all of /api/health's, minus a watcher change (see above). */
export function monitoredFailing(report: { failing: string[]; body: Record<string, unknown> }): string[] {
  return report.failing.filter((f) => !(f === 'watcher' && report.body.watcher === 'changed'));
}

export async function runHealthMonitorOnce(opts: { env?: NodeJS.ProcessEnv } = {}): Promise<{ healthy: boolean; failing: string[]; alerted: boolean }> {
  const report = await computeHealth({ env: opts.env });
  const failing = monitoredFailing(report);
  if (failing.length === 0) {
    consecutive = 0;
    await resolveAlertSafely(ALERT);
    return { healthy: true, failing: [], alerted: false };
  }
  consecutive += 1;
  if (consecutive >= FAILING_RUNS) {
    await raiseAlertSafely({ ...ALERT, detail: { failing, runs: consecutive } });
    return { healthy: false, failing, alerted: true };
  }
  return { healthy: false, failing, alerted: false };
}

/** Tests only. */
export function resetHealthMonitorForTests(): void {
  consecutive = 0;
}

let handle: NodeJS.Timeout | null = null;
let running = false;

async function cycle(): Promise<void> {
  if (running) return;
  running = true;
  try {
    const r = await runHealthMonitorOnce();
    await beat('health_monitor', 'ok', { healthy: r.healthy, failing: r.failing });
    if (!r.healthy) logger.warn({ event: 'health_monitor', failing: r.failing, alerted: r.alerted }, 'health is failing');
  } catch (err) {
    await beat('health_monitor', 'error', {});
    logger.warn({ err: err instanceof Error ? err.name : 'unknown' }, 'health monitor cycle failed; will retry');
  } finally {
    running = false;
  }
}

export function startHealthMonitor(env: NodeJS.ProcessEnv = process.env): void {
  if (handle) return;
  const secs = Number(env.HEALTH_MONITOR_INTERVAL_SECONDS) || DEFAULT_INTERVAL_SECONDS;
  handle = setInterval(() => void cycle(), secs * 1000);
  handle.unref();
  logger.info({ intervalSeconds: secs }, 'health monitor started');
}

export function stopHealthMonitor(): void {
  if (handle) {
    clearInterval(handle);
    handle = null;
  }
}
