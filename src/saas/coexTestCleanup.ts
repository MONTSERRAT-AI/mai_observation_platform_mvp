import type { Pool, PoolClient } from 'pg';

/**
 * saas-ES 3 — remove from STAGING everything one coexistence test line brought in.
 *
 * The staging test of «Conectar el WhatsApp Business que ya uso» connects a real WhatsApp Business
 * app number to a throwaway staging client. The history import, the echoes, the live messages and
 * the contact sync then copy real people's chats and address book into staging. When the test ends
 * (after the disconnection, step 10 of docs/saas/saas-es-coexistencia.md §5), this deletes all of it:
 * the line's messages, conversations, contacts (and everything hanging off them), the raw Meta
 * events, the history / contact sync rows, the connection's logs, signup sessions, watcher rows,
 * alerts, and finally the connection itself. The client and its people (the Dueño) stay, empty.
 *
 * It refuses — and changes nothing — unless:
 *   - it runs with MAI_ENV=staging (and not on a Railway production environment);
 *   - the account is a WhatsApp coexistence connection of exactly that client;
 *   - the client has no other connection;
 *   - every conversation and every contact of the client comes from that line (a conversation in
 *     the line's namespace / on the account; a contact with such a conversation or synced from the
 *     phone's address book);
 *   - the client has no appointments, payments, meetings, reminder taps or native-assistant rows.
 *
 * Dry-run by default (one READ ONLY transaction). `apply` is one transaction: lock, re-inspect,
 * delete table by table (children first), require each delete to remove exactly the rows counted,
 * require every table's other rows to be untouched and the target to be empty, then commit.
 * Output is counts and table names only — never names, phones, identities or message text.
 */

export interface CoexCleanupTarget { clientId: string; accountId: string }

type Db = Pick<PoolClient, 'query'>;

// ── The line's rows, as SQL fragments over $1 tenant, $2 client, $3 account (all uuid) ─────────────
// Fixed strings only: never built from input. scripts/saas/coex-test-cleanup-check.sql is generated
// from these same fragments (src/scripts/coexTestCleanupSql.ts), so the SELECT check cannot drift.

/** The line's conversations: on the account, or in its native namespace. */
export const S = `(SELECT id FROM conversations WHERE tenant_id = $1::uuid AND (channel_account_id = $3::uuid OR n8n_workflow_id = 'inbox-channel:' || $3::text))`;
/** Every contact of the client (the refusal guarantees each one comes from the line). */
export const K = `(SELECT id FROM contacts WHERE tenant_id = $1::uuid AND client_id = $2::uuid)`;
/** Their messages. */
export const M = `(SELECT id FROM handoff_messages WHERE tenant_id = $1::uuid AND conversation_id IN ${S})`;
/** Their opportunities (Leads). */
export const O = `(SELECT id FROM opportunities WHERE tenant_id = $1::uuid AND (contact_id IN ${K} OR conversation_id IN ${S}))`;
/** Assistant turns on the line. */
export const TURNS = `(SELECT id FROM agent_turns WHERE tenant_id = $1::uuid AND (conversation_id IN ${S} OR channel_account_id = $3::uuid))`;
/** Every id an outbound event / snooze can name. */
const LINE_IDS = `(SELECT id::text FROM conversations WHERE id IN ${S} UNION ALL SELECT id::text FROM contacts WHERE id IN ${K} UNION ALL SELECT id::text FROM opportunities WHERE id IN ${O} UNION ALL SELECT id::text FROM handoff_messages WHERE id IN ${M})`;
/** Outbound events about the line's rows. */
export const EV = `(SELECT id FROM outbound_events WHERE tenant_id = $1::uuid AND client_id = $2::uuid AND entity_id IN ${LINE_IDS})`;
/** Their deliveries. */
export const DEL = `(SELECT id FROM outbound_deliveries WHERE tenant_id = $1::uuid AND client_id = $2::uuid AND (event_id IN ${EV} OR entity_id::text IN ${LINE_IDS}))`;
/** The client's alerts (the line is all the client has). */
export const ALERTS = `(SELECT id FROM ops_alerts WHERE tenant_id = $1::uuid AND client_id = $2::uuid)`;

/**
 * The deletes, in order (children first, so no cascade removes a row before its own step counts it).
 * Each `where` selects exactly the line's rows of `table`.
 */
