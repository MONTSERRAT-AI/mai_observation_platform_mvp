import type { PoolClient, QueryResultRow } from 'pg';
import { query } from '../client.js';

/**
 * OUTBOUND WEBHOOKS — data layer (SQL only). Every function takes tenantId AND clientId and filters
 * by both: a client can never read or touch another client's destinations, triggers or deliveries.
 * Secrets: only getDestinationSecrets (the signer) ever selects the encrypted columns; every
 * other read projects DESTINATION_COLS, which never includes them.
 *
 * Orchestration (validation, limits, audit, transactions) lives in src/outbound/service.ts; the
 * worker's own queue SQL lives in src/outbound/fanout.ts / dispatch.ts.
 */

type Runner = Pick<PoolClient, 'query'>;
const run = <T extends QueryResultRow>(c: Runner | undefined, sql: string, params: unknown[]) =>
  c ? c.query<T>(sql, params) : query<T>(sql, params);

export type DestinationStatus = 'active' | 'paused' | 'auto_paused';
/** saas-4A-4: 'unconfirmed' = a direct reminder whose outcome cannot be known (terminal, never retried). */
export type DeliveryStatus = 'pending' | 'sending' | 'succeeded' | 'failed' | 'expired' | 'cancelled' | 'unconfirmed';

export interface DestinationRow {
  id: string;
  tenant_id: string;
  client_id: string;
  name: string;
  url: string;
  status: DestinationStatus;
  consecutive_failures: number;
  failing_since: Date | null;
  auto_paused_at: Date | null;
  auto_paused_reason: string | null;
  /** The previous secret still signs until this instant (rotation grace); null = none. */
  previous_secret_expires_at: Date | null;
  created_by: string | null;
  created_at: Date;
  updated_at: Date;
}

/** NEVER add the *_secret_encrypted columns here. */
const DESTINATION_COLS = `id, tenant_id, client_id, name, url, status, consecutive_failures, failing_since,
  auto_paused_at, auto_paused_reason,
  CASE WHEN previous_secret_expires_at > now() THEN previous_secret_expires_at END AS previous_secret_expires_at,
  created_by, created_at, updated_at`;

export interface TriggerRow {
  id: string;
  tenant_id: string;
  client_id: string;
  name: string;
  enabled: boolean;
  kind: 'event' | 'scheduled';
  event_type: string | null;
  schedule: Record<string, unknown> | null;
  filters: Record<string, unknown>;
  fields: string[];
  destination_id: string | null;
  template_key: string | null;
  /** HOOKS-3: optional WhatsApp Cloud API template mapping (src/outbound/whatsapp.ts). */
  whatsapp_template: Record<string, unknown> | null;
  /** HOOKS-3: last time it was enabled; a scheduled trigger never fires an occurrence due before it. */
  enabled_at: Date | null;
  /** WA-1 «Necesita revisión»: why the linked Meta template needs attention (null = fine). */
  review_reason: string | null;
  review_flagged_at: Date | null;
  created_by: string | null;
  created_at: Date;
  updated_at: Date;
}

const TRIGGER_COLS = `id, tenant_id, client_id, name, enabled, kind, event_type, schedule, filters, fields, destination_id,
  template_key, whatsapp_template, enabled_at, review_reason, review_flagged_at, created_by, created_at, updated_at`;

