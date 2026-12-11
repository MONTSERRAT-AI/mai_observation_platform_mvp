import type { PoolClient } from 'pg';
import { query } from '../client.js';
import type { ConnectionRow } from './whatsappConnections.js';

/**
 * saas-ES — SQL of Embedded Signup: the one-attempt sessions (whatsapp_signup_sessions) and the
 * signup's own writes on the 2.4 connection row (inbox_channel_accounts, origin 'embedded_signup').
 * Every statement is scoped by tenant AND client. Tokens and PINs arrive already sealed.
 */

type Db = Pick<PoolClient, 'query'>;
const dbOrPool = (db?: Db) => db ?? { query };

/** A run that never finished (process restart) stops blocking the business after this long. */
export const RUNNING_STALE_MINUTES = 10;

// ── sessions ──────────────────────────────────────────────────────────────────────────────────

export async function insertSignupSession(input: { tenantId: string; clientId: string; actorUserId: string; nonceHash: string; expiresAt: Date }): Promise<string> {
  const r = await query<{ id: string }>(
    `INSERT INTO whatsapp_signup_sessions(tenant_id,client_id,actor_user_id,nonce_hash,expires_at) VALUES($1,$2,$3,$4,$5) RETURNING id`,
    [input.tenantId, input.clientId, input.actorUserId, input.nonceHash, input.expiresAt]);
  return r.rows[0].id;
}

export type ConsumeResult = 'ok' | 'expired' | 'used' | 'in_progress' | 'not_found';

/** open → running, ONCE, for this person and business, unexpired, and only if no other signup of the
 *  business is running (a partial unique index decides races). */
export async function consumeSignupSession(input: { sessionId: string; tenantId: string; clientId: string; actorUserId: string; nonceHash: string }): Promise<ConsumeResult> {
  await query(
    `UPDATE whatsapp_signup_sessions SET status='abandoned', finished_at=now(), outcome='abandoned'
      WHERE tenant_id=$1 AND client_id=$2 AND status='running' AND consumed_at < now() - make_interval(mins => $3)`,
    [input.tenantId, input.clientId, RUNNING_STALE_MINUTES]);
  try {
    const r = await query<{ id: string }>(
      `UPDATE whatsapp_signup_sessions SET status='running', consumed_at=now()
        WHERE id=$1 AND tenant_id=$2 AND client_id=$3 AND actor_user_id=$4 AND nonce_hash=$5
          AND status='open' AND consumed_at IS NULL AND expires_at > now()
        RETURNING id`,
      [input.sessionId, input.tenantId, input.clientId, input.actorUserId, input.nonceHash]);
    if (r.rows.length) return 'ok';
  } catch (err) {
    if ((err as { code?: string }).code === '23505') return 'in_progress';
    throw err;
  }
  const row = (await query<{ status: string; expired: boolean }>(
    `SELECT status, expires_at <= now() AS expired FROM whatsapp_signup_sessions
      WHERE id=$1 AND tenant_id=$2 AND client_id=$3 AND actor_user_id=$4 AND nonce_hash=$5`,
    [input.sessionId, input.tenantId, input.clientId, input.actorUserId, input.nonceHash])).rows[0];
  if (!row) return 'not_found';
  if (row.status !== 'open') return 'used';
  return row.expired ? 'expired' : 'used';
}

export async function finishSignupSession(sessionId: string, status: 'done' | 'failed', outcome: string, accountId: string | null): Promise<void> {
  await query(
    `UPDATE whatsapp_signup_sessions SET status=$2, outcome=$3, account_id=COALESCE($4, account_id), finished_at=now()
      WHERE id=$1 AND status='running'`, [sessionId, status, outcome.slice(0, 60), accountId]);
}

export async function cancelSignupSession(input: { sessionId: string; tenantId: string; clientId: string; actorUserId: string; nonceHash: string }): Promise<boolean> {
  const r = await query(
    `UPDATE whatsapp_signup_sessions SET status='cancelled', outcome='cancelled', finished_at=now()
      WHERE id=$1 AND tenant_id=$2 AND client_id=$3 AND actor_user_id=$4 AND nonce_hash=$5 AND status='open'`,
    [input.sessionId, input.tenantId, input.clientId, input.actorUserId, input.nonceHash]);
  return (r.rowCount ?? 0) > 0;
}

// ── who may sign up ───────────────────────────────────────────────────────────────────────────

