import type { PoolClient } from 'pg';
import { query } from '../client.js';

/**
 * saas-2.4 — SQL of the WhatsApp connection (inbox_channel_accounts rows with an `origin`, plus
 * inbox_channel_connection_log). Every read and write is scoped by tenant AND client; the only
 * cross-client read is the one-number-one-client lookup, which returns no data of the other client.
 * Private rows (with the encrypted token) never leave src/: web gets DTOs from src/connections.
 */

export interface ConnectionRow {
  id: string; tenant_id: string; client_id: string; kind: string; transport: string;
  label: string; address: string | null; state: 'never_connected' | 'configuring' | 'verification_pending' | 'connected' | 'attention' | 'disconnected';
  external_account_id: string | null; waba_id: string | null; access_token_encrypted: string | null;
  connected_at: Date | null; last_verified_at: Date | null; webhook_verified_at: Date | null; issue: string | null;
  origin: 'manual' | 'embedded_signup' | null; connection_type: 'api_only' | 'coexistence'; app_id: string | null;
  token_hint: string | null; token_key_version: number | null; token_expires_at: Date | null; token_scopes: string[] | null;
  send_verified_at: Date | null; webhook_route: 'app' | 'phone_override' | 'waba_override';
  /** saas-C2: the route MAI recorded, and when the number override was set (null on 'app'). */
  webhook_override_set_at: Date | null;
  /** The n8n workflow whose threads this connection continues (Gallery's bot), or null = its own
   *  `inbox-channel:<id>` threads. Set by MAI staff on the connection page (src/connections/operations.ts). */
  thread_namespace: string | null;
  disconnected_at: Date | null;
  /** saas-ES: the PIN MAI generated to register the number (encrypted), and when MAI registered it. */
  registration_pin_encrypted: string | null; signup_registered_at: Date | null;
  display_phone: string | null; verified_name: string | null; quality_rating: string | null; platform_type: string | null;
  health_checked_at: Date | null; health_token_checked_at: Date | null; health_number_checked_at: Date | null; health_issue: string | null;
  /** saas-ES 3c: a coexistence number's history import state (inbox_channel_coexistence), when read with it. */
  coexistence_history_state?: string | null;
  /** saas-ES follow-up: Meta's sending capacity (health_status). NULL = can send, or never read. */
  send_capacity: 'payment_method' | 'blocked' | 'limited' | null;
  send_capacity_detail: { entity: string; code: number | null; description: string | null }[] | null;
  send_capacity_checked_at: Date | null;
  created_at: Date; updated_at: Date;
}

/** Where a history entry comes from (the CHECK of inbox_channel_connection_log.source). */
export type ConnectionLogSource = 'check' | 'health_token' | 'health_number' | 'test_send' | 'signup' | 'namespace' | 'activation' | 'entry' | 'meta_notice' | 'whatsapp_app';

export interface ConnectionLogRow {
  id: string; account_id: string; run_id: string; source: ConnectionLogSource;
  step: number | null; ok: boolean | null; code: string; reason: string; detail: Record<string, unknown>;
  created_at: Date; resolved_at: Date | null; actor_user_id?: string | null;
}

export interface LogInput {
  tenantId: string; clientId: string; accountId: string; runId: string;
  source: ConnectionLogRow['source']; step: number | null; ok: boolean | null; code: string; reason: string;
  detail?: Record<string, unknown>; actorUserId?: string | null;
}

type Db = Pick<PoolClient, 'query'>;
const dbOrPool = (db?: Db) => db ?? { query };

export async function listClientConnections(tenantId: string, clientId: string): Promise<ConnectionRow[]> {
  return (await query<ConnectionRow>(
    `SELECT a.*, cx.history_state AS coexistence_history_state FROM inbox_channel_accounts a
       LEFT JOIN inbox_channel_coexistence cx ON cx.account_id = a.id
      WHERE a.tenant_id=$1 AND a.client_id=$2 AND a.kind='whatsapp' AND a.transport='meta' AND a.origin IS NOT NULL
      ORDER BY a.created_at, a.id`, [tenantId, clientId])).rows;
}

