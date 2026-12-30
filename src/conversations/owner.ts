import type { PoolClient, QueryResultRow } from 'pg';
import { query } from '../db/client.js';
import { logger } from '../logger.js';

/**
 * THE conversation-owner resolver (saas-2.1). The one place in MAI that answers «which client
 * owns this conversation?». Every reader that scopes conversations by client, or that serves
 * a conversation to a client role, goes through here; `test/unit/conversationOwnerContract.test.ts`
 * fails the build if owner logic appears anywhere else.
 *
 * Today a conversation is owned:
 *
 *   1. via its n8n WORKFLOW row — the CANONICAL one: the most recently synced `workflows` row for
 *      (tenant, conversations.n8n_workflow_id). This is the rule the Inbox, the contact card and
 *      getWorkflowByN8nId always used. If ANY workflow row exists for that id, this branch decides,
 *      even when the canonical row's client is not the caller's.
 *   2. via its NATIVE channel account — only when NO workflow row exists for the id, the
 *      conversation is linked in `inbox_channel_conversations` to an account of the SAME tenant and
 *      client, and the conversation's namespace is exactly `inbox-channel:<account id>`.
 *   3. UNRESOLVED — neither. Explicit: client_id is NULL and via = 'unresolved'. Never a fallback.
 *
 * Besides the canonical answer, the resolver exposes the facts the stricter readers need, so they
 * keep their exact rule without re-deriving ownership themselves:
 *   - `ambiguous`: the workflow id is synced under 2+ DISTINCT clients of the tenant (the canonical
 *     row still wins for the Inbox; the value dashboard excludes these).
 *   - `workflow_client_ids` / `workflow_connection_ids`: every distinct client / n8n connection of
 *     the workflow rows (the machine /context read fails closed unless both are exactly its own).
 *
 * Contact names, channels or phone numbers NEVER grant ownership.
 *
 * saas-2.2 — THE OWNER COLUMNS (conversations.client_id / channel_account_id / site_id).
 * Every creator stamps them through `stampConversationOwner` and the backfill fills the existing
 * rows with the same function, so the columns are always «what this resolver answered». While the
 * old rule still exists the resolver reads the columns and CHECKS them against it:
 *   - column NULL            → today's answer (column_state 'empty');
 *   - column = today's       → that answer (column_state 'agrees');
 *   - column ≠ today's       → TODAY'S answer, never the column (column_state 'disagrees'), and the
 *                              case is logged and counted (recordOwnerColumnDisagreement).
 * So the answer is today's in every case, and reverting the code (or emptying the columns) changes
 * nothing. Only in phase 7, with zero disagreements, may the resolver answer from the column alone.
 */

export type OwnerColumnState = 'empty' | 'agrees' | 'disagrees';

export type ConversationOwnerVia = 'workflow' | 'native' | 'unresolved';

export interface ConversationOwner {
  /** The owning client, or null when unresolved. */
  clientId: string | null;
  via: ConversationOwnerVia;
  /** Workflow id synced under more than one client of the tenant. */
  ambiguous: boolean;
  /** Name of the canonical workflow row (null for native / unresolved). */
  workflowName: string | null;
  /** Every distinct client of the workflow rows for this id (empty if none). */
  workflowClientIds: string[];
  /** Every distinct n8n connection of the workflow rows for this id (empty if none). */
  workflowConnectionIds: string[];
  /** The native channel account the conversation is owned through (null unless via = 'native'). */
  nativeAccountId: string | null;
  /** conversations.client_id as stored (saas-2.2), whatever it says. */
  columnClientId: string | null;
  /** How the stored columns compare with today's answer. */
  columnState: OwnerColumnState;
}