export type SignupEligibility =
  | { kind: 'none' }
  /** An earlier signup of this business that did not finish: retrying the SAME account + number
   *  completes on this row (operator, 2026-12-11). */
  | { kind: 'resume'; row: ConnectionRow }
  /** Any other WhatsApp connection (2.4 manual, a finished signup, the old wizard, WA-1 templates). */
  | { kind: 'blocked' };

export async function signupEligibility(tenantId: string, clientId: string, db?: Db): Promise<SignupEligibility> {
  const d = dbOrPool(db);
  const wa1 = await d.query(`SELECT 1 FROM whatsapp_meta_connections WHERE tenant_id=$1 AND client_id=$2`, [tenantId, clientId]);
  if (wa1.rows.length) return { kind: 'blocked' };
  const rows = (await d.query<ConnectionRow>(
    `SELECT * FROM inbox_channel_accounts
      WHERE tenant_id=$1 AND client_id=$2 AND kind='whatsapp' AND NOT (origin IS NOT NULL AND state='disconnected')
      ORDER BY created_at, id`, [tenantId, clientId])).rows;
  if (!rows.length) return { kind: 'none' };
  const [only] = rows;
  if (rows.length === 1 && only.origin === 'embedded_signup' && (only.state === 'configuring' || only.state === 'attention')) return { kind: 'resume', row: only };
  return { kind: 'blocked' };
}

// ── the signup's writes on the connection row ─────────────────────────────────────────────────

/** Creates (or, on a retry, refreshes) the signup's connection row BEFORE any write to Meta, holding
 *  the sealed token and PIN so an interrupted signup can resume. State «configuring»: not watched,
 *  cannot receive (the entry accepts only verification_pending / connected). */
export async function reserveSignupAccount(db: Db, input: {
  tenantId: string; clientId: string; actorUserId: string; existingId: string | null;
  wabaId: string; phoneNumberId: string; appId: string; tokenSealed: string; tokenHint: string; tokenKeyVersion: number;
  pinSealed: string; label: string;
}): Promise<ConnectionRow | null> {
  if (input.existingId) {
    const r = await db.query<ConnectionRow>(
      `UPDATE inbox_channel_accounts SET
         access_token_encrypted=$4, token_hint=$5, token_key_version=$6, registration_pin_encrypted=COALESCE(registration_pin_encrypted,$7),
         app_id=$8, state='configuring', issue=NULL, health_issue=NULL, updated_at=now()
       WHERE tenant_id=$1 AND client_id=$2 AND id=$3 AND origin='embedded_signup' AND state IN ('configuring','attention')
         AND waba_id=$9 AND external_account_id=$10
       RETURNING *`,
      [input.tenantId, input.clientId, input.existingId, input.tokenSealed, input.tokenHint, input.tokenKeyVersion, input.pinSealed, input.appId, input.wabaId, input.phoneNumberId]);
    return r.rows[0] ?? null;
  }
  const r = await db.query<ConnectionRow>(
    `INSERT INTO inbox_channel_accounts(tenant_id,client_id,kind,transport,label,state,external_account_id,waba_id,access_token_encrypted,
       token_hint,token_key_version,registration_pin_encrypted,app_id,origin,connection_type,webhook_route,created_by)
     VALUES($1,$2,'whatsapp','meta',$3,'configuring',$4,$5,$6,$7,$8,$9,$10,'embedded_signup','api_only','app',$11)
     RETURNING *`,
    [input.tenantId, input.clientId, input.label.slice(0, 160), input.phoneNumberId, input.wabaId, input.tokenSealed, input.tokenHint,
      input.tokenKeyVersion, input.pinSealed, input.appId, input.actorUserId]);
  return r.rows[0] ?? null;
}

/** A refused signup leaves a visible row in «requiere atención» WITHOUT a token, so nothing watches or
 *  uses it (there is nothing of MAI's on Meta's side to watch). Retrying the same number resumes it. */
export async function recordRefusedSignup(db: Db, input: {
  tenantId: string; clientId: string; actorUserId: string; existingId: string | null; wabaId: string; phoneNumberId: string; appId: string; label: string; issue: string;
}): Promise<ConnectionRow | null> {
  if (input.existingId) {
    const r = await db.query<ConnectionRow>(
      `UPDATE inbox_channel_accounts SET state='attention', access_token_encrypted=NULL, token_hint=NULL, webhook_route='app', webhook_override_set_at=NULL,
         health_issue=$4, updated_at=now()
       WHERE tenant_id=$1 AND client_id=$2 AND id=$3 AND origin='embedded_signup' RETURNING *`,
      [input.tenantId, input.clientId, input.existingId, input.issue.slice(0, 500)]);
    return r.rows[0] ?? null;
  }
  const r = await db.query<ConnectionRow>(
    `INSERT INTO inbox_channel_accounts(tenant_id,client_id,kind,transport,label,state,external_account_id,waba_id,app_id,origin,connection_type,
       webhook_route,health_issue,created_by)
     VALUES($1,$2,'whatsapp','meta',$3,'attention',$4,$5,$6,'embedded_signup','api_only','app',$7,$8) RETURNING *`,
    [input.tenantId, input.clientId, input.label.slice(0, 160), input.phoneNumberId, input.wabaId, input.appId, input.issue.slice(0, 500), input.actorUserId]);
  return r.rows[0] ?? null;
}

