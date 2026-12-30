import { randomUUID } from 'node:crypto';
import { query } from '../db/client.js';
import { insertConnectionLog, storeSendCapacity, type ConnectionRow } from '../db/repositories/whatsappConnections.js';
import { raiseAlertSafely, resolveAlertSafely } from '../alerts/store.js';
import type { MetaBaseConfiguration } from '../inboxChannels/meta.js';
import { evaluateScopes, evaluateTokenDebug, graphFailureReason, readSendCapacity } from './checks.js';
import type { ConnectionGraph } from './graph.js';
import { COEXISTENCE_DISCONNECTED_TITLE } from './types.js';
import { requestCoexistenceSync } from '../inboxChannels/coexistence.js';

/**
 * saas-ES PR 3b — the health of a COEXISTENCE number (the WhatsApp Business app on the phone, also
 * connected to MAI). Docs: docs/saas/saas-es-coexistencia.md §1.3, §6 and decision 5.
 *
 * Meta announces a disconnection only through `account_update` (PARTNER_REMOVED, PRIMARY_INACTIVITY
 * after ~14 days without opening the app, ACCOUNT_OFFBOARDED…), a field that always goes to the app's
 * general webhook (Gallery's n8n), so MAI never subscribes it. MAI detects it itself:
 *  - every HOUR (operator decision 5): the token still reaches the account (debug_token + its WABA),
 *    the number is CONNECTED on CLOUD_API, and Meta still shows it on the app (is_on_biz_app);
 *  - a failed cycle counts once; TWO in a row = disconnected (an ACCOUNT_OFFBOARDED reconnects by
 *    itself in minutes, so one blip never alarms anyone);
 *  - a send that fails with a disconnection code counts at once (and brings the next check forward);
 *  - disconnected → the connection needs attention, the owner reads «Abre WhatsApp Business en tu
 *    celular para volver a conectar», and the MAI team gets the `coexistence_disconnected` alert;
 *  - a passing cycle clears the count; after a disconnection it also restores the connection and
 *    resolves the alert (MAI disconnected it, MAI reconnects it; nothing else is promoted here).
 * A transient failure (Meta down, rate limit, staging block) is recorded and never counts.
 *
 * Which values Meta returns after a real disconnection is not documented: the staging test (step 9)
 * calibrates DISCONNECTION_SEND_CODES and the checks. These rows skip the general 24 h / 6 h passes
 * of health.ts, which would demote on the first failure.
 */

export const COEXISTENCE_EVERY = '1 hour';
export const DISCONNECT_AFTER = 2;
const BATCH = 20;
const TRANSIENT = new Set(['meta_unreachable', 'rate_limited', 'staging_blocked']);
/** Meta send errors that mean the link itself is gone, not this message (calibrated in staging step 9):
 *  190 token invalid · 10/200 permission · 131005 access denied · 131031 account locked ·
 *  133000 incomplete deregistration · 133010 number not registered. */
export const DISCONNECTION_SEND_CODES: ReadonlySet<number> = new Set([190, 10, 200, 131005, 131031, 133000, 133010]);

interface CoexRow extends ConnectionRow { health_failures: number; disconnected_at: Date | null }

function record(row: Pick<ConnectionRow, 'tenant_id' | 'client_id' | 'id'>, ok: boolean | null, code: string, reason: string, detail: Record<string, unknown> = {}) {
  return insertConnectionLog({ tenantId: row.tenant_id, clientId: row.client_id, accountId: row.id, runId: randomUUID(), source: 'health_number', step: null, ok, code, reason, detail });
}

