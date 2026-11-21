import { logger } from '../logger.js';
import {
  DEFAULT_DISPATCH_INTERVAL_SECONDS,
  DEFAULT_FANOUT_INTERVAL_SECONDS,
  DEFAULT_RETENTION_INTERVAL_SECONDS,
} from './constants.js';
import { defaultDispatchDeps, runDispatchOnce, waitForInFlight } from './dispatch.js';
import { runFanoutOnce } from './fanout.js';
import { runRetentionOnce } from './retention.js';
import { DEFAULT_SCHEDULER_INTERVAL_SECONDS } from './schedule.js';
import { runSchedulerOnce } from './scheduler.js';
import { runTemplateSweepOnce } from '../whatsappMeta/service.js';

/**
 * HOOKS-1 worker loops — they share the existing Railway worker process (src/index.ts), like the
 * auto-lost / auto-return / occupancy sweeps: setInterval + reentry guard + `.unref()`, fail-safe
 * (an error is logged, never thrown into another loop).
 *
 * Safe with 2+ worker instances: fan-out and dispatch take their rows with FOR UPDATE SKIP LOCKED in
 * short transactions; the per-destination cap is enforced under that destination's row lock;
 * retention is idempotent. No loop ever calls a receiver unless a delivery is due — no heartbeats,
 * no empty batches (n8n bills per execution).
 *
 * Env (optional): OUTBOUND_FANOUT_INTERVAL_SECONDS (5), OUTBOUND_DISPATCH_INTERVAL_SECONDS (5),
 * OUTBOUND_RETENTION_INTERVAL_SECONDS (86400; also runs once at boot),
 * OUTBOUND_SCHEDULER_INTERVAL_SECONDS (60 — hooks-3 scheduled triggers; a local query, see scheduler.ts),
 * WHATSAPP_TEMPLATES_INTERVAL_SECONDS (3600 — WA-1: refreshes, read-only, the Meta template catalog of
 * each connection whose last refresh is older than a day, then re-checks its linked triggers).
 */

const handles: NodeJS.Timeout[] = [];
const running = { fanout: false, dispatch: false, retention: false, scheduler: false, templates: false };

function loop(name: keyof typeof running, fn: () => Promise<unknown>): () => void {
  return () => {
    if (running[name]) return;
    running[name] = true;
    fn()
      .catch((err) => logger.error({ err, job: `outbound-${name}` }, 'outbound worker loop failed'))
      .finally(() => {
        running[name] = false;
      });
  };
}

export function startOutbound(env: NodeJS.ProcessEnv = process.env): void {
  if (handles.length) return;
  const fanoutSecs = Number(env.OUTBOUND_FANOUT_INTERVAL_SECONDS) || DEFAULT_FANOUT_INTERVAL_SECONDS;
  const dispatchSecs = Number(env.OUTBOUND_DISPATCH_INTERVAL_SECONDS) || DEFAULT_DISPATCH_INTERVAL_SECONDS;
  const retentionSecs = Number(env.OUTBOUND_RETENTION_INTERVAL_SECONDS) || DEFAULT_RETENTION_INTERVAL_SECONDS;
  const schedulerSecs = Number(env.OUTBOUND_SCHEDULER_INTERVAL_SECONDS) || DEFAULT_SCHEDULER_INTERVAL_SECONDS;
  const deps = defaultDispatchDeps();

  const fanout = loop('fanout', async () => {
    const r = await runFanoutOnce();
    if (r.deliveries > 0) logger.info(r, 'outbound fan-out: deliveries created');
  });
  // The cycle does NOT wait for the sends it starts: a slow receiver never holds back the next
  // cycle for the other destinations (each destination is capped in the database instead).
  const dispatch = loop('dispatch', () => runDispatchOnce(deps, { awaitSends: false }));
  const retention = loop('retention', async () => {
    const r = await runRetentionOnce();
    logger.info(r, 'outbound retention: done');
  });

  const scheduler = loop('scheduler', async () => {
    const r = await runSchedulerOnce();
    if (r.scheduled + r.cancelled + r.expired > 0) logger.info(r, 'outbound scheduler: occurrences recorded');
  });

  const templatesSecs = Number(env.WHATSAPP_TEMPLATES_INTERVAL_SECONDS) || 3600;
  const templates = loop('templates', async () => {
    const r = await runTemplateSweepOnce();
    if (r.refreshed + r.failed > 0) logger.info(r, 'whatsapp templates: daily catalog refresh');
  });

  handles.push(
    setInterval(fanout, fanoutSecs * 1000),
    setInterval(dispatch, dispatchSecs * 1000),
    setInterval(retention, retentionSecs * 1000),
    setInterval(scheduler, schedulerSecs * 1000),
    setInterval(templates, templatesSecs * 1000),
  );
  for (const h of handles) h.unref();
  retention();
  logger.info({ fanoutSecs, dispatchSecs, retentionSecs, schedulerSecs, templatesSecs }, 'outbound webhook loops started');
}

export async function stopOutbound(): Promise<void> {
  while (handles.length) clearInterval(handles.pop());
  // Let in-flight sends finish and record (each is bounded by the 10 s request timeout).
  await waitForInFlight();
}
