import type { PoolClient, QueryResultRow } from 'pg';
import { query } from '../client.js';

/**
 * WA-1 — WhatsApp (Meta) template-management connection + cached catalog. SQL only; every function
 * is scoped by (tenantId, clientId). The encrypted token is selected ONLY by getConnectionSecret
 * (the Meta client's caller); every other read projects CONNECTION_COLS, which never includes it.
 */

type Runner = Pick<PoolClient, 'query'>;
const run = <T extends QueryResultRow>(c: Runner | undefined, sql: string, params: unknown[]) => (c ? c.query<T>(sql, params) : query<T>(sql, params));

export type ConnectionStatus = 'ok' | 'invalid' | 'unchecked';

export interface ConnectionRow {
  id: string;
  tenant_id: string;
  client_id: string;
  waba_id: string;
  waba_name: string | null;
  token_hint: string;
  graph_api_version: string;
  status: ConnectionStatus;
  last_checked_at: Date | null;
  last_error: string | null;
  templates_fetched_at: Date | null;
  templates_error: string | null;
  created_at: Date;
  updated_at: Date;
}

const CONNECTION_COLS = `id, tenant_id, client_id, waba_id, waba_name, token_hint, graph_api_version, status, last_checked_at, last_error,
  templates_fetched_at, templates_error, created_at, updated_at`;

export async function getConnection(tenantId: string, clientId: string, c?: Runner): Promise<ConnectionRow | null> {
  const r = await run<ConnectionRow>(c, `SELECT ${CONNECTION_COLS} FROM whatsapp_meta_connections WHERE tenant_id = $1 AND client_id = $2`, [tenantId, clientId]);
  return r.rows[0] ?? null;
}

/** For the Meta client only: the encrypted token + what is needed to call Meta. */
export async function getConnectionSecret(
  tenantId: string,
  clientId: string,
): Promise<{ waba_id: string; access_token_encrypted: string; graph_api_version: string } | null> {
  const r = await query<{ waba_id: string; access_token_encrypted: string; graph_api_version: string }>(
    `SELECT waba_id, access_token_encrypted, graph_api_version FROM whatsapp_meta_connections WHERE tenant_id = $1 AND client_id = $2`,
    [tenantId, clientId],
  );
  return r.rows[0] ?? null;
}

/** Save (insert or replace) a connection that was JUST validated against Meta. A replaced WABA drops
 *  the old cached catalog (it belonged to another account). */
export async function upsertConnection(
  c: Runner,
  p: { tenantId: string; clientId: string; wabaId: string; wabaName: string | null; tokenEncrypted: string; tokenHint: string; graphApiVersion: string; userId: string | null },
): Promise<ConnectionRow> {
  const prev = await c.query<{ waba_id: string }>(`SELECT waba_id FROM whatsapp_meta_connections WHERE tenant_id = $1 AND client_id = $2 FOR UPDATE`, [p.tenantId, p.clientId]);
  if (prev.rows[0] && prev.rows[0].waba_id !== p.wabaId) {
    await c.query(`DELETE FROM whatsapp_meta_templates WHERE tenant_id = $1 AND client_id = $2`, [p.tenantId, p.clientId]);
  }
  const r = await c.query<ConnectionRow>(
    `INSERT INTO whatsapp_meta_connections (tenant_id, client_id, waba_id, waba_name, access_token_encrypted, token_hint, graph_api_version,
                                            status, last_checked_at, last_error, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'ok', now(), NULL, $8)
     ON CONFLICT (tenant_id, client_id) DO UPDATE
       SET waba_id = EXCLUDED.waba_id, waba_name = EXCLUDED.waba_name, access_token_encrypted = EXCLUDED.access_token_encrypted,
           token_hint = EXCLUDED.token_hint, graph_api_version = EXCLUDED.graph_api_version, status = 'ok', last_checked_at = now(),
           last_error = NULL, created_by = EXCLUDED.created_by, updated_at = now(),
           templates_fetched_at = CASE WHEN whatsapp_meta_connections.waba_id = EXCLUDED.waba_id THEN whatsapp_meta_connections.templates_fetched_at END,
           templates_error = NULL
     RETURNING ${CONNECTION_COLS}`,
    [p.tenantId, p.clientId, p.wabaId, p.wabaName, p.tokenEncrypted, p.tokenHint, p.graphApiVersion, p.userId],
  );
  return r.rows[0];
}