/**
 * A LATERAL subquery that yields EXACTLY ONE row for the conversation aliased `conv`, with columns:
 *   client_id uuid | via text | ambiguous bool | workflow_name text |
 *   workflow_client_ids uuid[] | workflow_connection_ids uuid[] |
 *   native_account_id uuid | column_client_id uuid | column_state text
 *
 * Use it as `JOIN LATERAL (${conversationOwnerLateral('c')}) own ON true` and filter on
 * `own.client_id = $n` (see `ownerJoin` / `ownedBy`). It only reads columns of `conv`
 * (id, tenant_id, n8n_workflow_id, client_id, channel_account_id), so it works inside any query
 * shape. `conv` must be a plain SQL identifier.
 *
 * `client_id` is ALWAYS today's answer (workflow, else native, else NULL) — see the saas-2.2 note
 * at the top. `column_state` says whether the stored columns agree with it: they disagree when the
 * stored client differs (an unresolved conversation with a stored client included), or when a
 * natively owned conversation stores a different channel account.
 */
export function conversationOwnerLateral(conv: string): string {
  assertIdentifier(conv);
  return `
    SELECT COALESCE(own_wf.client_id, own_nat.client_id) AS client_id,
           CASE WHEN own_wf.client_id IS NOT NULL THEN 'workflow'
                WHEN own_nat.client_id IS NOT NULL THEN 'native'
                ELSE 'unresolved' END AS via,
           COALESCE(own_wfs.client_count > 1, false) AS ambiguous,
           own_wf.workflow_name,
           COALESCE(own_wfs.client_ids, ARRAY[]::uuid[]) AS workflow_client_ids,
           COALESCE(own_wfs.connection_ids, ARRAY[]::uuid[]) AS workflow_connection_ids,
           own_nat.account_id AS native_account_id,
           ${conv}.client_id AS column_client_id,
           CASE WHEN ${conv}.client_id IS NULL THEN 'empty'
                WHEN ${conv}.client_id IS DISTINCT FROM COALESCE(own_wf.client_id, own_nat.client_id)
                  OR (own_nat.account_id IS NOT NULL AND ${conv}.channel_account_id IS DISTINCT FROM own_nat.account_id)
                  THEN 'disagrees'
                ELSE 'agrees' END AS column_state
      FROM (SELECT 1) AS own_one
      LEFT JOIN LATERAL (
        SELECT own_w.client_id, own_w.name AS workflow_name
          FROM workflows own_w
         WHERE own_w.tenant_id = ${conv}.tenant_id AND own_w.n8n_workflow_id = ${conv}.n8n_workflow_id
         ORDER BY own_w.last_synced_at DESC NULLS LAST, own_w.id
         LIMIT 1
      ) own_wf ON true
      LEFT JOIN LATERAL (
        SELECT count(DISTINCT own_w.client_id)::int AS client_count,
               array_agg(DISTINCT own_w.client_id) AS client_ids,
               array_agg(DISTINCT own_w.n8n_connection_id) AS connection_ids
          FROM workflows own_w
         WHERE own_w.tenant_id = ${conv}.tenant_id AND own_w.n8n_workflow_id = ${conv}.n8n_workflow_id
      ) own_wfs ON true
      LEFT JOIN LATERAL (
        SELECT own_cc.client_id, own_a.id AS account_id
          FROM inbox_channel_conversations own_cc
          JOIN inbox_channel_accounts own_a
            ON own_a.id = own_cc.account_id AND own_a.tenant_id = own_cc.tenant_id AND own_a.client_id = own_cc.client_id
         WHERE own_cc.conversation_id = ${conv}.id AND own_cc.tenant_id = ${conv}.tenant_id
           AND ${conv}.n8n_workflow_id = 'inbox-channel:' || own_a.id::text
         LIMIT 1
      ) own_nat ON own_wf.client_id IS NULL`;
}

/** A scalar SQL expression: the owning client id of `conv` (NULL when unresolved). For
 *  single-value checks inside EXISTS / WHERE / SELECT lists. */
export function ownerClientIdOf(conv: string): string {
  return `(SELECT own_x.client_id FROM (${conversationOwnerLateral(conv)}) own_x)`;
}

/** `JOIN LATERAL (<resolver>) <as> ON true` — the owner of `conv` as columns of `as`. */
export function ownerJoin(conv: string, as = 'own'): string {
  assertIdentifier(as);
  return `JOIN LATERAL (${conversationOwnerLateral(conv)}) ${as} ON true`;
}

