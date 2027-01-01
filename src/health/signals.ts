import { query } from '../db/client.js';
import { isStagingEnv } from '../egress.js';
import { readMetaBaseConfiguration } from '../inboxChannels/meta.js';

/**
 * saas-2.7 — THE health computation (design saas-1 §11.3, §12.2), shared by the public GET
 * /api/health (web) and the worker's health monitor (which raises `health_failing`).
 *
 * 503 when ANY of these fails (each check fails OPEN — a query error or timeout reports 'unknown'
 * and never 503s on its own, except the database itself):
 *  - db: `SELECT 1` within 2 s (as before);
 *  - ingestion: no n8n connection stopped ingesting (as before) — ENFORCED ONLY IN PRODUCTION.
 *    Staging cannot reach n8n by design (the egress kill switch), so there it is reported with
 *    `ingestion_enforced: false` and never 503s. That is what makes a staging 503 mean something;
 *  - turns: the oldest overdue engine turn waited more than 2 minutes (the turn log is empty until
 *    piece 3.4, so this is always ok today);
 *  - watcher: the entry watcher saw a number's override or the app's subscription go wrong, or it
 *    stopped running while configured (no run for 15 minutes). Inert without Meta (production).
 * Reported, never 503: the age of the last customer message, the oldest «last successful send»
 * among the WhatsApp connections, the watcher's details.
 *
 * Production's body keeps every field it had (status, db, ingestion, freshest_poll_age_seconds,
 * threshold_seconds, stale_connections); the new ones are added beside them. Aggregates only: no
 * ids, names, URLs or counts that identify a client leave this endpoint.
 */

const DB_TIMEOUT_MS = 2000;
export const INGESTION_STALE_SECONDS = 600;
export const INGESTION_FAILURE_LIMIT = 20;
export const TURN_OVERDUE_SECONDS = 120;
export const WATCHER_STALE_SECONDS = 900;