export const STEPS: readonly { table: string; where: string }[] = [
  { table: 'agent_turn_steps', where: `turn_id IN ${TURNS}` },
  { table: 'agent_turns', where: `id IN ${TURNS}` },
  { table: 'attribution_touches', where: `tenant_id = $1::uuid AND (contact_id IN ${K} OR conversation_id IN ${S} OR message_id IN ${M})` },
  { table: 'inbox_template_attempts', where: `account_id = $3::uuid OR conversation_id IN ${S}` },
  { table: 'conversation_mode_transitions', where: `conversation_id IN ${S}` },
  { table: 'inbox_channel_conversations', where: `account_id = $3::uuid OR conversation_id IN ${S}` },
  { table: 'mai_task_snoozes', where: `tenant_id = $1::uuid AND client_id = $2::uuid AND task_id::text IN ${LINE_IDS}` },
  { table: 'outbound_delivery_attempts', where: `delivery_id IN ${DEL}` },
  { table: 'outbound_deliveries', where: `id IN ${DEL}` },
  { table: 'outbound_events', where: `id IN ${EV}` },
  { table: 'opportunity_stage_events', where: `opportunity_id IN ${O}` },
  { table: 'opportunities', where: `id IN ${O}` },
  { table: 'handoff_messages', where: `id IN ${M}` },
  { table: 'conversations', where: `id IN ${S}` },
  { table: 'crm_activity_events', where: `contact_id IN ${K}` },
  { table: 'contact_notes', where: `contact_id IN ${K}` },
  { table: 'contact_tag_links', where: `contact_id IN ${K}` },
  { table: 'duplicate_contact_candidates', where: `contact_id_keep IN ${K} OR contact_id_duplicate IN ${K}` },
  { table: 'contact_merges', where: `tenant_id = $1::uuid AND client_id = $2::uuid` },
  { table: 'contact_identities', where: `contact_id IN ${K}` },
  { table: 'contacts', where: `id IN ${K}` },
  { table: 'entry_watch_state', where: `account_id = $3::uuid` },
  { table: 'inbox_channel_connection_log', where: `account_id = $3::uuid` },
  { table: 'inbox_channel_events', where: `account_id = $3::uuid` },
  { table: 'inbox_channel_sync_events', where: `account_id = $3::uuid` },
  { table: 'inbox_channel_pending_updates', where: `account_id = $3::uuid` },
  { table: 'inbox_channel_app_contacts', where: `account_id = $3::uuid` },
  { table: 'inbox_channel_coexistence', where: `account_id = $3::uuid` },
  { table: 'inbox_channel_onboarding', where: `account_id = $3::uuid` },
  { table: 'inbox_official_templates', where: `account_id = $3::uuid` },
  { table: 'inbox_template_catalogs', where: `account_id = $3::uuid` },
  { table: 'whatsapp_template_catalog_state', where: `account_id = $3::uuid` },
  { table: 'whatsapp_signup_sessions', where: `tenant_id = $1::uuid AND client_id = $2::uuid AND (account_id = $3::uuid OR account_id IS NULL)` },
  { table: 'ops_alert_notifications', where: `alert_id IN ${ALERTS}` },
  { table: 'ops_alerts', where: `id IN ${ALERTS}` },
  { table: 'whatsapp_send_pace', where: `phone_number_id = (SELECT external_account_id FROM inbox_channel_accounts WHERE id = $3::uuid)` },
  { table: 'inbox_channel_accounts', where: `id = $3::uuid AND tenant_id = $1::uuid AND client_id = $2::uuid` },
];

/**
 * Facts that must hold for the cleanup to run. Each is a count; `want` is the only accepted value.
 * Fixed SQL over the same $1/$2/$3.
 */