/** MAI's record follows Meta: called only after Meta's read-back shows the account routed to MAI. */
export async function recordSignupRoute(db: Db, row: Pick<ConnectionRow, 'id' | 'tenant_id' | 'client_id'>): Promise<boolean> {
  const r = await db.query(
    `UPDATE inbox_channel_accounts SET webhook_route='waba_override', webhook_override_set_at=now(), webhook_override_checked_at=now(), updated_at=now()
      WHERE tenant_id=$1 AND client_id=$2 AND id=$3 AND origin='embedded_signup'`, [row.tenant_id, row.client_id, row.id]);
  return (r.rowCount ?? 0) === 1;
}

/** After an unconfirmed route was undone (app unsubscribed): back to 'app', token dropped. */
export async function recordSignupUnrouted(db: Db, row: Pick<ConnectionRow, 'id' | 'tenant_id' | 'client_id'>, issue: string, keepToken: boolean): Promise<void> {
  await db.query(
    `UPDATE inbox_channel_accounts SET state='attention', webhook_route='app', webhook_override_set_at=NULL,
       access_token_encrypted=CASE WHEN $5 THEN access_token_encrypted ELSE NULL END, health_issue=$4, updated_at=now()
      WHERE tenant_id=$1 AND client_id=$2 AND id=$3 AND origin='embedded_signup'`, [row.tenant_id, row.client_id, row.id, issue.slice(0, 500), keepToken]);
}

export async function markSignupRegistered(db: Db, row: Pick<ConnectionRow, 'id' | 'tenant_id' | 'client_id'>): Promise<void> {
  await db.query(`UPDATE inbox_channel_accounts SET signup_registered_at=COALESCE(signup_registered_at, now()), updated_at=now()
    WHERE tenant_id=$1 AND client_id=$2 AND id=$3 AND origin='embedded_signup'`, [row.tenant_id, row.client_id, row.id]);
}

/** Routed, but a later step failed: «requiere atención», token and route kept (the watcher watches it). */
export async function markSignupAttention(db: Db, row: Pick<ConnectionRow, 'id' | 'tenant_id' | 'client_id'>, issue: string): Promise<void> {
  await db.query(`UPDATE inbox_channel_accounts SET state='attention', health_issue=$4, updated_at=now()
    WHERE tenant_id=$1 AND client_id=$2 AND id=$3 AND origin='embedded_signup' AND state IN ('configuring','attention')`,
  [row.tenant_id, row.client_id, row.id, issue.slice(0, 500)]);
}

/** True when this WhatsApp account (WABA) is already used in MAI by ANOTHER business — a connection
 *  row or a WA-1 template connection (Gallery's lives there). Says nothing about that business. */
export async function wabaHeldElsewhere(tenantId: string, clientId: string, wabaId: string, db?: Db): Promise<boolean> {
  const r = await dbOrPool(db).query<{ taken: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM inbox_channel_accounts WHERE waba_id=$3 AND NOT (tenant_id=$1 AND client_id=$2)
     ) OR EXISTS (
       SELECT 1 FROM whatsapp_meta_connections WHERE waba_id=$3 AND NOT (tenant_id=$1 AND client_id=$2)
     ) AS taken`, [tenantId, clientId, wabaId]);
  return r.rows[0]?.taken === true;
}

/** Phone-number ids among `ids` that another business already holds in MAI. */
export async function phonesHeldElsewhere(tenantId: string, clientId: string, ids: string[], db?: Db): Promise<string[]> {
  if (!ids.length) return [];
  const r = await dbOrPool(db).query<{ id: string }>(
    `SELECT DISTINCT external_account_id AS id FROM inbox_channel_accounts
      WHERE kind='whatsapp' AND external_account_id = ANY($3::text[]) AND NOT (tenant_id=$1 AND client_id=$2)`, [tenantId, clientId, ids]);
  return r.rows.map((x) => x.id);
}
