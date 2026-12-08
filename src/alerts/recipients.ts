import type { PoolClient } from 'pg';
import { query, withTransaction } from '../db/client.js';
import { alertEnvironment } from './store.js';

/**
 * saas-2.7 — who receives the alert emails (operator decision at stop point A: a table edited in
 * MAI, not a Railway variable).
 *
 *  - scope 'mai_team': receives EVERY alert (installation-wide and every client's). Edited from the
 *    «Alertas» page by MAI's platform administrators only (web/lib/alertsView.ts), because these
 *    addresses see alerts of every tenant.
 *  - scope 'client': receives only that client's alerts. Ready here and in the notifier, with no
 *    owner screen yet; in staging it is never emailed (src/egress.ts).
 *  - Every addition and removal writes ops_alert_recipients_audit (insert-only) in the SAME
 *    transaction: who, when, which address, which scope.
 * Addresses are stored lower-case; one per scope target.
 */

export type RecipientScope = 'mai_team' | 'client';

export interface AlertRecipient {
  id: string;
  scope: RecipientScope;
  tenant_id: string | null;
  client_id: string | null;
  email: string;
  created_at: Date;
  created_by_name: string | null;
}

export interface RecipientAuditRow {
  id: string;
  created_at: Date;
  action: 'added' | 'removed';
  scope: RecipientScope;
  client_id: string | null;
  email: string;
  actor_name: string | null;
  environment: string;
}

export type RecipientTarget = { scope: 'mai_team' } | { scope: 'client'; tenantId: string; clientId: string };
export interface Actor {
  userId: string | null;
}