export interface DeliveryRow {
  id: string;
  tenant_id: string;
  client_id: string;
  trigger_id: string | null;
  destination_id: string | null;
  event_id: string | null;
  event_type: string | null;
  status: DeliveryStatus;
  attempt_count: number;
  next_attempt_at: Date;
  deadline_at: Date | null;
  last_status_code: number | null;
  last_latency_ms: number | null;
  last_error: string | null;
  last_response_excerpt: string | null;
  external_id: string | null;
  /** saas-4A-4: 'meta' = sent by MAI straight to Meta; null = through the destination's webhook. */
  transport: 'meta' | null;
  is_test: boolean;
  resent_from_delivery_id: string | null;
  created_by: string | null;
  /** HOOKS-3: the occurrence a scheduled delivery is about (all null for event deliveries). */
  occurrence_key: string | null;
  entity_type: string | null;
  entity_id: string | null;
  anchor_at: Date | null;
  fire_at: Date | null;
  /** The trigger's schedule anchor (names the payload type of a scheduled row that never got a payload). */
  schedule_anchor: string | null;
  payload: Record<string, unknown> | null;
  /** The trigger's / destination's name, deleted ones included (the log outlives them). */
  trigger_name: string | null;
  destination_name: string | null;
  created_at: Date;
  updated_at: Date;
  /** created_at at full (microsecond) precision, for the keyset cursor — a JS Date would truncate
   *  to ms and skip rows that share a timestamp (one fan-out transaction). */
  cursor_ts: string;
}

/** A delivery-list row: the list projection never reads the jsonb payload. */
export type DeliveryListRow = Omit<DeliveryRow, 'payload'>;

/** List projection: everything but the jsonb payload (up to 200 rows a page; the view drops it). */
const DELIVERY_LIST_COLS = `d.id, d.tenant_id, d.client_id, d.trigger_id, d.destination_id, d.event_id,
  COALESCE(e.type, d.payload->>'type') AS event_type, d.status, d.attempt_count, d.next_attempt_at, d.deadline_at,
  d.last_status_code, d.last_latency_ms, d.last_error, d.last_response_excerpt, d.external_id, d.transport, d.is_test,
  d.resent_from_delivery_id, d.created_by, d.occurrence_key, d.entity_type, d.entity_id, d.anchor_at, d.fire_at,
  t.schedule->>'anchor' AS schedule_anchor, t.name AS trigger_name, ds.name AS destination_name, d.created_at, d.updated_at,
  to_char(d.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_ts`;

/** Detail projection: the list's columns + the payload. */
const DELIVERY_COLS = `${DELIVERY_LIST_COLS}, d.payload`;

/** FROM + the name joins. The trigger/destination joins deliberately do NOT filter deleted_at: a log
 *  row keeps the name of a trigger or destination deleted after it was sent. Tenant + client scoped. */
const DELIVERY_FROM = `outbound_deliveries d
       LEFT JOIN outbound_events e ON e.id = d.event_id AND e.tenant_id = d.tenant_id AND e.client_id = d.client_id
       LEFT JOIN outbound_triggers t ON t.id = d.trigger_id AND t.tenant_id = d.tenant_id AND t.client_id = d.client_id
       LEFT JOIN outbound_destinations ds ON ds.id = d.destination_id AND ds.tenant_id = d.tenant_id AND ds.client_id = d.client_id`;

export interface AttemptRow {
  attempt_number: number;
  started_at: Date;
  status_code: number | null;
  latency_ms: number | null;
  error: string | null;
  response_excerpt: string | null;
}

// ── Destinations ──────────────────────────────────────────────────────────────

export async function countLiveDestinations(tenantId: string, clientId: string, c?: Runner): Promise<number> {
  const r = await run<{ n: number }>(c, `SELECT count(*)::int AS n FROM outbound_destinations WHERE tenant_id = $1 AND client_id = $2 AND deleted_at IS NULL`, [tenantId, clientId]);
  return r.rows[0]?.n ?? 0;
}

export async function listDestinations(tenantId: string, clientId: string): Promise<DestinationRow[]> {
  const r = await query<DestinationRow>(
    `SELECT ${DESTINATION_COLS} FROM outbound_destinations
      WHERE tenant_id = $1 AND client_id = $2 AND deleted_at IS NULL ORDER BY created_at, id`,
    [tenantId, clientId],
  );
  return r.rows;
}