/** The predicate «resolved to this client». An unresolved owner never matches (NULL = x). */
export function ownedBy(as: string, clientExpr: string): string {
  assertIdentifier(as);
  return `${as}.client_id = ${clientExpr}`;
}

/** The predicate «owned by this client WITHOUT AMBIGUITY» — the value dashboard's rule (and its
 *  independent recount's): through a workflow row that is synced under ONE client only (a workflow
 *  id under 2+ clients is excluded, never guessed), or — saas-C1, operator 2026-12-15 — through the
 *  client's OWN native channel account, which can only ever belong to that one client. */
export function ownedUnambiguouslyBy(as: string, clientExpr: string): string {
  assertIdentifier(as);
  return `(((${as}.via = 'workflow' AND NOT ${as}.ambiguous) OR ${as}.via = 'native') AND ${as}.client_id = ${clientExpr})`;
}

type Runner = Pick<PoolClient, 'query'>;

interface OwnerRow {
  client_id: string | null;
  via: ConversationOwnerVia;
  ambiguous: boolean;
  workflow_name: string | null;
  workflow_client_ids: string[];
  workflow_connection_ids: string[];
  native_account_id: string | null;
  column_client_id: string | null;
  column_state: OwnerColumnState;
}

function toOwner(r: OwnerRow): ConversationOwner {
  return {
    clientId: r.client_id,
    via: r.via,
    ambiguous: r.ambiguous,
    workflowName: r.workflow_name,
    workflowClientIds: r.workflow_client_ids ?? [],
    workflowConnectionIds: r.workflow_connection_ids ?? [],
    nativeAccountId: r.native_account_id,
    columnClientId: r.column_client_id,
    columnState: r.column_state,
  };
}

// ── Disagreement record (saas-2.2) ─────────────────────────────────────────────────────────────
// A per-process count plus a warn log, like recordPipelineFailure: it resets on restart. Ids only
// (tenant, conversation, the two client ids) — never message text, names or phone numbers.
let disagreementCount = 0;

export function recordOwnerColumnDisagreement(context: {
  tenantId: string;
  conversationId: string;
  columnClientId: string | null;
  resolvedClientId: string | null;
  via: ConversationOwnerVia;
  source: string;
}): void {
  disagreementCount += 1;
  logger.warn(context, 'conversation owner: stored column disagrees with the workflow/native rule; using the rule');
}

export function getOwnerColumnDisagreementCount(): number {
  return disagreementCount;
}

function noteDisagreement(tenantId: string, conversationId: string, owner: ConversationOwner, source: string): void {
  if (owner.columnState !== 'disagrees') return;
  recordOwnerColumnDisagreement({
    tenantId,
    conversationId,
    columnClientId: owner.columnClientId,
    resolvedClientId: owner.clientId,
    via: owner.via,
    source,
  });
}

/**
 * Resolve the owner of ONE conversation in a tenant. Returns null when the conversation does not
 * exist in that tenant (a foreign tenant's id never resolves). An existing but unowned
 * conversation returns `{ clientId: null, via: 'unresolved' }`.
 */
export async function resolveConversationOwner(
  tenantId: string,
  conversationId: string,
  db?: Runner,
): Promise<ConversationOwner | null> {
  const sql = `SELECT own.* FROM conversations c ${ownerJoin('c')}
                WHERE c.tenant_id = $1 AND c.id = $2`;
  const r = db
    ? await db.query<OwnerRow>(sql, [tenantId, conversationId])
    : await query<OwnerRow>(sql, [tenantId, conversationId]);
  if (!r.rows[0]) return null;
  const owner = toOwner(r.rows[0]);
  noteDisagreement(tenantId, conversationId, owner, 'resolveConversationOwner');
  return owner;
}

/**
 * saas-2.5 — who would own a NEW conversation of this thread namespace, before one exists. The same
 * resolver, run against a would-be conversation row (no id of its own, so it has no native link):
 * a workflow id answers through its workflow rows (canonical client + `ambiguous`), anything else is
 * unresolved. The native entry uses it to refuse registering a connection's messages into a namespace
 * its own client does not own — that would put them in another client's Inbox.
 */