export async function getClientConnection(tenantId: string, clientId: string, accountId: string, db?: Db, lock = false): Promise<ConnectionRow | null> {
  return (await dbOrPool(db).query<ConnectionRow>(
    `SELECT a.*, cx.history_state AS coexistence_history_state FROM inbox_channel_accounts a
       LEFT JOIN inbox_channel_coexistence cx ON cx.account_id = a.id
      WHERE a.tenant_id=$1 AND a.client_id=$2 AND a.id=$3 AND a.kind='whatsapp' AND a.transport='meta' AND a.origin IS NOT NULL${lock ? ' FOR UPDATE OF a' : ''}`,
    [tenantId, clientId, accountId])).rows[0] ?? null;
}

/** Who holds this phone-number id, anywhere. Only says "this client" / "another client" / "nobody". */
export async function phoneNumberHolder(tenantId: string, clientId: string, phoneNumberId: string, db?: Db, lock = false): Promise<
  { holder: 'none' } | { holder: 'other' } | { holder: 'this'; row: ConnectionRow }
> {
  const r = await dbOrPool(db).query<ConnectionRow>(
    `SELECT * FROM inbox_channel_accounts WHERE kind='whatsapp' AND external_account_id=$1${lock ? ' FOR UPDATE' : ''}`, [phoneNumberId]);
  const row = r.rows[0];
  if (!row) return { holder: 'none' };
  return row.tenant_id === tenantId && row.client_id === clientId ? { holder: 'this', row } : { holder: 'other' };
}

/** Stores a freshly read sending capacity. A null read (unknown) changes nothing. */
export async function storeSendCapacity(
  row: Pick<ConnectionRow, 'tenant_id' | 'client_id' | 'id'>,
  capacity: { code: ConnectionRow['send_capacity']; errors: NonNullable<ConnectionRow['send_capacity_detail']> } | null,
  db?: Db,
): Promise<void> {
  if (!capacity) return;
  await dbOrPool(db).query(
    `UPDATE inbox_channel_accounts SET send_capacity=$4, send_capacity_detail=$5::jsonb, send_capacity_checked_at=now(), updated_at=now()
      WHERE tenant_id=$1 AND client_id=$2 AND id=$3`,
    [row.tenant_id, row.client_id, row.id, capacity.code, JSON.stringify(capacity.errors)]);
}

export async function insertConnectionLog(input: LogInput, db?: Db): Promise<string> {
  const r = await dbOrPool(db).query<{ id: string }>(
    `INSERT INTO inbox_channel_connection_log(tenant_id,client_id,account_id,run_id,source,step,ok,code,reason,detail,actor_user_id)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11) RETURNING id`,
    [input.tenantId, input.clientId, input.accountId, input.runId, input.source, input.step, input.ok,
      input.code.slice(0, 60), input.reason.slice(0, 500), JSON.stringify(input.detail ?? {}), input.actorUserId ?? null]);
  return r.rows[0].id;
}

/** The latest check run (one row per step), then the history: health and test-send entries plus
 *  ONE row per check run (its failing step, or its last step when all passed). */