export async function getDestination(tenantId: string, clientId: string, id: string, c?: Runner, opts: { forUpdate?: boolean } = {}): Promise<DestinationRow | null> {
  const r = await run<DestinationRow>(
    c,
    `SELECT ${DESTINATION_COLS} FROM outbound_destinations
      WHERE tenant_id = $1 AND client_id = $2 AND id = $3 AND deleted_at IS NULL${opts.forUpdate ? ' FOR UPDATE' : ''}`,
    [tenantId, clientId, id],
  );
  return r.rows[0] ?? null;
}

/** The signer's read — the ONLY projection of the encrypted secrets. Scoped like every other read. */
export async function getDestinationSecrets(
  tenantId: string,
  clientId: string,
  id: string,
  c?: Runner,
): Promise<{ secret_encrypted: string; previous_secret_encrypted: string | null; previous_secret_expires_at: Date | null } | null> {
  const r = await run<{ secret_encrypted: string; previous_secret_encrypted: string | null; previous_secret_expires_at: Date | null }>(
    c,
    `SELECT secret_encrypted,
            CASE WHEN previous_secret_expires_at > now() THEN previous_secret_encrypted END AS previous_secret_encrypted,
            CASE WHEN previous_secret_expires_at > now() THEN previous_secret_expires_at END AS previous_secret_expires_at
       FROM outbound_destinations WHERE tenant_id = $1 AND client_id = $2 AND id = $3`,
    [tenantId, clientId, id],
  );
  return r.rows[0] ?? null;
}

export async function insertDestination(
  c: Runner,
  input: { tenantId: string; clientId: string; name: string; url: string; secretEncrypted: string; createdBy: string | null },
): Promise<DestinationRow> {
  const r = await c.query<DestinationRow>(
    `INSERT INTO outbound_destinations (tenant_id, client_id, name, url, secret_encrypted, created_by)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING ${DESTINATION_COLS}`,
    [input.tenantId, input.clientId, input.name, input.url, input.secretEncrypted, input.createdBy],
  );
  return r.rows[0];
}

export async function updateDestinationFields(
  c: Runner,
  tenantId: string,
  clientId: string,
  id: string,
  patch: { name?: string; url?: string },
): Promise<DestinationRow | null> {
  const r = await c.query<DestinationRow>(
    `UPDATE outbound_destinations
        SET name = COALESCE($4, name), url = COALESCE($5, url), updated_at = now()
      WHERE tenant_id = $1 AND client_id = $2 AND id = $3 AND deleted_at IS NULL
      RETURNING ${DESTINATION_COLS}`,
    [tenantId, clientId, id, patch.name ?? null, patch.url ?? null],
  );
  return r.rows[0] ?? null;
}

/** Pause (manual) or resume. Resuming clears the failure streak and the auto-pause record. */
export async function setDestinationStatus(c: Runner, tenantId: string, clientId: string, id: string, status: 'active' | 'paused'): Promise<DestinationRow | null> {
  const r = await c.query<DestinationRow>(
    `UPDATE outbound_destinations
        SET status = $4, updated_at = now(),
            consecutive_failures = CASE WHEN $4 = 'active' THEN 0 ELSE consecutive_failures END,
            failing_since = CASE WHEN $4 = 'active' THEN NULL ELSE failing_since END,
            auto_paused_at = CASE WHEN $4 = 'active' THEN NULL ELSE auto_paused_at END,
            auto_paused_reason = CASE WHEN $4 = 'active' THEN NULL ELSE auto_paused_reason END
      WHERE tenant_id = $1 AND client_id = $2 AND id = $3 AND deleted_at IS NULL
      RETURNING ${DESTINATION_COLS}`,
    [tenantId, clientId, id, status],
  );
  return r.rows[0] ?? null;
}

