import { randomUUID } from 'node:crypto';
import { query } from '../db/client.js';
import { decrypt } from '../crypto.js';
import { logger } from '../logger.js';
import { readMetaBaseConfiguration } from '../inboxChannels/meta.js';
import { insertConnectionLog, type ConnectionRow } from '../db/repositories/whatsappConnections.js';
import { evaluateScopes, evaluateTokenDebug, graphFailureReason, QUALITY_LABEL } from './checks.js';
import { createConnectionGraph } from './graph.js';

/**
 * saas-2.4 — connection health (design saas-1 §4.5), in the worker.
 *  - TOKEN, daily: debug_token. Invalid, revoked, expired, another app or a lost permission →
 *    «requiere atención». Expiring within 7 days → a notice (health_issue), state unchanged.
 *  - NUMBER, every 6 hours: the number's status and quality. Not CONNECTED → «requiere atención»;
 *    quality RED → a notice. Display name/phone/quality are refreshed.
 * Every result is recorded in inbox_channel_connection_log and shown on the page; the ALERTS for
 * them are piece 2.7. Health only ever demotes: a connection leaves «requiere atención» when MAI
 * staff re-check it from the page. A transient failure (Meta down, rate limit, staging block) is
 * recorded but never changes the state.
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
           AND (${col} IS NULL OR ${col} < now() - interval '${every}')
         ORDER BY ${col} NULLS FIRST LIMIT ${BATCH}
         FOR UPDATE SKIP LOCKED)
      RETURNING a.*`)).rows;
}

async function demote(row: ConnectionRow, reason: string): Promise<void> {
  await query(`UPDATE inbox_channel_accounts SET state='attention', health_issue=$4, updated_at=now()
    WHERE tenant_id=$1 AND client_id=$2 AND id=$3 AND state IN ('verification_pending','connected')`,
  [row.tenant_id, row.client_id, row.id, reason.slice(0, 500)]);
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

export async function runConnectionHealthOnce(opts: { fetcher?: typeof fetch; now?: Date; env?: NodeJS.ProcessEnv } = {}): Promise<{ token: number; number: number }> {
  const config = readMetaBaseConfiguration(opts.env ?? process.env);
  if (!config) return { token: 0, number: 0 };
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
      await demote(row, reason);
      continue;
    }
    const r = await graph.debugToken();
    const evaluated = evaluateTokenDebug(r, config.appId, now);
    const scopeFail = evaluated.facts && row.waba_id ? evaluateScopes(evaluated.facts, row.waba_id) : null;
    const failed = evaluated.result.status !== 'ok' ? evaluated.result : scopeFail;
    if (failed) {
      await record(row, 'health_token', false, failed.code, failed.reason);
      if (!TRANSIENT.has(failed.code) && failed.code !== 'app_credentials_rejected') await demote(row, failed.reason);
      continue;
    }
    const expiring = evaluated.result.code === 'token_expiring';
    await record(row, 'health_token', true, evaluated.result.code, evaluated.result.reason, evaluated.result.detail);
    const at = evaluated.facts?.expiresAt;
    await notice(row, expiring && at ? `El token vence el ${at.toLocaleDateString('es-CO', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' })}. Genera uno nuevo antes de esa fecha.` : null, 'token');
  }

  const numbers = await claim('number');
  for (const row of numbers) {
    const graph = graphFor(row);
    if (!graph) continue; // the token pass records it
    const r = await graph.get(row.external_account_id!, { fields: 'id,display_phone_number,verified_name,quality_rating,platform_type,status' });
    if (!r.ok) {
      const f = graphFailureReason(r, 'leer el número');
      await record(row, 'health_number', false, f.code, f.reason);
      if (!TRANSIENT.has(f.code)) await demote(row, f.reason);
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
      const reason = `El número dejó de estar activo en Meta (estado: ${status ?? 'sin dato'}). MAI no puede enviar por él hasta que se reactive.`;
      await record(row, 'health_number', false, 'number_not_connected', reason, detail);
      await demote(row, reason);
      continue;
    }
    const red = quality === 'RED';
    const reason = red ? 'La calidad del número está en rojo: Meta puede limitar los envíos.' : `Número activo. Calidad: ${quality ? QUALITY_LABEL[quality] ?? quality : 'sin dato'}.`;
    await record(row, 'health_number', true, red ? 'quality_red' : 'number_ok', reason, detail);
    await notice(row, red ? `La calidad del número está en rojo: Meta puede limitar los envíos.` : null, 'number');
  }
  return { token: tokens.length, number: numbers.length };
}

async function cycle(): Promise<void> {
  if (running) return;
  running = true;
  try {
    const n = await runConnectionHealthOnce();
    if (n.token || n.number) logger.info(n, 'whatsapp connection health checked');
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