export async function recordConnectionCheck(
  tenantId: string,
  clientId: string,
  p: { status: ConnectionStatus; error: string | null; wabaName?: string | null },
): Promise<ConnectionRow | null> {
  const r = await query<ConnectionRow>(
    `UPDATE whatsapp_meta_connections
        SET status = $3, last_error = $4, last_checked_at = now(), waba_name = COALESCE($5, waba_name), updated_at = now()
      WHERE tenant_id = $1 AND client_id = $2
      RETURNING ${CONNECTION_COLS}`,
    [tenantId, clientId, p.status, p.error ? p.error.slice(0, 300) : null, p.wabaName ?? null],
  );
  return r.rows[0] ?? null;
}

/** `keepTemplates`: saas-4A-3 — the cache is being read through the WhatsApp connection (same WABA),
 *  so removing the WA-1 token must not empty it. */
export async function deleteConnection(c: Runner, tenantId: string, clientId: string, opts: { keepTemplates?: boolean } = {}): Promise<boolean> {
  if (!opts.keepTemplates) await c.query(`DELETE FROM whatsapp_meta_templates WHERE tenant_id = $1 AND client_id = $2`, [tenantId, clientId]);
  const r = await c.query(`DELETE FROM whatsapp_meta_connections WHERE tenant_id = $1 AND client_id = $2`, [tenantId, clientId]);
  return (r.rowCount ?? 0) > 0;
}

// ── template cache ────────────────────────────────────────────────────────────

export interface TemplateRow {
  meta_id: string;
  name: string;
  language: string;
  status: string;
  category: string;
  parameter_format: 'POSITIONAL' | 'NAMED';
  components: unknown[];
  structure_hash: string;
  fetched_at: Date;
}

const TEMPLATE_COLS = `meta_id, name, language, status, category, parameter_format, components, structure_hash, fetched_at`;

export interface TemplateUpsert {
  meta_id: string;
  name: string;
  language: string;
  status: string;
  category: string;
  parameter_format: 'POSITIONAL' | 'NAMED';
  components: unknown[];
  structure_hash: string;
}

/** Where the catalog is read from (saas-4A-3): the WA-1 Integraciones token, or the WhatsApp connection. */
export type CatalogSourceKind = 'integration' | 'connection';

/** Replace the client's whole cached catalog with a fresh, COMPLETE fetch (a template no longer in
 *  Meta disappears — a linked trigger then reads «se eliminó»), and stamp the source it came from. */
export async function replaceTemplates(c: Runner, tenantId: string, clientId: string, rows: TemplateUpsert[], source: CatalogSourceKind = 'integration'): Promise<void> {
  await c.query(`DELETE FROM whatsapp_meta_templates WHERE tenant_id = $1 AND client_id = $2`, [tenantId, clientId]);
  if (rows.length) {
    await c.query(
      `INSERT INTO whatsapp_meta_templates (tenant_id, client_id, meta_id, name, language, status, category, parameter_format, components, structure_hash, fetched_at)
       SELECT $1, $2, x.meta_id, x.name, x.language, x.status, x.category, x.parameter_format, x.components, x.structure_hash, now()
         FROM jsonb_to_recordset($3::jsonb) AS x(meta_id text, name text, language text, status text, category text, parameter_format text,
                                                 components jsonb, structure_hash text)
       ON CONFLICT (tenant_id, client_id, meta_id) DO NOTHING`,
      [tenantId, clientId, JSON.stringify(rows)],
    );
  }
  await c.query(
    source === 'connection'
      ? `UPDATE whatsapp_template_catalog_state SET templates_fetched_at = now(), templates_error = NULL, updated_at = now() WHERE tenant_id = $1 AND client_id = $2`
      : `UPDATE whatsapp_meta_connections SET templates_fetched_at = now(), templates_error = NULL, updated_at = now() WHERE tenant_id = $1 AND client_id = $2`,
    [tenantId, clientId],
  );
}

export async function recordTemplatesError(tenantId: string, clientId: string, error: string): Promise<void> {
  await query(`UPDATE whatsapp_meta_connections SET templates_error = $3, updated_at = now() WHERE tenant_id = $1 AND client_id = $2`, [
    tenantId,
    clientId,
    error.slice(0, 300),
  ]);
}