/** New secret in; the one it replaces keeps signing until `previousExpiresAt`. */
export async function rotateDestinationSecret(
  c: Runner,
  tenantId: string,
  clientId: string,
  id: string,
  newSecretEncrypted: string,
  previousExpiresAt: Date,
): Promise<DestinationRow | null> {
  const r = await c.query<DestinationRow>(
    `UPDATE outbound_destinations
        SET previous_secret_encrypted = secret_encrypted, previous_secret_expires_at = $5,
            secret_encrypted = $4, updated_at = now()
      WHERE tenant_id = $1 AND client_id = $2 AND id = $3 AND deleted_at IS NULL
      RETURNING ${DESTINATION_COLS}`,
    [tenantId, clientId, id, newSecretEncrypted, previousExpiresAt],
  );
  return r.rows[0] ?? null;
}

export async function softDeleteDestination(c: Runner, tenantId: string, clientId: string, id: string): Promise<boolean> {
  const r = await c.query(
    `UPDATE outbound_destinations SET deleted_at = now(), updated_at = now()
      WHERE tenant_id = $1 AND client_id = $2 AND id = $3 AND deleted_at IS NULL`,
    [tenantId, clientId, id],
  );
  return (r.rowCount ?? 0) > 0;
}

export async function countEnabledTriggersForDestination(c: Runner, tenantId: string, clientId: string, destinationId: string): Promise<number> {
  const r = await c.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM outbound_triggers
      WHERE tenant_id = $1 AND client_id = $2 AND destination_id = $3 AND enabled AND deleted_at IS NULL`,
    [tenantId, clientId, destinationId],
  );
  return r.rows[0]?.n ?? 0;
}

// ── Triggers ──────────────────────────────────────────────────────────────────

export async function countLiveTriggers(tenantId: string, clientId: string, c?: Runner): Promise<number> {
  const r = await run<{ n: number }>(c, `SELECT count(*)::int AS n FROM outbound_triggers WHERE tenant_id = $1 AND client_id = $2 AND deleted_at IS NULL`, [tenantId, clientId]);
  return r.rows[0]?.n ?? 0;
}

export async function listTriggers(tenantId: string, clientId: string): Promise<TriggerRow[]> {
  const r = await query<TriggerRow>(
    `SELECT ${TRIGGER_COLS} FROM outbound_triggers WHERE tenant_id = $1 AND client_id = $2 AND deleted_at IS NULL ORDER BY created_at, id`,
    [tenantId, clientId],
  );
  return r.rows;
}

export async function getTrigger(tenantId: string, clientId: string, id: string, c?: Runner, opts: { forUpdate?: boolean } = {}): Promise<TriggerRow | null> {
  const r = await run<TriggerRow>(
    c,
    `SELECT ${TRIGGER_COLS} FROM outbound_triggers
      WHERE tenant_id = $1 AND client_id = $2 AND id = $3 AND deleted_at IS NULL${opts.forUpdate ? ' FOR UPDATE' : ''}`,
    [tenantId, clientId, id],
  );
  return r.rows[0] ?? null;
}

export async function insertTrigger(
  c: Runner,
  input: {
    tenantId: string;
    clientId: string;
    name: string;
    enabled: boolean;
    /** 'event' (event_type set, schedule null) or 'scheduled' (schedule set, event_type null). */
    kind?: 'event' | 'scheduled';
    eventType: string | null;
    schedule?: Record<string, unknown> | null;
    whatsappTemplate?: Record<string, unknown> | null;
    templateKey?: string | null;
    filters: Record<string, unknown>;
    fields: string[];
    destinationId: string | null;
    createdBy: string | null;
  },
): Promise<TriggerRow> {
  const r = await c.query<TriggerRow>(
    `INSERT INTO outbound_triggers (tenant_id, client_id, name, enabled, enabled_at, kind, event_type, schedule, whatsapp_template, template_key,
                                    filters, fields, destination_id, created_by)
     VALUES ($1, $2, $3, $4, CASE WHEN $4 THEN now() END, $5, $6, $7, $8, $9, $10, $11, $12, $13) RETURNING ${TRIGGER_COLS}`,
    [
      input.tenantId,
      input.clientId,
      input.name,
      input.enabled,
      input.kind ?? 'event',
      input.eventType,
      input.schedule ? JSON.stringify(input.schedule) : null,
      input.whatsappTemplate ? JSON.stringify(input.whatsappTemplate) : null,
      input.templateKey ?? null,
      JSON.stringify(input.filters),
      input.fields,
      input.destinationId,
      input.createdBy,
    ],
  );
  return r.rows[0];
}

export async function updateTriggerFields(
  c: Runner,
  tenantId: string,
  clientId: string,
  id: string,
  patch: {
    name?: string;
    filters?: Record<string, unknown>;
    fields?: string[];
    destinationId?: string | null;
    enabled?: boolean;
    schedule?: Record<string, unknown>;
    /** undefined = unchanged; null = remove the template. */
    whatsappTemplate?: Record<string, unknown> | null;
  },
): Promise<TriggerRow | null> {
  const r = await c.query<TriggerRow>(
    `UPDATE outbound_triggers
        SET name = COALESCE($4, name),
            filters = COALESCE($5::jsonb, filters),
            fields = COALESCE($6::text[], fields),
            destination_id = CASE WHEN $12::boolean THEN $7::uuid ELSE destination_id END,
            -- Enabling stamps enabled_at (no backfill of what was due while it was off).
            -- A schedule change on an enabled trigger restarts it too (a longer offset must not make
            -- occurrences already past their new fire time go out late).
            enabled_at = CASE WHEN $8::boolean IS TRUE AND NOT enabled THEN now()
                              WHEN $9::jsonb IS NOT NULL AND enabled AND $9::jsonb IS DISTINCT FROM schedule THEN now()
                              ELSE enabled_at END,
            enabled = COALESCE($8, enabled),
            schedule = COALESCE($9::jsonb, schedule),
            whatsapp_template = CASE WHEN $10::boolean THEN $11::jsonb ELSE whatsapp_template END,
            -- WA-1: a re-saved template was just validated against the current snapshot.
            review_reason = CASE WHEN $10::boolean THEN NULL ELSE review_reason END,
            review_flagged_at = CASE WHEN $10::boolean THEN NULL ELSE review_flagged_at END,
            updated_at = now()
      WHERE tenant_id = $1 AND client_id = $2 AND id = $3 AND deleted_at IS NULL
      RETURNING ${TRIGGER_COLS}`,
    [
      tenantId,
      clientId,
      id,
      patch.name ?? null,
      patch.filters ? JSON.stringify(patch.filters) : null,
      patch.fields ?? null,
      patch.destinationId ?? null,
      patch.enabled ?? null,
      patch.schedule ? JSON.stringify(patch.schedule) : null,
      patch.whatsappTemplate !== undefined,
      patch.whatsappTemplate ? JSON.stringify(patch.whatsappTemplate) : null,
      patch.destinationId !== undefined,
    ],
  );
  return r.rows[0] ?? null;
}

export async function softDeleteTrigger(c: Runner, tenantId: string, clientId: string, id: string): Promise<boolean> {
  const r = await c.query(
    `UPDATE outbound_triggers SET deleted_at = now(), enabled = false, updated_at = now()
      WHERE tenant_id = $1 AND client_id = $2 AND id = $3 AND deleted_at IS NULL`,
    [tenantId, clientId, id],
  );
  return (r.rowCount ?? 0) > 0;
}

/** Of `ids`, the ones that are a live row of this client in `table` (filter-id validation). */
export async function idsBelongingToClient(
  table: 'services' | 'staff' | 'sites',
  tenantId: string,
  clientId: string,
  ids: readonly string[],
): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  // sites + services carry client_id (migration 1782200000000); staff belong to a site of the client.
  const sql =
    table === 'sites'
      ? `SELECT id FROM sites WHERE tenant_id = $1 AND client_id = $2 AND id = ANY($3::uuid[])`
      : table === 'staff'
        ? `SELECT st.id FROM staff st JOIN sites s ON s.id = st.site_id AND s.tenant_id = st.tenant_id
            WHERE st.tenant_id = $1 AND s.client_id = $2 AND st.id = ANY($3::uuid[])`
        : `SELECT id FROM services WHERE tenant_id = $1 AND client_id = $2 AND id = ANY($3::uuid[])`;
  const r = await query<{ id: string }>(sql, [tenantId, clientId, ids]);
  return new Set(r.rows.map((x) => x.id));
}

// ── Audit ─────────────────────────────────────────────────────────────────────

export type OutboundAuditAction =
  | 'destination.created'
  | 'destination.updated'
  | 'destination.deleted'
  | 'destination.paused'
  | 'destination.resumed'
  | 'destination.secret_rotated'
  | 'destination.auto_paused'
  | 'destination.tested'
  | 'trigger.created'
  | 'trigger.updated'
  | 'trigger.deleted'
  | 'trigger.enabled'
  | 'trigger.disabled'
  | 'delivery.resent'
  | 'whatsapp.connected'
  | 'whatsapp.disconnected';

/** Secret-bearing keys are stripped defensively even if a caller passes them. */
const SECRET_KEY_RE = /secret/i;
function scrub(v: Record<string, unknown> | null | undefined): string | null {
  if (!v) return null;
  const out: Record<string, unknown> = {};
  for (const [k, val] of Object.entries(v)) if (!SECRET_KEY_RE.test(k)) out[k] = val;
  return JSON.stringify(out);
}

export async function insertOutboundAudit(
  c: Runner,
  input: {
    tenantId: string;
    clientId: string;
    actorUserId: string | null;
    action: OutboundAuditAction;
    targetType: 'destination' | 'trigger' | 'delivery' | 'whatsapp_connection';
    targetId: string;
    before?: Record<string, unknown> | null;
    after?: Record<string, unknown> | null;
  },
): Promise<void> {
  await c.query(
    `INSERT INTO outbound_config_audit (tenant_id, client_id, actor_user_id, action, target_type, target_id, before, after)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [input.tenantId, input.clientId, input.actorUserId, input.action, input.targetType, input.targetId, scrub(input.before), scrub(input.after)],
  );
}