/** One failed cycle (or a disconnection send failure). Returns true when this made it disconnected. */
export async function countCoexistenceFailure(row: Pick<ConnectionRow, 'tenant_id' | 'client_id' | 'id'>, code: string, reason: string, detail: Record<string, unknown> = {}): Promise<boolean> {
  const r = await query<{ health_failures: number; disconnected_at: Date | null }>(
    `UPDATE inbox_channel_coexistence SET health_failures = health_failures + 1, updated_at = now()
      WHERE account_id = $1 AND tenant_id = $2 AND client_id = $3 RETURNING health_failures, disconnected_at`,
    [row.id, row.tenant_id, row.client_id]);
  const c = r.rows[0];
  // Already declared disconnected: still recorded, but neutral, so the owner keeps reading the
  // disconnection words (they come from the latest FAILED entry) instead of a raw check code.
  await record(row, c?.disconnected_at ? null : false, code, c?.disconnected_at ? `Sigue desconectado: ${reason}` : reason, { ...detail, failures: c?.health_failures ?? null });
  if (!c || c.disconnected_at || c.health_failures < DISCONNECT_AFTER) return false;
  const marked = await query(
    `UPDATE inbox_channel_coexistence SET disconnected_at = now(), disconnect_code = $4, updated_at = now()
      WHERE account_id = $1 AND tenant_id = $2 AND client_id = $3 AND disconnected_at IS NULL`,
    [row.id, row.tenant_id, row.client_id, code.replace(/[^a-z0-9_]/g, '_').slice(0, 60) || 'unknown']);
  if (!marked.rowCount) return false;
  await query(`UPDATE inbox_channel_accounts SET state = 'attention', health_issue = $4, updated_at = now()
    WHERE tenant_id = $1 AND client_id = $2 AND id = $3 AND state IN ('verification_pending','connected')`,
  [row.tenant_id, row.client_id, row.id, `${COEXISTENCE_DISCONNECTED_TITLE}.`]);
  // The owner's words come from the latest failure code (src/connections/types.ts ownerAttention).
  await record(row, false, 'coexistence_disconnected', `${DISCONNECT_AFTER} fallas seguidas (la última: ${code}). El dueño ve: «${COEXISTENCE_DISCONNECTED_TITLE}».`, { cause: code });
  await raiseAlertSafely({ kind: 'coexistence_disconnected', tenantId: row.tenant_id, clientId: row.client_id, subjectRef: row.id, detail: { code } });
  return true;
}

/** A passing cycle: the count goes back to 0; after a disconnection MAI declared, the connection comes back. */
async function clearCoexistenceFailures(row: CoexRow): Promise<void> {
  await query(`UPDATE inbox_channel_coexistence SET health_failures = 0, disconnected_at = NULL, disconnect_code = NULL, updated_at = now()
    WHERE account_id = $1 AND tenant_id = $2 AND client_id = $3`, [row.id, row.tenant_id, row.client_id]);
  if (!row.disconnected_at) return;
  await query(`UPDATE inbox_channel_accounts
      SET state = CASE WHEN send_verified_at IS NOT NULL THEN 'connected' ELSE 'verification_pending' END, health_issue = NULL, updated_at = now()
    WHERE tenant_id = $1 AND client_id = $2 AND id = $3 AND state = 'attention' AND health_issue = $4`,
  [row.tenant_id, row.client_id, row.id, `${COEXISTENCE_DISCONNECTED_TITLE}.`]);
  await record(row, true, 'coexistence_reconnected', 'El número volvió a estar en la app WhatsApp Business y conectado a MAI.');
  await resolveAlertSafely({ kind: 'coexistence_disconnected', tenantId: row.tenant_id, clientId: row.client_id, subjectRef: row.id });
}

/**
 * A send through a coexistence number was rejected. A disconnection code counts as a failed cycle at
 * once and brings the next hourly check forward. Never throws (a send result must not be lost).
 */