function withTimeout<T>(p: Promise<T>, fallback: T, ms = DB_TIMEOUT_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(fallback), ms);
  });
  return Promise.race([p, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

async function dbHealthy(): Promise<boolean> {
  return withTimeout(query('SELECT 1').then(() => true).catch(() => false), false);
}

export type Ingestion =
  | { status: 'ok'; freshestPollAgeSeconds: number | null }
  | { status: 'stale'; staleConnections: number; freshestPollAgeSeconds: number | null }
  | { status: 'unknown' };

async function ingestionHealth(): Promise<Ingestion> {
  const check = query<{ freshest_age_seconds: number | null; stale_connections: number }>(
    `SELECT
       EXTRACT(EPOCH FROM (now() - max(last_successful_poll_at)))::int AS freshest_age_seconds,
       count(*) FILTER (
         WHERE (last_successful_poll_at IS NOT NULL AND last_successful_poll_at < now() - make_interval(secs => $1))
            OR consecutive_failures >= $2
       )::int AS stale_connections
     FROM ingestion_state i
     JOIN n8n_connections n ON n.id=i.n8n_connection_id AND n.tenant_id=i.tenant_id
     WHERE n.is_active`,
    [INGESTION_STALE_SECONDS, INGESTION_FAILURE_LIMIT],
  )
    .then((r): Ingestion => {
      const row = r.rows[0];
      const freshestPollAgeSeconds = row?.freshest_age_seconds ?? null;
      const stale = row?.stale_connections ?? 0;
      return stale > 0 ? { status: 'stale', staleConnections: stale, freshestPollAgeSeconds } : { status: 'ok', freshestPollAgeSeconds };
    })
    .catch((): Ingestion => ({ status: 'unknown' }));
  return withTimeout(check, { status: 'unknown' });
}

type Turns = { status: 'ok' | 'late' | 'unknown'; oldestOverdueSeconds: number | null };
async function turnsHealth(): Promise<Turns> {
  const check = query<{ age: number | null }>(
    `SELECT EXTRACT(EPOCH FROM (now() - min(due_at)))::int AS age FROM agent_turns WHERE status = 'waiting' AND due_at < now()`,
  ).then((r): Turns => {
    const age = r.rows[0]?.age ?? null;
    return { status: age !== null && age > TURN_OVERDUE_SECONDS ? 'late' : 'ok', oldestOverdueSeconds: age };
  }).catch((): Turns => ({ status: 'unknown', oldestOverdueSeconds: null }));
  return withTimeout(check, { status: 'unknown', oldestOverdueSeconds: null });
}

async function lastInboundAge(): Promise<number | null> {
  const check = query<{ age: number | null }>(`SELECT EXTRACT(EPOCH FROM (now() - max(last_user_message_at)))::int AS age FROM conversations`)
    .then((r) => r.rows[0]?.age ?? null).catch(() => null);
  return withTimeout(check, null);
}

type Sends = { connections: number; oldestLastSendAgeSeconds: number | null } | null;
async function connectionSends(): Promise<Sends> {
  const check = query<{ connections: number; oldest: number | null }>(
    `SELECT count(*)::int AS connections, max(age)::int AS oldest FROM (
       SELECT EXTRACT(EPOCH FROM (now() - (
         SELECT max(m.occurred_at) FROM conversations c
           JOIN handoff_messages m ON m.conversation_id = c.id AND m.tenant_id = c.tenant_id
          WHERE c.channel_account_id = a.id AND m.sender <> 'user' AND m.status = 'sent'))) AS age
         FROM inbox_channel_accounts a
        WHERE a.kind = 'whatsapp' AND a.origin IS NOT NULL AND a.state IN ('verification_pending','connected','attention')
     ) s`,
  ).then((r): Sends => ({ connections: r.rows[0]?.connections ?? 0, oldestLastSendAgeSeconds: r.rows[0]?.oldest ?? null })).catch((): Sends => null);
  return withTimeout(check, null);
}

export type WatcherStatus = 'inert' | 'pending' | 'ok' | 'changed' | 'stale' | 'error' | 'unknown';
type Watcher = { status: WatcherStatus; lastRunAgeSeconds: number | null; changed: number; unreadable: number };
async function watcherHealth(env: NodeJS.ProcessEnv): Promise<Watcher> {
  const check = query<{ status: string | null; age: number | null; changed: number; unreadable: number }>(
    `SELECT h.status, EXTRACT(EPOCH FROM (now() - h.last_run_at))::int AS age,
            (SELECT count(*)::int FROM entry_watch_state WHERE status = 'changed') AS changed,
            (SELECT count(*)::int FROM entry_watch_state WHERE status = 'unreadable') AS unreadable
       FROM (SELECT 1) one LEFT JOIN ops_heartbeats h ON h.name = 'entry_watcher'`,
  ).then((r): Watcher => {
    const row = r.rows[0];
    const age = row?.age ?? null;
    const base = { lastRunAgeSeconds: age, changed: row?.changed ?? 0, unreadable: row?.unreadable ?? 0 };
    if (!row?.status) return { status: readMetaBaseConfiguration(env) ? 'pending' : 'inert', ...base };
    if (row.status === 'inert') return { status: 'inert', ...base };
    if (age !== null && age > WATCHER_STALE_SECONDS) return { status: 'stale', ...base };
    if (base.changed > 0) return { status: 'changed', ...base };
    return { status: row.status === 'error' ? 'error' : 'ok', ...base };
  }).catch((): Watcher => ({ status: 'unknown', lastRunAgeSeconds: null, changed: 0, unreadable: 0 }));
  return withTimeout(check, { status: 'unknown', lastRunAgeSeconds: null, changed: 0, unreadable: 0 });
}

export interface HealthReport {
  httpStatus: 200 | 503;
  /** Names of the failing signals ('db', 'ingestion', 'turns', 'watcher'). */
  failing: string[];
  body: Record<string, unknown>;
}

export async function computeHealth(opts: { env?: NodeJS.ProcessEnv } = {}): Promise<HealthReport> {
  const env = opts.env ?? process.env;
  if (!(await dbHealthy())) {
    return { httpStatus: 503, failing: ['db'], body: { status: 'degraded', db: 'down' } };
  }
  const [ingestion, turns, inbound, sends, watcher] = await Promise.all([ingestionHealth(), turnsHealth(), lastInboundAge(), connectionSends(), watcherHealth(env)]);
  const ingestionEnforced = !isStagingEnv(env);

  const failing: string[] = [];
  if (ingestionEnforced && ingestion.status === 'stale') failing.push('ingestion');
  if (turns.status === 'late') failing.push('turns');
  if (watcher.status === 'changed' || watcher.status === 'stale') failing.push('watcher');

  const body: Record<string, unknown> = {
    status: failing.length ? 'degraded' : 'ok',
    db: 'ok',
    ingestion: ingestion.status,
    ingestion_enforced: ingestionEnforced,
    freshest_poll_age_seconds: ingestion.status === 'unknown' ? null : ingestion.freshestPollAgeSeconds,
    threshold_seconds: INGESTION_STALE_SECONDS,
    ...(ingestion.status === 'stale' ? { stale_connections: ingestion.staleConnections } : {}),
    turns: turns.status,
    oldest_overdue_turn_seconds: turns.oldestOverdueSeconds,
    last_inbound_age_seconds: inbound,
    whatsapp_connections: sends === null ? null : { count: sends.connections, oldest_last_send_age_seconds: sends.oldestLastSendAgeSeconds },
    watcher: watcher.status,
    watcher_last_run_age_seconds: watcher.lastRunAgeSeconds,
    watcher_changed: watcher.changed,
    watcher_unreadable: watcher.unreadable,
    ...(failing.length ? { failing } : {}),
  };
  return { httpStatus: failing.length ? 503 : 200, failing, body };
}