export const GUARDS: readonly { key: string; want: number; sql: string; says: string }[] = [
  { key: 'coexistence_account', want: 1, says: 'the account is a WhatsApp coexistence connection of that client',
    sql: `SELECT count(*)::int FROM inbox_channel_accounts WHERE id = $3::uuid AND tenant_id = $1::uuid AND client_id = $2::uuid AND kind = 'whatsapp' AND transport = 'meta' AND connection_type = 'coexistence'` },
  { key: 'other_connections', want: 0, says: 'the client has no other connection',
    sql: `SELECT count(*)::int FROM inbox_channel_accounts WHERE tenant_id = $1::uuid AND client_id = $2::uuid AND id <> $3::uuid` },
  { key: 'conversations_not_from_line', want: 0, says: 'every conversation of the client comes from the line',
    sql: `SELECT count(*)::int FROM conversations WHERE tenant_id = $1::uuid AND client_id = $2::uuid AND id NOT IN ${S}` },
  { key: 'line_conversations_of_other_client', want: 0, says: 'no line conversation belongs to another client',
    sql: `SELECT count(*)::int FROM conversations WHERE id IN ${S} AND client_id IS NOT NULL AND client_id <> $2::uuid` },
  { key: 'contacts_not_from_line', want: 0, says: 'every contact of the client comes from the line (a line conversation or the phone\'s address book)',
    sql: `SELECT count(*)::int FROM contacts k WHERE k.id IN ${K}
            AND NOT EXISTS (SELECT 1 FROM conversations c WHERE c.contact_id = k.id AND c.id IN ${S})
            AND NOT EXISTS (SELECT 1 FROM inbox_channel_app_contacts a WHERE a.account_id = $3::uuid AND a.identity = k.channel_user_id)
            AND NOT EXISTS (SELECT 1 FROM contact_identities i JOIN inbox_channel_app_contacts a ON a.account_id = $3::uuid AND a.identity = i.value WHERE i.contact_id = k.id)` },
  { key: 'appointments', want: 0, says: 'the client has no appointments',
    sql: `SELECT count(*)::int FROM appointments WHERE tenant_id = $1::uuid AND (client_id = $2::uuid OR contact_id IN ${K} OR source_conversation_id IN ${S})` },
  { key: 'payments', want: 0, says: 'the client has no payments',
    sql: `SELECT count(*)::int FROM payments WHERE tenant_id = $1::uuid AND (client_id = $2::uuid OR contact_id IN ${K})` },
  { key: 'meeting_speakers', want: 0, says: 'no meeting names a line contact',
    sql: `SELECT count(*)::int FROM meeting_speakers WHERE contact_id IN ${K}` },
  { key: 'reminder_taps', want: 0, says: 'the client has no reminder taps',
    sql: `SELECT count(*)::int FROM assistant_reminder_taps WHERE tenant_id = $1::uuid AND (client_id = $2::uuid OR contact_id IN ${K} OR conversation_id IN ${S})` },
  { key: 'native_assistant_rows', want: 0, says: 'the line has no native-assistant rows',
    sql: `SELECT ((SELECT count(*) FROM native_assistant_accounts WHERE channel_account_id = $3::uuid OR client_id = $2::uuid)
                + (SELECT count(*) FROM native_assistant_jobs WHERE channel_account_id = $3::uuid OR client_id = $2::uuid)
                + (SELECT count(*) FROM native_assistant_ai_usage WHERE channel_account_id = $3::uuid OR client_id = $2::uuid)
                + (SELECT count(*) FROM native_assistant_delivery_usage WHERE channel_account_id = $3::uuid OR client_id = $2::uuid)
                + (SELECT count(*) FROM native_assistant_execution_usage WHERE channel_account_id = $3::uuid OR client_id = $2::uuid)
                + (SELECT count(*) FROM native_assistant_charge_reconciliations WHERE channel_account_id = $3::uuid OR client_id = $2::uuid))::int` },
];

/**
 * Tables the cleanup knows hold no line data by design, or are checked by a guard instead of deleted.
 * The integration test fails if a table can point at an account / conversation / contact / message /
 * opportunity and is in neither STEPS nor this list.
 */
export const NOT_DELETED: readonly string[] = [
  'appointments', 'payments', 'meeting_speakers', 'assistant_reminder_taps', 'contacts', // contacts.origin_ref_contact_id (self)
  'native_assistant_accounts', 'native_assistant_jobs', 'native_assistant_ai_usage', 'native_assistant_delivery_usage',
  'native_assistant_execution_usage', 'native_assistant_charge_reconciliations',
];

export interface CoexCleanupState {
  tenantId: string | null;
  /** Guard key → count found. */
  guards: Record<string, number>;
  /** Table → the line's rows in it. */
  target: Record<string, number>;
  /** Table → all its rows (target included). */
  total: Record<string, number>;
}