export async function noteCoexistenceSendFailure(input: { tenantId: string; clientId: string; accountId: string; metaCode: number | null }): Promise<void> {
  if (input.metaCode === null || !DISCONNECTION_SEND_CODES.has(input.metaCode)) return;
  try {
    const r = await query<{ id: string }>(
      `UPDATE inbox_channel_coexistence c SET health_checked_at = NULL
         FROM inbox_channel_accounts a
        WHERE c.account_id = $3 AND c.tenant_id = $1 AND c.client_id = $2
          AND a.id = c.account_id AND a.connection_type = 'coexistence' RETURNING c.account_id AS id`,
      [input.tenantId, input.clientId, input.accountId]);
    if (!r.rowCount) return;
    await countCoexistenceFailure({ tenant_id: input.tenantId, client_id: input.clientId, id: input.accountId }, `send_${input.metaCode}`,
      `Un envío falló con el código ${input.metaCode} de Meta, que indica desconexión. Cuenta como una revisión fallida.`, { metaCode: input.metaCode });
  } catch { /* never block the send path; the hourly check still runs */ }
}

/** Due coexistence numbers, claimed by stamping their check time first (two workers never share one). */
async function claim(): Promise<CoexRow[]> {
  return (await query<CoexRow>(
    `WITH due AS (
       SELECT c.account_id FROM inbox_channel_coexistence c
         JOIN inbox_channel_accounts a ON a.id = c.account_id AND a.tenant_id = c.tenant_id AND a.client_id = c.client_id
        WHERE a.kind = 'whatsapp' AND a.transport = 'meta' AND a.connection_type = 'coexistence' AND a.origin IS NOT NULL
          AND a.access_token_encrypted IS NOT NULL AND a.external_account_id IS NOT NULL AND a.waba_id IS NOT NULL
          AND (a.state IN ('verification_pending','connected') OR (a.state = 'attention' AND c.disconnected_at IS NOT NULL))
          AND (c.health_checked_at IS NULL OR c.health_checked_at < now() - interval '${COEXISTENCE_EVERY}')
        ORDER BY c.health_checked_at NULLS FIRST LIMIT ${BATCH}
        FOR UPDATE OF c SKIP LOCKED)
     , stamped AS (
       UPDATE inbox_channel_coexistence c SET health_checked_at = now() FROM due WHERE c.account_id = due.account_id
       RETURNING c.account_id, c.health_failures, c.disconnected_at)
     SELECT a.*, s.health_failures, s.disconnected_at AS disconnected_at
       FROM stamped s JOIN inbox_channel_accounts a ON a.id = s.account_id`)).rows;
}

/** One hourly pass over the coexistence numbers. `graphFor` builds the number's read-only client. */
export async function runCoexistenceHealthOnce(config: MetaBaseConfiguration, graphFor: (row: ConnectionRow) => ConnectionGraph | null, now: Date): Promise<number> {
  const rows = await claim();
  for (const row of rows) {
    const graph = graphFor(row);
    if (!graph) {
      await countCoexistenceFailure(row, 'token_unreadable', 'El token guardado no se puede leer con la clave de este servidor.');
      continue;
    }
    const outcome = await check(graph, config, row, now);
    if (outcome.kind !== 'ok') {
      // Transient: recorded as neutral (never counts, never replaces the owner's words).
      if (outcome.kind === 'transient') await record(row, null, outcome.code, outcome.reason);
      else await countCoexistenceFailure(row, outcome.code, outcome.reason, outcome.detail);
      continue;
    }
    await query(`UPDATE inbox_channel_accounts SET quality_rating = COALESCE($4, quality_rating), health_checked_at = now(), updated_at = now()
      WHERE tenant_id = $1 AND client_id = $2 AND id = $3`, [row.tenant_id, row.client_id, row.id, outcome.quality]);
    await record(row, true, 'coexistence_ok', 'El número sigue en la app WhatsApp Business del celular y conectado a MAI.', outcome.detail);
    await clearCoexistenceFailures(row);
    await storeSendCapacity(row, await readSendCapacity(graph, row.external_account_id!));
  }
  return rows.length;
}

type CheckOutcome =
  | { kind: 'ok'; quality: string | null; detail: Record<string, unknown> }
  | { kind: 'fail' | 'transient'; code: string; reason: string; detail: Record<string, unknown> };