export async function listTemplates(tenantId: string, clientId: string, c?: Runner): Promise<TemplateRow[]> {
  const r = await run<TemplateRow>(c, `SELECT ${TEMPLATE_COLS} FROM whatsapp_meta_templates WHERE tenant_id = $1 AND client_id = $2 ORDER BY name, language`, [
    tenantId,
    clientId,
  ]);
  return r.rows;
}

export async function getTemplate(tenantId: string, clientId: string, metaId: string, c?: Runner): Promise<TemplateRow | null> {
  const r = await run<TemplateRow>(c, `SELECT ${TEMPLATE_COLS} FROM whatsapp_meta_templates WHERE tenant_id = $1 AND client_id = $2 AND meta_id = $3`, [
    tenantId,
    clientId,
    metaId,
  ]);
  return r.rows[0] ?? null;
}

// ── the daily sweep ───────────────────────────────────────────────────────────

/** Claim up to `limit` connections whose catalog is older than `staleMs` (or never fetched), with a
 *  lease so a second worker instance skips them. */
export async function claimStaleConnections(staleMs: number, leaseMs: number, limit: number): Promise<{ tenant_id: string; client_id: string }[]> {
  const r = await query<{ tenant_id: string; client_id: string }>(
    `UPDATE whatsapp_meta_connections w
        SET refresh_lease_until = now() + ($2::bigint * interval '1 millisecond')
      WHERE w.id IN (
              SELECT id FROM whatsapp_meta_connections
               WHERE (templates_fetched_at IS NULL OR templates_fetched_at < now() - ($1::bigint * interval '1 millisecond'))
                 AND (last_checked_at IS NULL OR last_checked_at < now() - ($1::bigint * interval '1 millisecond'))
                 AND (refresh_lease_until IS NULL OR refresh_lease_until < now())
                 -- saas-4A-3: a client whose catalog is read through the WhatsApp connection is swept
                 -- by claimStaleCatalogStates (its WA-1 row's stamps no longer move).
                 AND NOT EXISTS (SELECT 1 FROM whatsapp_template_catalog_state s
                                  WHERE s.tenant_id = whatsapp_meta_connections.tenant_id AND s.client_id = whatsapp_meta_connections.client_id
                                    AND s.last_checked_at >= now() - ($1::bigint * interval '1 millisecond'))
               ORDER BY templates_fetched_at NULLS FIRST
               LIMIT $3
               FOR UPDATE SKIP LOCKED)
      RETURNING w.tenant_id, w.client_id`,
    [staleMs, leaseMs, limit],
  );
  return r.rows;
}

// ── saas-4A-3: freshness of a catalog read through the WhatsApp connection ────

export interface CatalogStateRow {
  tenant_id: string;
  client_id: string;
  account_id: string | null;
  waba_id: string | null;
  status: ConnectionStatus;
  last_checked_at: Date | null;
  last_error: string | null;
  templates_fetched_at: Date | null;
  templates_error: string | null;
}

const STATE_COLS = `tenant_id, client_id, account_id, waba_id, status, last_checked_at, last_error, templates_fetched_at, templates_error`;

export async function getCatalogState(tenantId: string, clientId: string, c?: Runner): Promise<CatalogStateRow | null> {
  const r = await run<CatalogStateRow>(c, `SELECT ${STATE_COLS} FROM whatsapp_template_catalog_state WHERE tenant_id = $1 AND client_id = $2`, [tenantId, clientId]);
  return r.rows[0] ?? null;
}

/**
 * The state row for a catalog about to be read through `accountId` (WABA `wabaId`). A DIFFERENT WABA
 * than the one the cache belongs to empties the cache first (those templates were another account's)
 * and resets its freshness. Never touches WA-1's row.
 */