export async function resolveNamespaceOwner(
  tenantId: string,
  namespace: string,
  db?: Runner,
): Promise<Pick<ConversationOwner, 'clientId' | 'via' | 'ambiguous'>> {
  const sql = `SELECT own.client_id, own.via, own.ambiguous
                 FROM (SELECT NULL::uuid AS id, $1::uuid AS tenant_id, $2::text AS n8n_workflow_id,
                              NULL::uuid AS client_id, NULL::uuid AS channel_account_id) c
                 ${ownerJoin('c')}`;
  const r = db
    ? await db.query<Pick<OwnerRow, 'client_id' | 'via' | 'ambiguous'>>(sql, [tenantId, namespace])
    : await query<Pick<OwnerRow, 'client_id' | 'via' | 'ambiguous'>>(sql, [tenantId, namespace]);
  const row = r.rows[0];
  return { clientId: row.client_id, via: row.via, ambiguous: row.ambiguous };
}

/** Resolve many conversations at once (one query). Missing / foreign-tenant ids are absent. */
export async function resolveConversationOwners(
  tenantId: string,
  conversationIds: string[],
): Promise<Map<string, ConversationOwner>> {
  if (conversationIds.length === 0) return new Map();
  const r = await query<OwnerRow & { id: string }>(
    `SELECT c.id, own.* FROM conversations c ${ownerJoin('c')}
      WHERE c.tenant_id = $1 AND c.id = ANY($2::uuid[])`,
    [tenantId, conversationIds],
  );
  const out = new Map<string, ConversationOwner>();
  for (const row of r.rows) {
    const owner = toOwner(row);
    noteDisagreement(tenantId, row.id, owner, 'resolveConversationOwners');
    out.set(row.id, owner);
  }
  return out;
}

/** The gate for client-role paths: true iff the conversation exists in the tenant AND resolves to
 *  exactly this client. Unresolved or another client's conversation → false. */
export async function isConversationOwnedBy(
  tenantId: string,
  clientId: string,
  conversationId: string,
  db?: Runner,
): Promise<boolean> {
  if (!clientId) return false;
  const owner = await resolveConversationOwner(tenantId, conversationId, db);
  return owner !== null && owner.clientId === clientId;
}

function assertIdentifier(s: string): void {
  // own_* aliases are the resolver's own (internal) — an outer alias must not shadow them.
  if (!/^[a-z_][a-z0-9_]*$/i.test(s) || /^own_/i.test(s)) {
    throw new Error(`conversation owner: invalid SQL alias «${s}»`);
  }
}

// ── saas-2.2: stamping the owner columns ───────────────────────────────────────────────────────
//
// The ONLY code that writes conversations.client_id / channel_account_id. Creators, the backfill
// and the workflow-reassignment paths all call it, and it writes exactly what the resolver above
// answers — never a guess:
//   - only when the resolver resolved (workflow or native) AND the answer is unambiguous;
//   - only a client of the conversation's own tenant (workflows.client_id has a plain FK);
//   - channel_account_id = the native account it resolved through (NULL for n8n conversations:
//     their WhatsApp connection is piece 2.4);
//   - site_id is never filled here (the engine picks the site, §8.1).

/** What stamping does with one conversation. */
export type OwnerStampAction =
  | 'filled_agrees' // columns already set and equal to the resolver
  | 'filled_disagrees' // columns already set and NOT equal (logged; the resolver answers the rule)
  | 'fill_workflow' // NULL, resolvable through its workflow row → will be filled
  | 'fill_native' // NULL, resolvable through its native account → will be filled
  | 'skip_unresolved' // NULL, the resolver finds no owner → stays NULL
  | 'skip_ambiguous' // NULL, its workflow id is synced under 2+ clients → stays NULL
  | 'skip_foreign_client'; // NULL, the workflow row's client is not of this tenant → stays NULL

