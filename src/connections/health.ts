import { randomUUID } from 'node:crypto';
import { query } from '../db/client.js';
import { decrypt } from '../crypto.js';
import { logger } from '../logger.js';
import { readMetaBaseConfiguration } from '../inboxChannels/meta.js';
import { insertConnectionLog, storeSendCapacity, type ConnectionRow } from '../db/repositories/whatsappConnections.js';
import { evaluateScopes, evaluateTokenDebug, graphFailureReason, QUALITY_LABEL, readSendCapacity, SEND_CAPACITY_STAFF } from './checks.js';
import { createConnectionGraph } from './graph.js';
import { raiseAlertSafely, resolveAlertSafely } from '../alerts/store.js';
import { runCoexistenceHealthOnce, sweepCoexistenceSync } from './coexistenceHealth.js';

/**
 * saas-2.4 — connection health (design saas-1 §4.5), in the worker.
 *  - TOKEN, daily: debug_token. Invalid, revoked, expired, another app or a lost permission →
 *    «requiere atención». Expiring within 7 days → a notice (health_issue), state unchanged.
 *  - NUMBER, every 6 hours: the number's status and quality. Not CONNECTED → «requiere atención»;
 *    quality RED → a notice. Display name/phone/quality are refreshed. saas-ES follow-up: also the
 *    SENDING CAPACITY (Meta's health_status: e.g. no payment method), stored on the connection and
 *    shown to the Dueño; it never demotes (replies still go out) and is logged only when it changes.
 * Every result is recorded in inbox_channel_connection_log and shown on the page. saas-2.7: a
 * demotion raises the `connection_attention` alert and an expiring token `token_expiring`; each
 * resolves itself when its condition clears (see resolveClearedConnectionAlerts). Health only ever demotes: a connection leaves «requiere atención» when MAI
 * staff re-check it from the page. A transient failure (Meta down, rate limit, staging block) is
 * recorded but never changes the state.
 *
 * saas-ES 3b: coexistence numbers (the WhatsApp Business app on the phone) are checked HOURLY by
 * src/connections/coexistenceHealth.ts (two failed cycles = disconnected) and skip these two passes.
 *
 * Without the base Meta variables a cycle returns at once: no SQL, no call (production today).
 * Only connections created by this piece (origin set) with a stored token are checked.
 */

const DEFAULT_INTERVAL_SECONDS = 15 * 60;
const TOKEN_EVERY = '24 hours';
const NUMBER_EVERY = '6 hours';
const BATCH = 20;
const TRANSIENT = new Set(['meta_unreachable', 'rate_limited', 'staging_blocked']);

let handle: NodeJS.Timeout | null = null;
let running = false;

/** Claims due rows by stamping their check time first, so two workers never check the same one. */
async function claim(kind: 'token' | 'number'): Promise<ConnectionRow[]> {
  const col = kind === 'token' ? 'health_token_checked_at' : 'health_number_checked_at';
  const every = kind === 'token' ? TOKEN_EVERY : NUMBER_EVERY;
  return (await query<ConnectionRow>(
    `UPDATE inbox_channel_accounts a SET ${col}=now(), health_checked_at=now()
      WHERE a.id IN (
        SELECT id FROM inbox_channel_accounts
         WHERE kind='whatsapp' AND transport='meta' AND origin IS NOT NULL AND access_token_encrypted IS NOT NULL
           AND external_account_id IS NOT NULL AND state IN ('verification_pending','connected')
           AND connection_type <> 'coexistence'
           AND (${col} IS NULL OR ${col} < now() - interval '${every}')
         ORDER BY ${col} NULLS FIRST LIMIT ${BATCH}
         FOR UPDATE SKIP LOCKED)
      RETURNING a.*`)).rows;
}

async function demote(row: ConnectionRow, reason: string, code: string): Promise<void> {
  await query(`UPDATE inbox_channel_accounts SET state='attention', health_issue=$4, updated_at=now()
    WHERE tenant_id=$1 AND client_id=$2 AND id=$3 AND state IN ('verification_pending','connected')`,
  [row.tenant_id, row.client_id, row.id, reason.slice(0, 500)]);
  await raiseAlertSafely({ kind: 'connection_attention', tenantId: row.tenant_id, clientId: row.client_id, subjectRef: row.id, detail: { code } });
}