async function check(graph: ConnectionGraph, config: MetaBaseConfiguration, row: ConnectionRow, now: Date): Promise<CheckOutcome> {
  const debug = evaluateTokenDebug(await graph.debugToken(), config.appId, now);
  const failed = debug.result.status !== 'ok' ? debug.result : debug.facts ? evaluateScopes(debug.facts, row.waba_id!) : null;
  if (failed) {
    if (failed.code === 'app_credentials_rejected' || TRANSIENT.has(failed.code)) return { kind: 'transient', code: failed.code, reason: failed.reason, detail: {} };
    return { kind: 'fail', code: failed.code, reason: failed.reason, detail: {} };
  }
  const phone = await graph.get(row.external_account_id!, { fields: 'id,status,platform_type,quality_rating' });
  if (!phone.ok) {
    const f = graphFailureReason(phone, 'leer el número');
    return { kind: TRANSIENT.has(f.code) ? 'transient' : 'fail', code: f.code, reason: f.reason, detail: {} };
  }
  const biz = await graph.get(row.external_account_id!, { fields: 'is_on_biz_app' });
  if (!biz.ok) {
    const f = graphFailureReason(biz, 'leer si el número sigue en la app');
    return { kind: TRANSIENT.has(f.code) ? 'transient' : 'fail', code: f.code, reason: f.reason, detail: {} };
  }
  const status = typeof phone.body.status === 'string' ? phone.body.status : null;
  const platform = typeof phone.body.platform_type === 'string' ? phone.body.platform_type : null;
  const onApp = biz.body.is_on_biz_app === true;
  const detail = { status, platformType: platform, onBizApp: onApp };
  if (!onApp) return { kind: 'fail', code: 'coexistence_off', reason: 'Meta ya no muestra el número en la app WhatsApp Business del celular.', detail };
  if (platform !== 'CLOUD_API' || status !== 'CONNECTED') return { kind: 'fail', code: 'number_not_connected', reason: 'El número dejó de estar activo en Meta.', detail };
  const quality = typeof phone.body.quality_rating === 'string' ? phone.body.quality_rating.slice(0, 20) : null;
  return { kind: 'ok', quality, detail: { ...detail, qualityRating: quality } };
}

/**
 * The contacts + history sync: Meta allows it ONCE, within 24 h of the signup. The signup asks right
 * after saving (best effort); this sweep (every health cycle, 15 min) asks for any connection still
 * 'not_requested', and past the 24 h marks it expired without calling Meta (requestCoexistenceSync).
 * Returns how many connections it looked at.
 */
export async function sweepCoexistenceSync(graphFor: (row: ConnectionRow) => ConnectionGraph | null): Promise<number> {
  const rows = (await query<ConnectionRow>(
    `SELECT a.* FROM inbox_channel_coexistence c
       JOIN inbox_channel_accounts a ON a.id = c.account_id AND a.tenant_id = c.tenant_id AND a.client_id = c.client_id
      WHERE a.connection_type = 'coexistence' AND a.state IN ('verification_pending','connected')
        AND a.access_token_encrypted IS NOT NULL AND a.external_account_id IS NOT NULL
        AND (c.contacts_state = 'not_requested' OR c.history_state = 'not_requested')
      ORDER BY c.authorized_at LIMIT ${BATCH}`)).rows;
  for (const row of rows) {
    const graph = graphFor(row);
    if (!graph) continue;
    try {
      const states = await requestCoexistenceSync({ tenantId: row.tenant_id, clientId: row.client_id, accountId: row.id, phoneNumberId: row.external_account_id!, graph });
      await record(row, true, 'coexistence_sync_requested', 'Se pidió a Meta la lista de contactos y el historial del celular (una sola vez).', states);
    } catch { /* the next cycle looks again; the claim inside never sends twice */ }
  }
  return rows.length;
}
