import { createServer, type Server } from 'node:http';
import { query } from '../db/client.js';
import type { EngineHealth } from './runtime.js';

/**
 * saas-3.4a — the Engine service's own health endpoint (Railway's health check: GET /health).
 *
 * 200 while the process works: the loop ticked recently and the database answers. It stays 200 when
 * the engine is idle on purpose (3.4a has no agent; production serves no client) — idle is healthy.
 * 503 when the loop stalled (no tick for 30 s), failed three ticks in a row, the database does not
 * answer, or the queue is more than 2 minutes behind (design §12.2), and while stopping.
 *
 * The body carries counts, ages and codes only: never a customer, a message or a token.
 */
export const LOOP_STALL_MS = 30_000;
export const QUEUE_BEHIND_MS = 120_000;

export interface HealthBody extends EngineHealth {
  service: 'engine';
  database: 'ok' | 'error';
  ok: boolean;
  problems: string[];
  release: string | null;
}

export async function engineHealthBody(health: EngineHealth, now: Date, env: NodeJS.ProcessEnv = process.env, ping: () => Promise<unknown> = () => query('SELECT 1')): Promise<HealthBody> {
  let database: 'ok' | 'error' = 'ok';
  try {
    await ping();
  } catch {
    database = 'error';
  }
  const problems: string[] = [];
  if (database === 'error') problems.push('database');
  if (health.status === 'stopping') problems.push('stopping');
  if (health.status === 'error') problems.push('tick_errors');
  if (!health.lastTickAt || now.getTime() - Date.parse(health.lastTickAt) > LOOP_STALL_MS) problems.push('loop_stalled');
  if (health.oldestDueAgeMs > QUEUE_BEHIND_MS) problems.push('queue_behind');
  return { service: 'engine', ...health, database, ok: problems.length === 0, problems, release: env.RAILWAY_GIT_COMMIT_SHA?.slice(0, 12) ?? null };
}

export function startHealthServer(opts: { port: number; health: () => EngineHealth; now?: () => Date }): Server {
  const now = opts.now ?? (() => new Date());
  const server = createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0];
    if (req.method !== 'GET' || (path !== '/health' && path !== '/')) {
      res.writeHead(404, { 'Content-Type': 'application/json' }).end('{"error":"not_found"}');
      return;
    }
    engineHealthBody(opts.health(), now())
      .then((body) => res.writeHead(body.ok ? 200 : 503, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(body)))
      .catch(() => res.writeHead(503, { 'Content-Type': 'application/json' }).end('{"ok":false}'));
  });
  server.listen(opts.port);
  return server;
}
