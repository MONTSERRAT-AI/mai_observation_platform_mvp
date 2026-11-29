import type { PoolClient } from 'pg';
import { query } from '../db/client.js';

/**
 * THE conversation-owner resolver (saas-2.1). The one place in MAI that answers «which client
 * owns this conversation?». Every reader that scopes conversations by client, or that serves
 * a conversation to a client role, goes through here; `test/unit/conversationOwnerContract.test.ts`
 * fails the build if owner logic appears anywhere else.
 *
 * `conversations` has no client column (that is saas-2.2). Today a conversation is owned:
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
 */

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
}

/**
 * A LATERAL subquery that yields EXACTLY ONE row for the conversation aliased `conv`, with columns:
 *   client_id uuid | via text | ambiguous bool | workflow_name text |
 *   workflow_client_ids uuid[] | workflow_connection_ids uuid[]
 *
 * Use it as `JOIN LATERAL (${conversationOwnerLateral('c')}) own ON true` and filter on
 * `own.client_id = $n` (see `ownerJoin` / `ownedBy`). It only reads columns of `conv`
 * (id, tenant_id, n8n_workflow_id), so it works inside any query shape. `conv` must be a plain
 * SQL identifier.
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
           COALESCE(own_wfs.connection_ids, ARRAY[]::uuid[]) AS workflow_connection_ids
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
        SELECT own_cc.client_id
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

/** The predicate «owned by this client through an UNAMBIGUOUS workflow row» — the value
 *  dashboard's rule (a workflow id synced under 2+ clients is excluded, never guessed). */
export function ownedUnambiguouslyBy(as: string, clientExpr: string): string {
  assertIdentifier(as);
  return `(${as}.via = 'workflow' AND NOT ${as}.ambiguous AND ${as}.client_id = ${clientExpr})`;
}

type Runner = Pick<PoolClient, 'query'>;

interface OwnerRow {
  client_id: string | null;
  via: ConversationOwnerVia;
  ambiguous: boolean;
  workflow_name: string | null;
  workflow_client_ids: string[];
  workflow_connection_ids: string[];
}

function toOwner(r: OwnerRow): ConversationOwner {
  return {
    clientId: r.client_id,
    via: r.via,
    ambiguous: r.ambiguous,
    workflowName: r.workflow_name,
    workflowClientIds: r.workflow_client_ids ?? [],
    workflowConnectionIds: r.workflow_connection_ids ?? [],
  };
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
  return r.rows[0] ? toOwner(r.rows[0]) : null;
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
  return new Map(r.rows.map((row) => [row.id, toOwner(row)]));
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
