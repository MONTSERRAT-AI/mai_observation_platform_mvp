import { pool, query, withTransaction } from '../client.js';
import { restampConversationOwnersForNamespace } from '../../conversations/owner.js';

/**
 * `clients` are platform-managed logical groups of workflows within a tenant
 * (NOT n8n connections — those live in n8nConnections.ts). Every workflow belongs
 * to exactly one client; each tenant has exactly one `is_default` client that is
 * the home for ungrouped/auto-synced workflows.
 */
export interface ClientRow {
  id: string;
  tenant_id: string;
  name: string;
  is_default: boolean;
  logo_url: string | null;
  /** Chart palette slot ('s1'…'s8') chosen by the agency; null = automatic. */
  chart_color: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface ClientWithCount extends ClientRow {
  /** How many workflows this client owns. */
  workflow_count: number;
}

export const CLIENT_COLUMNS = 'id, tenant_id, name, is_default, logo_url, chart_color, created_at, updated_at';

/** The tenant's default client (home for ungrouped workflows), or null. */
export async function getDefaultClientForTenant(tenantId: string): Promise<ClientRow | null> {
  const r = await query<ClientRow>(
    `SELECT ${CLIENT_COLUMNS} FROM clients WHERE tenant_id = $1 AND is_default = true LIMIT 1`,
    [tenantId],
  );
  return r.rows[0] ?? null;
}

/**
 * A single client by id, tenant-scoped (a foreign/bogus id returns null — never
 * another tenant's client). Used by the web routing layer to validate the
 * clientId in a URL and to render the client breadcrumb.
 */
export async function getClientById(params: {
  tenantId: string;
  clientId: string;
}): Promise<ClientRow | null> {
  const r = await query<ClientRow>(
    `SELECT ${CLIENT_COLUMNS} FROM clients WHERE id = $1 AND tenant_id = $2 LIMIT 1`,
    [params.clientId, params.tenantId],
  );
  return r.rows[0] ?? null;
}

/** All clients for a tenant with their workflow counts (default first, then name). */
export async function listClientsForTenant(tenantId: string): Promise<ClientWithCount[]> {
  const r = await query<ClientWithCount>(
    `SELECT c.id, c.tenant_id, c.name, c.is_default, c.logo_url, c.chart_color, c.created_at, c.updated_at,
            count(w.id)::int AS workflow_count
       FROM clients c
       LEFT JOIN workflows w ON w.client_id = c.id
      WHERE c.tenant_id = $1
      GROUP BY c.id
      ORDER BY c.is_default DESC, lower(c.name)`,
    [tenantId],
  );
  return r.rows;
}

/** Create a new NON-default client for a tenant. */
export async function createClient(tenantId: string, name: string): Promise<ClientRow> {
  const r = await query<ClientRow>(
    `INSERT INTO clients (tenant_id, name) VALUES ($1, $2) RETURNING ${CLIENT_COLUMNS}`,
    [tenantId, name],
  );
  return r.rows[0];
}

/** saas-C1: how many n8n workflows are assigned to this client (0 = a business without n8n). */
export async function countWorkflowsForClient(tenantId: string, clientId: string): Promise<number> {
  const r = await query<{ n: number }>(
    `SELECT count(*)::int AS n FROM workflows WHERE tenant_id = $1 AND client_id = $2`,
    [tenantId, clientId],
  );
  return r.rows[0]?.n ?? 0;
}

/** Rename a client (tenant-scoped). Returns true if a row was updated. */
export async function renameClient(params: {
  tenantId: string;
  clientId: string;
  name: string;
}): Promise<boolean> {
  const r = await query(
    `UPDATE clients SET name = $3, updated_at = now() WHERE id = $2 AND tenant_id = $1`,
    [params.tenantId, params.clientId, params.name],
  );
  return (r.rowCount ?? 0) > 0;
}

/**
 * Set (or clear, with null) a client's logo URL (tenant-scoped). The URL is a
 * public storage link produced server-side; this only persists it. Returns true
 * if a row was updated (false if the client isn't this tenant's).
 */
export async function updateClientLogo(params: {
  tenantId: string;
  clientId: string;
  logoUrl: string | null;
}): Promise<boolean> {
  const r = await query(
    `UPDATE clients SET logo_url = $3, updated_at = now() WHERE id = $2 AND tenant_id = $1`,
    [params.tenantId, params.clientId, params.logoUrl],
  );
  return (r.rowCount ?? 0) > 0;
}

/**
 * Set (or clear, with null = automatic) a client's chart color slot (tenant-scoped). The
 * caller validates the slot; the column's CHECK refuses anything else. Returns true if a row
 * was updated (false if the client isn't this tenant's).
 */
export async function updateClientChartColor(params: {
  tenantId: string;
  clientId: string;
  chartColor: string | null;
}): Promise<boolean> {
  const r = await query(
    `UPDATE clients SET chart_color = $3, updated_at = now() WHERE id = $2 AND tenant_id = $1`,
    [params.tenantId, params.clientId, params.chartColor],
  );
  return (r.rowCount ?? 0) > 0;
}

/**
 * Assign a workflow to a client. BOTH the workflow AND the target client are
 * validated to belong to `tenantId`, so a cross-tenant id can never move data.
 * Returns true iff the workflow was (re)assigned.
 */
export async function assignWorkflowToClient(params: {
  tenantId: string;
  workflowId: string;
  clientId: string;
}): Promise<boolean> {
  return withTransaction(async (db) => {
    const r = await db.query<{ n8n_workflow_id: string }>(
      `UPDATE workflows w
          SET client_id = $3, updated_at = now()
        WHERE w.id = $2
          AND w.tenant_id = $1
          AND EXISTS (SELECT 1 FROM clients c WHERE c.id = $3 AND c.tenant_id = $1)
      RETURNING w.n8n_workflow_id`,
      [params.tenantId, params.workflowId, params.clientId],
    );
    // saas-2.2: the resolver's answer for this workflow's conversations just changed — re-derive
    // their owner columns (fail-safe: a failure never undoes the reassignment).
    if (r.rows[0]) await restampConversationOwnersForNamespace(params.tenantId, r.rows[0].n8n_workflow_id, db);
    return (r.rowCount ?? 0) > 0;
  });
}

/** How many tenant members are scoped to this client (RBAC member assignments). */
export async function countMembersAssignedToClient(params: {
  tenantId: string;
  clientId: string;
}): Promise<number> {
  const r = await query<{ n: number }>(
    `SELECT count(*)::int AS n FROM tenant_members WHERE member_client_id = $1 AND tenant_id = $2`,
    [params.clientId, params.tenantId],
  );
  return r.rows[0]?.n ?? 0;
}

/**
 * Delete a NON-default client. Its workflows are first reassigned to the tenant's
 * default client (never orphaned or deleted); the default client itself cannot be
 * deleted. Atomic. Returns 'deleted' | 'not_found' (not this tenant's) |
 * 'is_default' (refused) | 'has_members' (RBAC members are scoped to it — the
 * composite FK would block the delete; reassign/remove them first).
 */
export async function deleteClient(params: {
  tenantId: string;
  clientId: string;
}): Promise<'deleted' | 'not_found' | 'is_default' | 'has_members'> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const target = await client.query<{ is_default: boolean }>(
      `SELECT is_default FROM clients WHERE id = $1 AND tenant_id = $2 FOR UPDATE`,
      [params.clientId, params.tenantId],
    );
    if (target.rows.length === 0) {
      await client.query('ROLLBACK');
      return 'not_found';
    }
    if (target.rows[0].is_default) {
      await client.query('ROLLBACK');
      return 'is_default';
    }
    // RBAC: a client with members scoped to it can't be deleted (the composite FK
    // tenant_members.(member_client_id,tenant_id) → clients would block it). Surface
    // a clean result so the UI can ask the owner to reassign/remove them first,
    // rather than letting an opaque FK error escape.
    const assigned = await client.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM tenant_members WHERE member_client_id = $1 AND tenant_id = $2`,
      [params.clientId, params.tenantId],
    );
    if ((assigned.rows[0]?.n ?? 0) > 0) {
      await client.query('ROLLBACK');
      return 'has_members';
    }
    const def = await client.query<{ id: string }>(
      `SELECT id FROM clients WHERE tenant_id = $1 AND is_default = true LIMIT 1`,
      [params.tenantId],
    );
    const defaultId = def.rows[0]?.id;
    if (!defaultId) {
      await client.query('ROLLBACK');
      throw new Error('tenant has no default client');
    }
    const moved = await client.query<{ n8n_workflow_id: string }>(
      `UPDATE workflows SET client_id = $1, updated_at = now() WHERE client_id = $2 AND tenant_id = $3
       RETURNING n8n_workflow_id`,
      [defaultId, params.clientId, params.tenantId],
    );
    // saas-2.2: those workflows' conversations now resolve to the default client — re-derive their
    // owner columns (fail-safe). Anything still pointing at this client is emptied by the FK below.
    for (const id of new Set(moved.rows.map((r) => r.n8n_workflow_id))) {
      await restampConversationOwnersForNamespace(params.tenantId, id, client);
    }
    await client.query(`DELETE FROM clients WHERE id = $1 AND tenant_id = $2`, [
      params.clientId,
      params.tenantId,
    ]);
    await client.query('COMMIT');
    return 'deleted';
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}