const EMAIL_RE = /^[^\s@<>"]{1,64}@[a-z0-9.-]{1,190}\.[a-z]{2,24}$/;

/** Lower-cased, trimmed address, or null when it is not a plain address. */
export function normalizeRecipientEmail(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const v = raw.trim().toLowerCase();
  return v.length <= 254 && EMAIL_RE.test(v) ? v : null;
}

const targetCols = (t: RecipientTarget): [RecipientScope, string | null, string | null] =>
  t.scope === 'mai_team' ? ['mai_team', null, null] : ['client', t.tenantId, t.clientId];

export async function listRecipients(target: RecipientTarget): Promise<AlertRecipient[]> {
  const [scope, tenantId, clientId] = targetCols(target);
  return (await query<AlertRecipient>(
    `SELECT r.id, r.scope, r.tenant_id, r.client_id, r.email, r.created_at, u.name AS created_by_name
       FROM ops_alert_recipients r LEFT JOIN "user" u ON u.id = r.created_by
      WHERE r.scope = $1 AND r.tenant_id IS NOT DISTINCT FROM $2::uuid AND r.client_id IS NOT DISTINCT FROM $3::uuid
      ORDER BY r.created_at, r.email`,
    [scope, tenantId, clientId],
  )).rows;
}

async function audit(db: PoolClient, actor: Actor, action: 'added' | 'removed', r: { id: string; scope: RecipientScope; tenant_id: string | null; client_id: string | null; email: string }): Promise<void> {
  await db.query(
    `INSERT INTO ops_alert_recipients_audit (environment, actor_user_id, actor_name, action, recipient_id, scope, tenant_id, client_id, email)
     VALUES ($1, $2, (SELECT left(name, 200) FROM "user" WHERE id = $2), $3, $4, $5, $6, $7, $8)`,
    [alertEnvironment(), actor.userId, action, r.id, r.scope, r.tenant_id, r.client_id, r.email],
  );
}

export type AddRecipientResult =
  | { ok: true; recipient: { id: string; email: string } }
  | { ok: false; code: 'invalid_email' | 'duplicate' | 'client_not_found' };

export async function addRecipient(target: RecipientTarget, rawEmail: unknown, actor: Actor): Promise<AddRecipientResult> {
  const email = normalizeRecipientEmail(rawEmail);
  if (!email) return { ok: false, code: 'invalid_email' };
  const [scope, tenantId, clientId] = targetCols(target);
  return withTransaction(async (db) => {
    if (scope === 'client') {
      const c = await db.query(`SELECT 1 FROM clients WHERE id = $1 AND tenant_id = $2`, [clientId, tenantId]);
      if (!c.rowCount) return { ok: false, code: 'client_not_found' } as const;
    }
    const ins = await db.query<{ id: string; scope: RecipientScope; tenant_id: string | null; client_id: string | null; email: string }>(
      `INSERT INTO ops_alert_recipients (scope, tenant_id, client_id, email, created_by)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT DO NOTHING
       RETURNING id, scope, tenant_id, client_id, email`,
      [scope, tenantId, clientId, email, actor.userId],
    );
    if (!ins.rows[0]) return { ok: false, code: 'duplicate' } as const;
    await audit(db, actor, 'added', ins.rows[0]);
    return { ok: true, recipient: { id: ins.rows[0].id, email } } as const;
  });
}

/** Removes one recipient of `target` (a recipient of another target is "not found"). */
export async function removeRecipient(target: RecipientTarget, recipientId: string, actor: Actor): Promise<boolean> {
  const [scope, tenantId, clientId] = targetCols(target);
  return withTransaction(async (db) => {
    const del = await db.query<{ id: string; scope: RecipientScope; tenant_id: string | null; client_id: string | null; email: string }>(
      `DELETE FROM ops_alert_recipients
        WHERE id = $1 AND scope = $2 AND tenant_id IS NOT DISTINCT FROM $3::uuid AND client_id IS NOT DISTINCT FROM $4::uuid
        RETURNING id, scope, tenant_id, client_id, email`,
      [recipientId, scope, tenantId, clientId],
    );
    if (!del.rows[0]) return false;
    await audit(db, actor, 'removed', del.rows[0]);
    return true;
  });
}

export async function listRecipientAudit(target: RecipientTarget, limit = 20): Promise<RecipientAuditRow[]> {
  const [scope, tenantId, clientId] = targetCols(target);
  return (await query<RecipientAuditRow>(
    `SELECT id, created_at, action, scope, client_id, email, actor_name, environment
       FROM ops_alert_recipients_audit
      WHERE scope = $1 AND tenant_id IS NOT DISTINCT FROM $2::uuid AND client_id IS NOT DISTINCT FROM $3::uuid
      ORDER BY created_at DESC, id
      LIMIT $4`,
    [scope, tenantId, clientId, Math.min(Math.max(limit, 1), 100)],
  )).rows;
}

export interface AlertAudiences {
  mai_team: string[];
  client: string[];
}

/**
 * The addresses one alert goes to, as two separate audiences (each gets its own email, so a client's
 * recipient never sees the MAI team's addresses). `includeClientScope` is false in staging.
 */
export async function recipientsForAlert(alert: { tenant_id: string | null; client_id: string | null }, opts: { includeClientScope: boolean }): Promise<AlertAudiences> {
  const rows = (await query<{ scope: RecipientScope; email: string }>(
    `SELECT scope, email FROM ops_alert_recipients
      WHERE scope = 'mai_team'
         OR ($3 AND scope = 'client' AND client_id = $2::uuid AND tenant_id = $1::uuid)
      ORDER BY email`,
    [alert.tenant_id, alert.client_id, opts.includeClientScope],
  )).rows;
  return {
    mai_team: rows.filter((r) => r.scope === 'mai_team').map((r) => r.email),
    client: rows.filter((r) => r.scope === 'client').map((r) => r.email),
  };
}

/** SQL fragment for the notifier's claim: the alert `a` has at least one recipient. */
export function hasRecipientSql(includeClientScope: boolean): string {
  return includeClientScope
    ? `EXISTS (SELECT 1 FROM ops_alert_recipients r WHERE r.scope = 'mai_team' OR (r.scope = 'client' AND r.client_id = a.client_id AND r.tenant_id = a.tenant_id))`
    : `EXISTS (SELECT 1 FROM ops_alert_recipients r WHERE r.scope = 'mai_team')`;
}
