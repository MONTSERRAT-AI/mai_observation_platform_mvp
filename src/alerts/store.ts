import { query } from '../db/client.js';
import { isStagingEnv } from '../egress.js';
import { logger } from '../logger.js';
import { ALERT_KINDS, isAlertKind, type AlertKind, type AlertSeverity } from './catalog.js';

/**
 * saas-2.7 — business alerts (design saas-1 §12.1): raise, resolve, acknowledge and read.
 *
 * One OPEN row per incident (its dedupe key: kind + tenant + client + subject). Raising an alert
 * that is already open counts a repeat (count, last_at) instead of adding a row, so an alert never
 * repeats in the panel. Email is the notifier's job (src/alerts/notify.ts), with the cooldown.
 *
 * Who raises: the worker loops (connection health, the entry watcher, the health monitor) and the
 * native entry (unknown numbers). Raising must never break its caller: `raiseAlertSafely` swallows
 * and logs (by name only — a pg error could echo a parameter).
 */

export interface RaiseAlertInput {
  kind: AlertKind;
  tenantId?: string | null;
  clientId?: string | null;
  /** Our id or a Meta business-asset id. Never a customer's phone, name or message. */
  subjectRef: string;
  /** Safe facts only: codes, counts, URL kinds. Strings are cut to 120 characters. */
  detail?: Record<string, unknown>;
  severity?: AlertSeverity;
  /** Email only once the open alert has counted this many repeats (default 1). */
  notifyThreshold?: number;
}

export interface RaisedAlert {
  id: string;
  opened: boolean;
  count: number;
}

export function dedupeKey(kind: string, tenantId: string | null | undefined, clientId: string | null | undefined, subjectRef: string): string {
  return `${kind}|${tenantId ?? '-'}|${clientId ?? '-'}|${subjectRef}`;
}

const SAFE_KEY = /^[a-zA-Z][a-zA-Z0-9_]{0,39}$/;

/** Keeps only primitives (and short arrays of them) under simple keys. */
export function safeDetail(detail: Record<string, unknown> = {}): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const prim = (v: unknown): unknown =>
    typeof v === 'string' ? v.slice(0, 120) : typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'boolean' || v === null ? v : undefined;
  for (const [k, v] of Object.entries(detail).slice(0, 20)) {
    if (!SAFE_KEY.test(k)) continue;
    if (Array.isArray(v)) {
      const arr = v.slice(0, 20).map(prim).filter((x) => x !== undefined);
      out[k] = arr;
      continue;
    }
    const p = prim(v);
    if (p !== undefined) out[k] = p;
  }
  return out;
}

export function alertEnvironment(env: NodeJS.ProcessEnv = process.env): 'production' | 'staging' {
  return isStagingEnv(env) ? 'staging' : 'production';
}

export async function raiseAlert(input: RaiseAlertInput): Promise<RaisedAlert> {
  if (!isAlertKind(input.kind)) throw new Error('unknown alert kind');
  if (input.clientId && !input.tenantId) throw new Error('an alert with a client needs its tenant');
  const subject = String(input.subjectRef).slice(0, 200);
  if (!subject) throw new Error('an alert needs a subject');
  const spec = ALERT_KINDS[input.kind];
  const key = dedupeKey(input.kind, input.tenantId, input.clientId, subject);
  const r = await query<{ id: string; opened: boolean; count: number }>(
    `INSERT INTO ops_alerts (tenant_id, client_id, kind, severity, subject_ref, dedupe_key, detail, notify_threshold, environment)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9)
     ON CONFLICT (dedupe_key) WHERE resolved_at IS NULL DO UPDATE
       SET last_at = now(), count = ops_alerts.count + 1, detail = EXCLUDED.detail, severity = EXCLUDED.severity
     RETURNING id, (xmax = 0) AS opened, count`,
    [input.tenantId ?? null, input.clientId ?? null, input.kind, input.severity ?? spec.severity, subject, key,
      JSON.stringify(safeDetail(input.detail)), Math.max(1, Math.floor(input.notifyThreshold ?? 1)), alertEnvironment()],
  );
  const row = r.rows[0];
  if (row.opened) logger.warn({ event: 'ops_alert', kind: input.kind, alertId: row.id }, `alert opened: ${input.kind}`);
  return { id: row.id, opened: row.opened, count: row.count };
}

/** Never throws: an alert that cannot be stored is logged and the caller carries on. */
export async function raiseAlertSafely(input: RaiseAlertInput): Promise<RaisedAlert | null> {
  try {
    return await raiseAlert(input);
  } catch (err) {
    logger.warn({ event: 'ops_alert_failed', kind: input.kind, err: err instanceof Error ? err.name : 'unknown' }, 'could not store alert');
    return null;
  }
}

