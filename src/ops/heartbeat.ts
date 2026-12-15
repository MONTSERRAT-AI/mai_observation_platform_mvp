import { query } from '../db/client.js';
import { logger } from '../logger.js';

/**
 * saas-2.7 — the last run of each background loop, in the database (ops_heartbeats), so the web's
 * /api/health can tell whether the worker's loops are alive. Counts and codes only in `detail`.
 */
export type HeartbeatName = 'entry_watcher' | 'alert_notifier' | 'health_monitor' | 'openai_billing' | 'engine';
export type HeartbeatStatus = 'ok' | 'inert' | 'error';

export interface HeartbeatRow {
  name: HeartbeatName;
  status: HeartbeatStatus;
  last_run_at: Date;
  last_ok_at: Date | null;
  detail: Record<string, unknown>;
}

/** Never throws: a heartbeat that cannot be written must not break the loop that writes it. */
export async function beat(name: HeartbeatName, status: HeartbeatStatus, detail: Record<string, unknown> = {}): Promise<void> {
  try {
    await query(
      `INSERT INTO ops_heartbeats (name, status, last_run_at, last_ok_at, detail)
       VALUES ($1, $2, now(), CASE WHEN $2 = 'error' THEN NULL ELSE now() END, $3::jsonb)
       ON CONFLICT (name) DO UPDATE SET status = EXCLUDED.status, last_run_at = now(),
         last_ok_at = CASE WHEN EXCLUDED.status = 'error' THEN ops_heartbeats.last_ok_at ELSE now() END,
         detail = EXCLUDED.detail`,
      [name, status, JSON.stringify(detail)],
    );
  } catch (err) {
    logger.warn({ heartbeat: name, err: err instanceof Error ? err.name : 'unknown' }, 'could not write heartbeat');
  }
}

export async function readHeartbeat(name: HeartbeatName): Promise<HeartbeatRow | null> {
  const r = await query<HeartbeatRow>(`SELECT name, status, last_run_at, last_ok_at, detail FROM ops_heartbeats WHERE name = $1`, [name]);
  return r.rows[0] ?? null;
}