// ── Deliveries (reads) ────────────────────────────────────────────────────────

export interface DeliveryListFilters {
  status?: DeliveryStatus;
  triggerId?: string;
  destinationId?: string;
  from?: Date;
  to?: Date;
  includeTests?: boolean;
  /** Tests ONLY (is_test = true); wins over includeTests. */
  onlyTests?: boolean;
  /** Virtual "retrying" status (see RETRYING_SQL): waiting for, or in flight on, a 2nd+ attempt. Ignored when `status` is set. */
  retrying?: boolean;
  /** Keyset cursor: the (cursor_ts, id) of the last row of the previous page. */
  before?: { createdAt: string; id: string };
  limit?: number;
}

/**
 * The ONE "retrying" predicate (alias `d` = outbound_deliveries), shared by the `status=retrying`
 * list filter and the summary's `failed_24h` so they cannot drift. A delivery is retrying when it
 * is waiting for a retry (pending after >= 1 attempt) or a retry is in flight (sending on its 2nd+
 * attempt). The dispatcher's claim sets 'sending' AND increments attempt_count in one UPDATE (and a
 * test send is inserted as sending/1), so sending/1 is a FIRST attempt in flight — not a retry.
 */
export const RETRYING_SQL = `((d.status = 'pending' AND d.attempt_count > 0) OR (d.status = 'sending' AND d.attempt_count > 1))`;