/** Closes the open alert of this incident, when there is one (its condition cleared). */
export async function resolveAlert(input: { kind: AlertKind; tenantId?: string | null; clientId?: string | null; subjectRef: string; reason?: 'cleared' | 'quiet' }): Promise<boolean> {
  const key = dedupeKey(input.kind, input.tenantId, input.clientId, String(input.subjectRef).slice(0, 200));
  const r = await query(`UPDATE ops_alerts SET resolved_at = now(), resolved_reason = $2 WHERE dedupe_key = $1 AND resolved_at IS NULL`, [key, input.reason ?? 'cleared']);
  return (r.rowCount ?? 0) > 0;
}

export async function resolveAlertSafely(input: Parameters<typeof resolveAlert>[0]): Promise<void> {
  try {
    await resolveAlert(input);
  } catch (err) {
    logger.warn({ event: 'ops_alert_failed', kind: input.kind, err: err instanceof Error ? err.name : 'unknown' }, 'could not resolve alert');
  }
}

/** Event-type alerts (no condition to clear) close themselves after this long without a repeat. */
export async function resolveQuietAlerts(kinds: AlertKind[], quietHours = 24): Promise<number> {
  const r = await query(
    `UPDATE ops_alerts SET resolved_at = now(), resolved_reason = 'quiet'
      WHERE resolved_at IS NULL AND kind = ANY($1::text[]) AND last_at < now() - make_interval(hours => $2)`,
    [kinds, quietHours],
  );
  return r.rowCount ?? 0;
}

export interface AlertRow {
  id: string;
  tenant_id: string | null;
  client_id: string | null;
  client_name: string | null;
  kind: string;
  severity: AlertSeverity;
  subject_ref: string;
  detail: Record<string, unknown>;
  first_at: Date;
  last_at: Date;
  count: number;
  notify_threshold: number;
  last_notified_at: Date | null;
  acknowledged_by: string | null;
  acknowledged_by_name: string | null;
  acknowledged_at: Date | null;
  resolved_at: Date | null;
  resolved_reason: string | null;
  environment: string;
  emails_sent: number;
}

/**
 * The alerts a viewer may see: its tenant's, plus the installation-wide ones (tenant NULL) when
 * `includeInstallation` (platform administrators only — decided by the caller). Open first.
 */
export async function listAlerts(input: { tenantId: string; includeInstallation: boolean; limit?: number; openOnly?: boolean }): Promise<AlertRow[]> {
  const r = await query<AlertRow>(
    `SELECT a.id, a.tenant_id, a.client_id, c.name AS client_name, a.kind, a.severity, a.subject_ref, a.detail,
            a.first_at, a.last_at, a.count, a.notify_threshold, a.last_notified_at, a.acknowledged_by,
            u.name AS acknowledged_by_name, a.acknowledged_at, a.resolved_at, a.resolved_reason, a.environment,
            (SELECT count(*)::int FROM ops_alert_notifications n WHERE n.alert_id = a.id AND n.status = 'sent') AS emails_sent
       FROM ops_alerts a
       LEFT JOIN clients c ON c.id = a.client_id AND c.tenant_id = a.tenant_id
       LEFT JOIN "user" u ON u.id = a.acknowledged_by
      WHERE (a.tenant_id = $1 OR ($2::boolean AND a.tenant_id IS NULL))
        AND ($4::boolean = false OR a.resolved_at IS NULL)
      ORDER BY (a.resolved_at IS NULL) DESC, a.last_at DESC
      LIMIT $3`,
    [input.tenantId, input.includeInstallation, Math.min(Math.max(input.limit ?? 50, 1), 200), input.openOnly ?? false],
  );
  return r.rows;
}

export type AlertActionResult = { ok: true } | { ok: false; code: 'not_found' | 'already' };

/**
 * «Visto»: the alert stays open (it keeps counting) but no more reminder emails go out.
 * «Cerrar»: resolves it by hand. Both are scoped exactly like listAlerts.
 */
export async function actOnAlert(input: { alertId: string; tenantId: string; includeInstallation: boolean; userId: string; action: 'acknowledge' | 'resolve' }): Promise<AlertActionResult> {
  const sql = input.action === 'acknowledge'
    ? `UPDATE ops_alerts SET acknowledged_at = now(), acknowledged_by = $4
        WHERE id = $1 AND (tenant_id = $2 OR ($3::boolean AND tenant_id IS NULL)) AND resolved_at IS NULL AND acknowledged_at IS NULL`
    : `UPDATE ops_alerts SET resolved_at = now(), resolved_reason = 'manual',
              acknowledged_at = COALESCE(acknowledged_at, now()), acknowledged_by = COALESCE(acknowledged_by, $4)
        WHERE id = $1 AND (tenant_id = $2 OR ($3::boolean AND tenant_id IS NULL)) AND resolved_at IS NULL`;
  const r = await query(sql, [input.alertId, input.tenantId, input.includeInstallation, input.userId]);
  if ((r.rowCount ?? 0) > 0) return { ok: true };
  const exists = await query(`SELECT 1 FROM ops_alerts WHERE id = $1 AND (tenant_id = $2 OR ($3::boolean AND tenant_id IS NULL))`,
    [input.alertId, input.tenantId, input.includeInstallation]);
  return { ok: false, code: (exists.rowCount ?? 0) > 0 ? 'already' : 'not_found' };
}