export async function ensureCatalogState(c: Runner, tenantId: string, clientId: string, accountId: string, wabaId: string): Promise<CatalogStateRow> {
  const prev = await c.query<{ waba_id: string | null }>(`SELECT waba_id FROM whatsapp_template_catalog_state WHERE tenant_id = $1 AND client_id = $2 FOR UPDATE`, [tenantId, clientId]);
  const changed = prev.rows[0] && prev.rows[0].waba_id !== null && prev.rows[0].waba_id !== wabaId;
  if (changed) await c.query(`DELETE FROM whatsapp_meta_templates WHERE tenant_id = $1 AND client_id = $2`, [tenantId, clientId]);
  const r = await c.query<CatalogStateRow>(
    `INSERT INTO whatsapp_template_catalog_state (tenant_id, client_id, account_id, waba_id)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (tenant_id, client_id) DO UPDATE
       SET account_id = EXCLUDED.account_id, waba_id = EXCLUDED.waba_id, updated_at = now(),
           templates_fetched_at = CASE WHEN $5::boolean THEN NULL ELSE whatsapp_template_catalog_state.templates_fetched_at END
     RETURNING ${STATE_COLS}`,
    [tenantId, clientId, accountId, wabaId, Boolean(changed)],
  );
  return r.rows[0];
}

export async function recordCatalogStateCheck(tenantId: string, clientId: string, p: { status: ConnectionStatus; error: string | null }): Promise<void> {
  await query(
    `UPDATE whatsapp_template_catalog_state SET status = $3, last_error = $4, last_checked_at = now(), updated_at = now() WHERE tenant_id = $1 AND client_id = $2`,
    [tenantId, clientId, p.status, p.error ? p.error.slice(0, 300) : null],
  );
}

export async function recordCatalogStateTemplatesError(tenantId: string, clientId: string, error: string): Promise<void> {
  await query(`UPDATE whatsapp_template_catalog_state SET templates_error = $3, updated_at = now() WHERE tenant_id = $1 AND client_id = $2`, [
    tenantId,
    clientId,
    error.slice(0, 300),
  ]);
}

/**
 * The daily sweep for catalogs read through the connection: claim up to `limit` rows not checked
 * within `staleMs`. The claim stamps `last_checked_at`, so a row whose refresh ends up going through
 * WA-1 (or fails) is still claimed at most once per `staleMs` — never every lease.
 */
export async function claimStaleCatalogStates(staleMs: number, leaseMs: number, limit: number): Promise<{ tenant_id: string; client_id: string }[]> {
  const r = await query<{ tenant_id: string; client_id: string }>(
    `UPDATE whatsapp_template_catalog_state s
        SET refresh_lease_until = now() + ($2::bigint * interval '1 millisecond'), last_checked_at = now()
      WHERE (s.tenant_id, s.client_id) IN (
              SELECT tenant_id, client_id FROM whatsapp_template_catalog_state
               WHERE (last_checked_at IS NULL OR last_checked_at < now() - ($1::bigint * interval '1 millisecond'))
                 AND (refresh_lease_until IS NULL OR refresh_lease_until < now())
               ORDER BY last_checked_at NULLS FIRST
               LIMIT $3
               FOR UPDATE SKIP LOCKED)
      RETURNING s.tenant_id, s.client_id`,
    [staleMs, leaseMs, limit],
  );
  return r.rows;
}

// ── triggers linked to a template («Necesita revisión») ───────────────────────

export interface LinkedTriggerRow {
  id: string;
  name: string;
  enabled: boolean;
  whatsapp_template: Record<string, unknown>;
  review_reason: string | null;
}

/** Live triggers of the client that carry a WhatsApp template (linked or manual). */
export async function listTemplateTriggers(tenantId: string, clientId: string, c?: Runner): Promise<LinkedTriggerRow[]> {
  const r = await run<LinkedTriggerRow>(
    c,
    `SELECT id, name, enabled, whatsapp_template, review_reason FROM outbound_triggers
      WHERE tenant_id = $1 AND client_id = $2 AND deleted_at IS NULL AND whatsapp_template IS NOT NULL
      ORDER BY created_at`,
    [tenantId, clientId],
  );
  return r.rows;
}

/** Set or clear «Necesita revisión». Only writes when the reason actually changes. */
export async function setTriggerReview(c: Runner | undefined, tenantId: string, clientId: string, triggerId: string, reason: string | null): Promise<boolean> {
  const r = await run(
    c,
    `UPDATE outbound_triggers
        SET review_reason = $4, review_flagged_at = CASE WHEN $4::text IS NULL THEN NULL ELSE COALESCE(review_flagged_at, now()) END
      WHERE tenant_id = $1 AND client_id = $2 AND id = $3 AND review_reason IS DISTINCT FROM $4::text`,
    [tenantId, clientId, triggerId, reason ? reason.slice(0, 300) : null],
  );
  return (r.rowCount ?? 0) > 0;
}