export async function listDeliveries(tenantId: string, clientId: string, f: DeliveryListFilters = {}): Promise<DeliveryListRow[]> {
  const params: unknown[] = [tenantId, clientId];
  const where = ['d.tenant_id = $1', 'd.client_id = $2'];
  const add = (sql: string, v: unknown) => {
    params.push(v);
    where.push(sql.replace('?', `$${params.length}`));
  };
  if (f.status) add('d.status = ?', f.status);
  else if (f.retrying) where.push(RETRYING_SQL);
  if (f.triggerId) add('d.trigger_id = ?', f.triggerId);
  if (f.destinationId) add('d.destination_id = ?', f.destinationId);
  if (f.from) add('d.created_at >= ?', f.from);
  if (f.to) add('d.created_at < ?', f.to);
  if (f.onlyTests) where.push('d.is_test = true');
  else if (!f.includeTests) where.push('d.is_test = false');
  if (f.before) {
    params.push(f.before.createdAt, f.before.id);
    where.push(`(d.created_at, d.id) < ($${params.length - 1}::timestamptz, $${params.length}::uuid)`);
  }
  const limit = Math.min(Math.max(f.limit ?? 50, 1), 200);
  params.push(limit);
  const r = await query<DeliveryListRow>(
    `SELECT ${DELIVERY_LIST_COLS}
       FROM ${DELIVERY_FROM}
      WHERE ${where.join(' AND ')}
      ORDER BY d.created_at DESC, d.id DESC
      LIMIT $${params.length}`,
    params,
  );
  return r.rows;
}