export function envRefusal(env: NodeJS.ProcessEnv): string | null {
  if ((env.MAI_ENV ?? '').trim().toLowerCase() !== 'staging') return 'MAI_ENV must be exactly "staging" (this cleanup never runs anywhere else)';
  if ((env.RAILWAY_ENVIRONMENT_NAME ?? '').trim().toLowerCase() === 'production') return 'RAILWAY_ENVIRONMENT_NAME is production';
  return null;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function inspectCoexCleanup(db: Db, t: CoexCleanupTarget): Promise<CoexCleanupState> {
  const tenant = (await db.query<{ tenant_id: string }>(`SELECT tenant_id FROM clients WHERE id = $1::uuid`, [t.clientId])).rows[0]?.tenant_id ?? null;
  const state: CoexCleanupState = { tenantId: tenant, guards: {}, target: {}, total: {} };
  if (!tenant) return state;
  const p = [tenant, t.clientId, t.accountId];
  // Every count names $1, $2 and $3 so PostgreSQL can type all three, whichever the fragment uses.
  const typed = (sql: string) => `SELECT (${sql}) AS n WHERE $1::uuid IS NOT NULL AND $2::uuid IS NOT NULL AND $3::uuid IS NOT NULL`;
  for (const g of GUARDS) state.guards[g.key] = Number((await db.query<{ n: number }>(typed(g.sql), p)).rows[0]?.n ?? 0);
  for (const s of STEPS) {
    state.target[s.table] = Number((await db.query<{ n: number }>(typed(`SELECT count(*)::int FROM ${s.table} WHERE ${s.where}`), p)).rows[0]?.n ?? 0);
    state.total[s.table] = Number((await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${s.table}`)).rows[0].n);
  }
  return state;
}

/** Why the cleanup will not run, or null. */
export function coexCleanupRefusal(s: CoexCleanupState, env: NodeJS.ProcessEnv): string | null {
  const e = envRefusal(env);
  if (e) return e;
  if (!s.tenantId) return 'the client does not exist';
  for (const g of GUARDS) {
    if (s.guards[g.key] !== g.want) return `${g.says}: expected ${g.key}=${g.want}, found ${s.guards[g.key]}`;
  }
  return null;
}

export class CoexCleanupRefused extends Error {}

export interface CoexCleanupReport {
  mode: 'dry-run' | 'apply';
  before: CoexCleanupState;
  refusal: string | null;
  after?: CoexCleanupState;
  deleted?: Record<string, number>;
}

export async function runCoexTestCleanup(
  pool: Pick<Pool, 'connect'>, t: CoexCleanupTarget, opts: { apply: boolean; env?: NodeJS.ProcessEnv },
): Promise<CoexCleanupReport> {
  if (!UUID_RE.test(t.clientId) || !UUID_RE.test(t.accountId)) throw new CoexCleanupRefused('--client and --account must be UUIDs');
  const env = opts.env ?? process.env;
  const db = await pool.connect();
  try {
    if (!opts.apply) {
      await db.query('BEGIN READ ONLY');
      try {
        const before = await inspectCoexCleanup(db, t);
        return { mode: 'dry-run', before, refusal: coexCleanupRefusal(before, env) };
      } finally { await db.query('ROLLBACK'); }
    }
    const early = envRefusal(env);
    if (early) throw new CoexCleanupRefused(early);
    await db.query('BEGIN');
    try {
      // Lock the connection (nothing attaches to it meanwhile) and the client's contacts.
      await db.query(`SELECT 1 FROM inbox_channel_accounts WHERE id = $1::uuid AND client_id = $2::uuid FOR UPDATE`, [t.accountId, t.clientId]);
      await db.query(`SELECT 1 FROM contacts WHERE client_id = $1::uuid FOR UPDATE`, [t.clientId]);
      const before = await inspectCoexCleanup(db, t);
      const why = coexCleanupRefusal(before, env);
      if (why) throw new CoexCleanupRefused(why);
      const p = [before.tenantId, t.clientId, t.accountId];
      const deleted: Record<string, number> = {};
      for (const s of STEPS) {
        // `$n::uuid IS NOT NULL` keeps all three parameters typed whichever ones the fragment uses.
        const r = await db.query(
          `DELETE FROM ${s.table} WHERE (${s.where}) AND $1::uuid IS NOT NULL AND $2::uuid IS NOT NULL AND $3::uuid IS NOT NULL`, p);
        deleted[s.table] = r.rowCount ?? 0;
        if (deleted[s.table] !== before.target[s.table]) {
          throw new CoexCleanupRefused(`${s.table}: deleted ${deleted[s.table]}, counted ${before.target[s.table]} — rolled back`);
        }
      }
      const after = await inspectCoexCleanup(db, t);
      for (const s of STEPS) {
        if (after.target[s.table] !== 0) throw new CoexCleanupRefused(`${s.table}: ${after.target[s.table]} line row(s) left — rolled back`);
        if (after.total[s.table] !== before.total[s.table] - deleted[s.table]) {
          throw new CoexCleanupRefused(`${s.table}: other rows changed (${before.total[s.table]} − ${deleted[s.table]} ≠ ${after.total[s.table]}) — rolled back`);
        }
      }
      await db.query('COMMIT');
      return { mode: 'apply', before, refusal: null, after, deleted };
    } catch (err) {
      await db.query('ROLLBACK');
      throw err;
    }
  } finally {
    db.release();
  }
}