export async function listConnectionLog(tenantId: string, clientId: string, accountId: string): Promise<{ lastRun: ConnectionLogRow[]; recent: ConnectionLogRow[] }> {
  const lastRun = await query<ConnectionLogRow>(
    `SELECT * FROM inbox_channel_connection_log
      WHERE tenant_id=$1 AND client_id=$2 AND account_id=$3 AND source='check'
        AND run_id=(SELECT run_id FROM inbox_channel_connection_log WHERE tenant_id=$1 AND client_id=$2 AND account_id=$3 AND source='check'
                    ORDER BY created_at DESC LIMIT 1)
      ORDER BY step`, [tenantId, clientId, accountId]);
  const recent = await query<ConnectionLogRow>(
    `SELECT * FROM inbox_channel_connection_log l
      WHERE tenant_id=$1 AND client_id=$2 AND account_id=$3
        AND (source<>'check' OR id=(SELECT x.id FROM inbox_channel_connection_log x
                                    WHERE x.tenant_id=$1 AND x.client_id=$2 AND x.account_id=$3 AND x.run_id=l.run_id
                                    ORDER BY (x.ok IS FALSE) DESC, x.step DESC LIMIT 1))
      ORDER BY created_at DESC, step DESC NULLS LAST LIMIT 20`, [tenantId, clientId, accountId]);
  return { lastRun: lastRun.rows, recent: recent.rows };
}

/** Per connection of a client: the code of its most recent failure (what the Dueño's «requiere
 *  atención» is worded from). Codes only, nothing else leaves this function. */
export async function latestFailureCodes(tenantId: string, clientId: string): Promise<Map<string, string>> {
  const r = await query<{ account_id: string; code: string }>(
    `SELECT DISTINCT ON (account_id) account_id, code FROM inbox_channel_connection_log
      WHERE tenant_id=$1 AND client_id=$2 AND ok=false
      ORDER BY account_id, created_at DESC`, [tenantId, clientId]);
  return new Map(r.rows.map((x) => [x.account_id, x.code]));
}

export async function getTestSendLog(tenantId: string, clientId: string, accountId: string, logId: string, db?: Db): Promise<ConnectionLogRow | null> {
  return (await dbOrPool(db).query<ConnectionLogRow>(
    `SELECT * FROM inbox_channel_connection_log
      WHERE tenant_id=$1 AND client_id=$2 AND account_id=$3 AND id=$4 AND source='test_send' FOR UPDATE`,
    [tenantId, clientId, accountId, logId])).rows[0] ?? null;
}

/**
 * saas-C2-1 — an n8n workflow id as a thread namespace of this client: its name when it is one of
 * this client's workflows (null otherwise), and how many conversations already live in it.
 */
export async function describeThreadNamespace(tenantId: string, clientId: string, workflowId: string, db?: Db): Promise<{ workflowName: string | null; isClientWorkflow: boolean; conversations: number }> {
  const r = await dbOrPool(db).query<{ name: string | null; found: boolean; conversations: number }>(
    `SELECT (SELECT w.name FROM workflows w WHERE w.tenant_id=$1 AND w.client_id=$2 AND w.n8n_workflow_id=$3 ORDER BY w.created_at LIMIT 1) AS name,
            EXISTS (SELECT 1 FROM workflows w WHERE w.tenant_id=$1 AND w.client_id=$2 AND w.n8n_workflow_id=$3) AS found,
            (SELECT count(*)::int FROM conversations c WHERE c.tenant_id=$1 AND c.n8n_workflow_id=$3) AS conversations`,
    [tenantId, clientId, workflowId]);
  const row = r.rows[0];
  return { workflowName: row?.name ?? null, isClientWorkflow: row?.found === true, conversations: row?.conversations ?? 0 };
}

/** saas-C2-4 — the entry watcher's latest view of this connection's number (src/watcher/entryWatcher.ts). */
export async function getNumberEntryWatch(accountId: string, phoneNumberId: string): Promise<{ status: 'ok' | 'changed' | 'unreadable'; reason: string | null; checked_at: Date } | null> {
  return (await query<{ status: 'ok' | 'changed' | 'unreadable'; reason: string | null; checked_at: Date }>(
    `SELECT status, reason, checked_at FROM entry_watch_state WHERE scope='phone_override' AND subject_ref=$2 AND account_id=$1 ORDER BY checked_at DESC LIMIT 1`,
    [accountId, phoneNumberId])).rows[0] ?? null;
}