export async function getDelivery(tenantId: string, clientId: string, id: string, c?: Runner): Promise<DeliveryRow | null> {
  const r = await run<DeliveryRow>(
    c,
    `SELECT ${DELIVERY_COLS}
       FROM ${DELIVERY_FROM}
      WHERE d.tenant_id = $1 AND d.client_id = $2 AND d.id = $3`,
    [tenantId, clientId, id],
  );
  return r.rows[0] ?? null;
}

export async function listAttempts(tenantId: string, clientId: string, deliveryId: string): Promise<AttemptRow[]> {
  const r = await query<AttemptRow>(
    `SELECT attempt_number, started_at, status_code, latency_ms, error, response_excerpt
       FROM outbound_delivery_attempts
      WHERE tenant_id = $1 AND client_id = $2 AND delivery_id = $3
      ORDER BY attempt_number`,
    [tenantId, clientId, deliveryId],
  );
  return r.rows;
}

export interface SummaryRow {
  id: string;
  last_delivery_at: Date | null;
  last_status: DeliveryStatus | null;
  total_7d: number;
  succeeded_7d: number;
  failed_7d: number;
  /** Real deliveries created in the last 24 h that failed/expired or are waiting for a retry. */
  failed_24h: number;
}

/** Per trigger or per destination: last delivery + 7-day counts + 24-h failures. REAL deliveries only (no tests). */
export async function summarize(tenantId: string, clientId: string, by: 'trigger' | 'destination'): Promise<SummaryRow[]> {
  const col = by === 'trigger' ? 'trigger_id' : 'destination_id';
  const r = await query<SummaryRow>(
    `SELECT d.${col} AS id,
            max(d.created_at) AS last_delivery_at,
            (array_agg(d.status ORDER BY d.created_at DESC))[1] AS last_status,
            count(*) FILTER (WHERE d.created_at >= now() - interval '7 days')::int AS total_7d,
            count(*) FILTER (WHERE d.created_at >= now() - interval '7 days' AND d.status = 'succeeded')::int AS succeeded_7d,
            count(*) FILTER (WHERE d.created_at >= now() - interval '7 days' AND d.status IN ('failed', 'expired', 'unconfirmed'))::int AS failed_7d,
            count(*) FILTER (WHERE d.created_at >= now() - interval '24 hours'
                               AND (d.status IN ('failed', 'expired', 'unconfirmed') OR ${RETRYING_SQL}))::int AS failed_24h
       FROM outbound_deliveries d
      WHERE d.tenant_id = $1 AND d.client_id = $2 AND d.is_test = false AND d.${col} IS NOT NULL
      GROUP BY d.${col}`,
    [tenantId, clientId],
  );
  return r.rows;
}