export const OWNER_STAMP_ACTIONS: readonly OwnerStampAction[] = [
  'filled_agrees',
  'filled_disagrees',
  'fill_workflow',
  'fill_native',
  'skip_unresolved',
  'skip_ambiguous',
  'skip_foreign_client',
];

/** Before the migration has run (production dry-run), the columns do not exist: read them as NULL. */
const CONVERSATIONS_WITHOUT_OWNER_COLUMNS = `(SELECT own_src.*, NULL::uuid AS client_id, NULL::uuid AS channel_account_id
     FROM conversations own_src)`;

/**
 * One row per conversation: id, tenant_id, action, fill_client_id, fill_channel_account_id.
 * Append a WHERE on `x`. `columnsExist: false` only for a dry-run against a database that has not
 * run migration 1851000000000 yet.
 */
export function ownerStampPlanSql(opts: { columnsExist: boolean } = { columnsExist: true }): string {
  const source = opts.columnsExist ? 'conversations' : CONVERSATIONS_WITHOUT_OWNER_COLUMNS;
  return `SELECT x.id, x.tenant_id,
         CASE WHEN x.client_id IS NOT NULL THEN
                CASE WHEN own.column_state = 'agrees' THEN 'filled_agrees' ELSE 'filled_disagrees' END
              WHEN own.via = 'unresolved' THEN 'skip_unresolved'
              WHEN own.ambiguous THEN 'skip_ambiguous'
              WHEN NOT EXISTS (SELECT 1 FROM clients own_k WHERE own_k.id = own.client_id AND own_k.tenant_id = x.tenant_id)
                THEN 'skip_foreign_client'
              ELSE 'fill_' || own.via END AS action,
         own.client_id AS fill_client_id,
         own.native_account_id AS fill_channel_account_id
    FROM ${source} x
    ${ownerJoin('x')}`;
}

export interface StampedOwner {
  id: string;
  client_id: string;
  channel_account_id: string | null;
}

/**
 * Fill the owner columns of these conversations (only the ones still NULL and resolvable). Returns
 * the rows it wrote. Idempotent: a second call writes nothing. Concurrency-safe: the UPDATE
 * re-checks `client_id IS NULL` on the locked row, so two callers never both write.
 */
export async function stampConversationOwners(
  conversationIds: string[],
  opts: { tenantId?: string; db?: Runner } = {},
): Promise<StampedOwner[]> {
  if (conversationIds.length === 0) return [];
  const sql = `UPDATE conversations c
                  SET client_id = p.fill_client_id, channel_account_id = p.fill_channel_account_id
                 FROM (${ownerStampPlanSql()}
                        WHERE x.id = ANY($1::uuid[]) AND ($2::uuid IS NULL OR x.tenant_id = $2) AND x.client_id IS NULL) p
                WHERE c.id = p.id AND c.tenant_id = p.tenant_id AND c.client_id IS NULL
                  AND p.action IN ('fill_workflow', 'fill_native')
            RETURNING c.id, c.client_id, c.channel_account_id`;
  const params = [conversationIds, opts.tenantId ?? null];
  const r = opts.db ? await opts.db.query<StampedOwner>(sql, params) : await query<StampedOwner>(sql, params);
  return r.rows;
}

let stampFailureCount = 0;

export function getOwnerStampFailureCount(): number {
  return stampFailureCount;
}

/**
 * Run `work` without ever failing the caller: inside a caller transaction (`db` given) it runs in a
 * SAVEPOINT, so an error rolls back ONLY the stamp; the conversation, message or booking it belongs
 * to always goes through (a missed stamp is filled by the next backfill run). Errors are logged and
 * counted.
 */
async function failSafe<T>(db: Runner | undefined, context: Record<string, unknown>, work: () => Promise<T>): Promise<T | null> {
  try {
    if (db) await db.query('SAVEPOINT conversation_owner_stamp');
    const out = await work();
    if (db) await db.query('RELEASE SAVEPOINT conversation_owner_stamp');
    return out;
  } catch (err) {
    if (db) {
      try {
        await db.query('ROLLBACK TO SAVEPOINT conversation_owner_stamp');
      } catch {
        /* the transaction is already aborted; nothing more to do here */
      }
    }
    stampFailureCount += 1;
    logger.warn({ ...context, err: String(err) }, 'conversation owner: stamping the owner columns failed (swallowed; counted)');
    return null;
  }
}