/**
 * saas-2.7: closes `connection_attention` alerts whose connection left «requiere atención» (MAI staff
 * re-checked it) or no longer exists. Runs every health cycle.
 */
export async function resolveClearedConnectionAlerts(): Promise<number> {
  const r = await query(
    `UPDATE ops_alerts a SET resolved_at = now(), resolved_reason = 'cleared'
      WHERE a.kind = 'connection_attention' AND a.resolved_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM inbox_channel_accounts c
                         WHERE c.id::text = a.subject_ref AND c.tenant_id = a.tenant_id AND c.client_id = a.client_id AND c.state = 'attention')`);
  return r.rowCount ?? 0;
}
/** Token notices start «El token», number notices «La calidad»: each kind replaces only its own. */
async function notice(row: ConnectionRow, issue: string | null, kind: 'token' | 'number'): Promise<void> {
  await query(`UPDATE inbox_channel_accounts
      SET health_issue = CASE WHEN $4::text IS NOT NULL THEN $4::text WHEN health_issue LIKE $5 THEN NULL ELSE health_issue END, updated_at=now()
    WHERE tenant_id=$1 AND client_id=$2 AND id=$3 AND state IN ('verification_pending','connected')`,
  [row.tenant_id, row.client_id, row.id, issue, kind === 'token' ? 'El token%' : 'La calidad%']);
}

function record(row: ConnectionRow, source: 'health_token' | 'health_number', ok: boolean, code: string, reason: string, detail: Record<string, unknown> = {}) {
  return insertConnectionLog({ tenantId: row.tenant_id, clientId: row.client_id, accountId: row.id, runId: randomUUID(), source, step: null, ok, code, reason, detail });
}

export async function runConnectionHealthOnce(opts: { fetcher?: typeof fetch; now?: Date; env?: NodeJS.ProcessEnv } = {}): Promise<{ token: number; number: number; coexistence: number }> {
  const config = readMetaBaseConfiguration(opts.env ?? process.env);
  if (!config) return { token: 0, number: 0, coexistence: 0 };
  const now = opts.now ?? new Date();
  const graphFor = (row: ConnectionRow) => {
    try {
      return createConnectionGraph({ config, token: decrypt(row.access_token_encrypted!), phoneNumberId: row.external_account_id!, fetcher: opts.fetcher });
    } catch {
      return null;
    }
  };

  const tokens = await claim('token');
  for (const row of tokens) {
    const graph = graphFor(row);
    if (!graph) {
      const reason = 'El token guardado no se puede leer con la clave de este servidor. Pega un token nuevo.';
      await record(row, 'health_token', false, 'token_unreadable', reason);
      await demote(row, reason, 'token_unreadable');
      continue;
    }
    const r = await graph.debugToken();
    const evaluated = evaluateTokenDebug(r, config.appId, now);
    const scopeFail = evaluated.facts && row.waba_id ? evaluateScopes(evaluated.facts, row.waba_id) : null;
    const failed = evaluated.result.status !== 'ok' ? evaluated.result : scopeFail;
    if (failed) {
      await record(row, 'health_token', false, failed.code, failed.reason);
      if (!TRANSIENT.has(failed.code) && failed.code !== 'app_credentials_rejected') await demote(row, failed.reason, failed.code);
      continue;
    }
    const expiring = evaluated.result.code === 'token_expiring';
    await record(row, 'health_token', true, evaluated.result.code, evaluated.result.reason, evaluated.result.detail);
    const at = evaluated.facts?.expiresAt;
    await notice(row, expiring && at ? `El token vence el ${at.toLocaleDateString('es-CO', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' })}. Genera uno nuevo antes de esa fecha.` : null, 'token');
    const tokenAlert = { kind: 'token_expiring' as const, tenantId: row.tenant_id, clientId: row.client_id, subjectRef: row.id };
    if (expiring) await raiseAlertSafely({ ...tokenAlert, detail: { daysLeft: at ? Math.max(0, Math.floor((at.getTime() - now.getTime()) / 86_400_000)) : null } });
    else await resolveAlertSafely(tokenAlert);
  }

  const numbers = await claim('number');
  for (const row of numbers) {
    const graph = graphFor(row);
    if (!graph) continue; // the token pass records it
    const r = await graph.get(row.external_account_id!, { fields: 'id,display_phone_number,verified_name,quality_rating,platform_type,status' });
    if (!r.ok) {
      const f = graphFailureReason(r, 'leer el número');
      await record(row, 'health_number', false, f.code, f.reason);
      if (!TRANSIENT.has(f.code)) await demote(row, f.reason, f.code);
      continue;
    }
    const status = typeof r.body.status === 'string' ? r.body.status : null;
    const quality = typeof r.body.quality_rating === 'string' ? r.body.quality_rating : null;
    const detail = { status, qualityRating: quality, platformType: r.body.platform_type ?? null };
    await query(`UPDATE inbox_channel_accounts SET quality_rating=$4, verified_name=COALESCE($5,verified_name), display_phone=COALESCE($6,display_phone), updated_at=now()
      WHERE tenant_id=$1 AND client_id=$2 AND id=$3`,
    [row.tenant_id, row.client_id, row.id, quality?.slice(0, 20) ?? null,
      typeof r.body.verified_name === 'string' ? r.body.verified_name.slice(0, 160) : null,
      typeof r.body.display_phone_number === 'string' ? r.body.display_phone_number.slice(0, 40) : null]);
    if (status !== 'CONNECTED' || r.body.platform_type !== 'CLOUD_API') {
      const reason = 'El número dejó de estar activo en Meta. MAI no puede enviar por él hasta que se reactive.';
      await record(row, 'health_number', false, 'number_not_connected', reason, detail);
      await demote(row, reason, 'number_not_connected');
      continue;
    }
    const red = quality === 'RED';
    const reason = red ? 'La calidad del número está en riesgo: Meta puede limitar los envíos.' : `Número activo. Calidad: ${QUALITY_LABEL[quality ?? 'UNKNOWN'] ?? 'sin calificar'}.`;
    await record(row, 'health_number', true, red ? 'quality_red' : 'number_ok', reason, detail);
    await notice(row, red ? 'La calidad del número está en riesgo: Meta puede limitar los envíos.' : null, 'number');
    const capacity = await readSendCapacity(graph, row.external_account_id!);
    if (capacity && (capacity.code !== row.send_capacity || !row.send_capacity_checked_at)) {
      const blocked = capacity.code === 'payment_method' || capacity.code === 'blocked';
      await record(row, 'health_number', !blocked, capacity.code ? `send_${capacity.code}` : 'send_available',
        capacity.code ? SEND_CAPACITY_STAFF[capacity.code] : 'Meta deja que el negocio inicie conversaciones.', { sendCapacity: capacity.code ?? 'available', errors: capacity.errors });
    }
    await storeSendCapacity(row, capacity);
  }
  await sweepCoexistenceSync(graphFor);
  const coexistence = await runCoexistenceHealthOnce(config, graphFor, now);
  await resolveClearedConnectionAlerts();
  return { token: tokens.length, number: numbers.length, coexistence };
}

async function cycle(): Promise<void> {
  if (running) return;
  running = true;
  try {
    const n = await runConnectionHealthOnce();
    if (n.token || n.number || n.coexistence) logger.info(n, 'whatsapp connection health checked');
  } catch (err) {
    // Never the error object: a pg error could echo a parameter.
    logger.warn({ err: err instanceof Error ? err.name : 'unknown' }, 'whatsapp connection health cycle failed; will retry next cycle');
  } finally {
    running = false;
  }
}

export function startConnectionHealth(env: NodeJS.ProcessEnv = process.env): void {
  if (handle) return;
  const secs = Number(env.WHATSAPP_HEALTH_INTERVAL_SECONDS) || DEFAULT_INTERVAL_SECONDS;
  handle = setInterval(() => void cycle(), secs * 1000);
  handle.unref();
  logger.info({ intervalSeconds: secs, configured: readMetaBaseConfiguration(env) !== null }, 'whatsapp connection health started');
}

export function stopConnectionHealth(): void {
  if (handle) {
    clearInterval(handle);
    handle = null;
  }
}