/**
 * THE creator hook: every place that creates a conversation calls this right after creating it
 * (n8n registration, escalations, qualification, booking, the reminder record, the native and the
 * coexistence ingress). Pass `db` when inside a transaction. Never throws.
 */
export async function stampConversationOwner(
  tenantId: string,
  conversationId: string,
  db?: Runner,
): Promise<StampedOwner | null> {
  const rows = await failSafe(db, { tenantId, conversationId }, () =>
    stampConversationOwners([conversationId], { tenantId, db }),
  );
  return rows?.[0] ?? null;
}

/**
 * A workflow changed client (reassignment, or a deleted client's workflows moved to the default
 * client): the resolver's answer for its conversations changed, so their columns are re-derived —
 * emptied (site too: a site of the old client means nothing for the new one) and stamped again.
 * Pass `db` when inside a transaction. Never throws. Returns how many were re-stamped.
 */
export async function restampConversationOwnersForNamespace(
  tenantId: string,
  n8nWorkflowId: string,
  db?: Runner,
): Promise<number> {
  const out = await failSafe(db, { tenantId, n8nWorkflowId }, async () => {
    const run = <R extends QueryResultRow>(sql: string, params: unknown[]) =>
      db ? db.query<R>(sql, params) : query<R>(sql, params);
    await run(
      `UPDATE conversations SET client_id = NULL, channel_account_id = NULL, site_id = NULL
        WHERE tenant_id = $1 AND n8n_workflow_id = $2 AND client_id IS NOT NULL`,
      [tenantId, n8nWorkflowId],
    );
    const all = (
      await run<{ id: string }>(`SELECT id FROM conversations WHERE tenant_id = $1 AND n8n_workflow_id = $2`, [
        tenantId,
        n8nWorkflowId,
      ])
    ).rows.map((r) => r.id);
    return (await stampConversationOwners(all, { tenantId, db })).length;
  });
  return out ?? 0;
}

/** Counts per stamp action over every conversation (read-only). */
export async function countOwnerStampActions(
  opts: { columnsExist?: boolean; tenantId?: string | null; db?: Runner } = {},
): Promise<Record<OwnerStampAction, number> & { total: number }> {
  const sql = `SELECT p.action, count(*)::int AS n
                 FROM (${ownerStampPlanSql({ columnsExist: opts.columnsExist ?? true })}
                        WHERE ($1::uuid IS NULL OR x.tenant_id = $1)) p
                GROUP BY p.action`;
  const params = [opts.tenantId ?? null];
  const r = opts.db
    ? await opts.db.query<{ action: OwnerStampAction; n: number }>(sql, params)
    : await query<{ action: OwnerStampAction; n: number }>(sql, params);
  const counts = Object.fromEntries(OWNER_STAMP_ACTIONS.map((a) => [a, 0])) as Record<OwnerStampAction, number>;
  let total = 0;
  for (const row of r.rows) {
    counts[row.action] = row.n;
    total += row.n;
  }
  return { ...counts, total };
}

/** Conversations whose stored columns disagree with the resolver (ids only, read-only). */
export async function listOwnerColumnDisagreements(
  limit = 50,
  db?: Runner,
): Promise<Array<{ id: string; tenant_id: string; column_client_id: string | null; client_id: string | null; via: ConversationOwnerVia }>> {
  const sql = `SELECT x.id, x.tenant_id, own.column_client_id, own.client_id, own.via
                 FROM conversations x ${ownerJoin('x')}
                WHERE x.client_id IS NOT NULL AND own.column_state = 'disagrees'
                ORDER BY x.id LIMIT $1`;
  const r = db ? await db.query(sql, [limit]) : await query(sql, [limit]);
  return r.rows as Array<{ id: string; tenant_id: string; column_client_id: string | null; client_id: string | null; via: ConversationOwnerVia }>;
}
