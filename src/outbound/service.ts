import { randomUUID } from 'node:crypto';
import { pool, query, withTransaction } from '../db/client.js';
import { localWallClockToUtc } from '../scheduling/timezone.js';
import { encrypt } from '../crypto.js';
import {
  countEnabledTriggersForDestination,
  countLiveDestinations,
  countLiveTriggers,
  getDelivery,
  getDestination,
  getTrigger,
  idsBelongingToClient,
  insertDestination,
  insertOutboundAudit,
  insertTrigger,
  listAttempts,
  rotateDestinationSecret,
  setDestinationStatus,
  softDeleteDestination,
  softDeleteTrigger,
  updateDestinationFields,
  updateTriggerFields,
  type DeliveryListRow,
  type DeliveryRow,
  type DestinationRow,
  type TriggerRow,
} from '../db/repositories/outbound.js';
import { MAX_DESTINATIONS_PER_CLIENT, MAX_TRIGGERS_PER_CLIENT, RESEND_RATE_WINDOW_MS, SECRET_ROTATION_GRACE_MS, publicId } from './constants.js';
import { CLAIM_COLS, defaultDispatchDeps, deliverClaimed, type ClaimedDelivery, type DispatchDeps } from './dispatch.js';
import { parseFilters } from './filters.js';
import { isoWithOffset, localDate, localText, localTime } from './localTime.js';
import { buildEnvelope, selectData, serializeEnvelope, withDeliveryId, type Envelope } from './payload.js';
import { isOutboundEventType, outboundEventDef, validateFields, type OutboundEventType } from './registry.js';
import { generateSecret } from './signing.js';
import { buildAppointmentSnapshot, buildConversationSnapshot, buildPaymentSnapshot, conversationUrl, type Snapshot } from './snapshot.js';
import { URL_POLICY_MESSAGE, resolveOutboundUrl } from './urlPolicy.js';

/**
 * OUTBOUND CONFIG SERVICE — every operation the hooks-2 UI performs, behind the JSON routes
 * (web/app/api/outbound/[clientId]/…). The caller (the route) has ALREADY authorized the login for
 * `automations.outbound.manage` on `ctx.clientId`; everything here is additionally scoped by
 * (tenantId, clientId) at the SQL level, and every id in a request is proven to belong to that client.
 *
 * Mutations run in one transaction with their audit row (actor, before/after — never a secret).
 * Secrets are returned ONLY by createDestination / rotateDestinationSecret, once.
 */

export interface OutboundCtx {
  tenantId: string;
  clientId: string;
  actorUserId: string;
}

export type ServiceResult<T> = { ok: true; value: T } | { ok: false; status: 400 | 404 | 409 | 422 | 429; error: string };

const fail = (status: 400 | 404 | 409 | 422 | 429, error: string): { ok: false; status: typeof status; error: string } => ({ ok: false, status, error });
const NOT_FOUND = 'No encontrado.';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Network seam (tests only): DNS + HTTP for URL validation and test sends. Process-global (not
 *  module state) because the web app reaches this module through the `@worker/*` alias, which can be
 *  a different module instance than a test's relative import. Inert outside NODE_ENV=test. */
type NetworkSeam = Pick<DispatchDeps, 'lookup' | 'transport'>;
const SEAM = Symbol.for('mai.outbound.networkSeam');
export function setOutboundNetworkForTests(seam: NetworkSeam | null): void {
  if (process.env.NODE_ENV !== 'test') throw new Error('setOutboundNetworkForTests is test-only');
  (globalThis as Record<symbol, unknown>)[SEAM] = seam;
}
function deps(): DispatchDeps {
  const d = defaultDispatchDeps();
  const seam = process.env.NODE_ENV === 'test' ? ((globalThis as Record<symbol, unknown>)[SEAM] as NetworkSeam | null | undefined) : null;
  return seam ? { ...d, ...seam } : d;
}

// ── views (what the API returns) ──────────────────────────────────────────────

export interface DestinationView {
  id: string;
  name: string;
  url: string;
  status: DestinationRow['status'];
  consecutive_failures: number;
  failing_since: string | null;
  auto_paused_at: string | null;
  auto_paused_reason: string | null;
  /** The previous secret still signs (second v1) until then; null = no rotation in progress. */
  previous_secret_expires_at: string | null;
  created_at: string;
  updated_at: string;
}

const iso = (d: Date | null) => (d ? new Date(d).toISOString() : null);

export function destinationView(r: DestinationRow): DestinationView {
  return {
    id: r.id,
    name: r.name,
    url: r.url,
    status: r.status,
    consecutive_failures: r.consecutive_failures,
    failing_since: iso(r.failing_since),
    auto_paused_at: iso(r.auto_paused_at),
    auto_paused_reason: r.auto_paused_reason,
    previous_secret_expires_at: iso(r.previous_secret_expires_at),
    created_at: iso(r.created_at)!,
    updated_at: iso(r.updated_at)!,
  };
}

export interface TriggerView {
  id: string;
  name: string;
  enabled: boolean;
  kind: TriggerRow['kind'];
  event_type: string | null;
  filters: Record<string, unknown>;
  fields: string[];
  destination_id: string;
  template_key: string | null;
  created_at: string;
  updated_at: string;
}

export function triggerView(r: TriggerRow): TriggerView {
  return {
    id: r.id,
    name: r.name,
    enabled: r.enabled,
    kind: r.kind,
    event_type: r.event_type,
    filters: r.filters ?? {},
    fields: r.fields ?? [],
    destination_id: r.destination_id,
    template_key: r.template_key,
    created_at: iso(r.created_at)!,
    updated_at: iso(r.updated_at)!,
  };
}

export interface DeliveryView {
  id: string;
  event_id: string | null;
  event_type: string | null;
  trigger_id: string | null;
  /** Name of the trigger / destination, kept after they are deleted. null for a test without a
   *  trigger (its payload says "Prueba"). */
  trigger_name: string | null;
  destination_id: string;
  destination_name: string | null;
  status: DeliveryRow['status'];
  attempt_count: number;
  next_attempt_at: string | null;
  deadline_at: string | null;
  last_status_code: number | null;
  last_latency_ms: number | null;
  last_error: string | null;
  last_response_excerpt: string | null;
  external_id: string | null;
  is_test: boolean;
  resent_from_delivery_id: string | null;
  created_at: string;
  updated_at: string;
}

export function deliveryView(r: DeliveryListRow): DeliveryView {
  return {
    id: publicId('dlv', r.id),
    event_id: r.event_id ? publicId('evt', r.event_id) : null,
    event_type: r.event_type,
    trigger_id: r.trigger_id,
    trigger_name: r.trigger_name,
    destination_id: r.destination_id,
    destination_name: r.destination_name,
    status: r.status,
    attempt_count: r.attempt_count,
    next_attempt_at: r.status === 'pending' ? iso(r.next_attempt_at) : null,
    deadline_at: iso(r.deadline_at),
    last_status_code: r.last_status_code,
    last_latency_ms: r.last_latency_ms,
    last_error: r.last_error,
    last_response_excerpt: r.last_response_excerpt,
    external_id: r.external_id,
    is_test: r.is_test,
    resent_from_delivery_id: r.resent_from_delivery_id ? publicId('dlv', r.resent_from_delivery_id) : null,
    created_at: iso(r.created_at)!,
    updated_at: iso(r.updated_at)!,
  };
}

const destAudit = (r: DestinationRow) => ({ name: r.name, url: r.url, status: r.status });
const trigAudit = (r: TriggerRow) => ({ name: r.name, enabled: r.enabled, event_type: r.event_type, fields: r.fields, filters: r.filters, destination_id: r.destination_id });

function cleanName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const t = raw.trim().replace(/\s+/g, ' ');
  return t.length >= 1 && t.length <= 120 ? t : null;
}

async function validateUrl(raw: unknown): Promise<ServiceResult<string>> {
  const r = await resolveOutboundUrl(raw, deps().lookup);
  if (!r.ok) return fail(422, URL_POLICY_MESSAGE[r.error]);
  return { ok: true, value: r.url.toString() };
}

// ── destinations ──────────────────────────────────────────────────────────────

export async function createDestination(ctx: OutboundCtx, input: { name?: unknown; url?: unknown }): Promise<ServiceResult<{ destination: DestinationView; secret: string }>> {
  const name = cleanName(input.name);
  if (!name) return fail(422, 'Escribe un nombre (hasta 120 caracteres).');
  const url = await validateUrl(input.url);
  if (!url.ok) return url;
  const secret = generateSecret();
  return withTransaction(async (c) => {
    // Serialise creates per client so two parallel requests can't both pass the limit.
    await c.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`outbound-dest:${ctx.clientId}`]);
    if ((await countLiveDestinations(ctx.tenantId, ctx.clientId, c)) >= MAX_DESTINATIONS_PER_CLIENT) {
      return fail(409, `Puedes tener hasta ${MAX_DESTINATIONS_PER_CLIENT} destinos.`);
    }
    const row = await insertDestination(c, { tenantId: ctx.tenantId, clientId: ctx.clientId, name, url: url.value, secretEncrypted: encrypt(secret), createdBy: ctx.actorUserId });
    await insertOutboundAudit(c, { ...auditBase(ctx), action: 'destination.created', targetType: 'destination', targetId: row.id, after: destAudit(row) });
    return { ok: true as const, value: { destination: destinationView(row), secret } };
  });
}

const auditBase = (ctx: OutboundCtx) => ({ tenantId: ctx.tenantId, clientId: ctx.clientId, actorUserId: ctx.actorUserId });

export async function updateDestination(ctx: OutboundCtx, id: string, input: { name?: unknown; url?: unknown }): Promise<ServiceResult<DestinationView>> {
  const patch: { name?: string; url?: string } = {};
  if (input.name !== undefined) {
    const n = cleanName(input.name);
    if (!n) return fail(422, 'Escribe un nombre (hasta 120 caracteres).');
    patch.name = n;
  }
  if (input.url !== undefined) {
    const u = await validateUrl(input.url);
    if (!u.ok) return u;
    patch.url = u.value;
  }
  if (!patch.name && !patch.url) return fail(400, 'Nada que cambiar.');
  return withTransaction(async (c) => {
    const before = await getDestination(ctx.tenantId, ctx.clientId, id, c, { forUpdate: true });
    if (!before) return fail(404, NOT_FOUND);
    const after = await updateDestinationFields(c, ctx.tenantId, ctx.clientId, id, patch);
    if (!after) return fail(404, NOT_FOUND);
    await insertOutboundAudit(c, { ...auditBase(ctx), action: 'destination.updated', targetType: 'destination', targetId: id, before: destAudit(before), after: destAudit(after) });
    return { ok: true as const, value: destinationView(after) };
  });
}

export async function setDestinationPaused(ctx: OutboundCtx, id: string, paused: boolean): Promise<ServiceResult<DestinationView>> {
  return withTransaction(async (c) => {
    const before = await getDestination(ctx.tenantId, ctx.clientId, id, c, { forUpdate: true });
    if (!before) return fail(404, NOT_FOUND);
    const after = await setDestinationStatus(c, ctx.tenantId, ctx.clientId, id, paused ? 'paused' : 'active');
    if (!after) return fail(404, NOT_FOUND);
    await insertOutboundAudit(c, {
      ...auditBase(ctx),
      action: paused ? 'destination.paused' : 'destination.resumed',
      targetType: 'destination',
      targetId: id,
      before: { status: before.status, auto_paused_reason: before.auto_paused_reason },
      after: { status: after.status },
    });
    return { ok: true as const, value: destinationView(after) };
  });
}

export async function rotateSecret(ctx: OutboundCtx, id: string): Promise<ServiceResult<{ destination: DestinationView; secret: string }>> {
  const secret = generateSecret();
  return withTransaction(async (c) => {
    const before = await getDestination(ctx.tenantId, ctx.clientId, id, c, { forUpdate: true });
    if (!before) return fail(404, NOT_FOUND);
    const expires = new Date(Date.now() + SECRET_ROTATION_GRACE_MS);
    const after = await rotateDestinationSecret(c, ctx.tenantId, ctx.clientId, id, encrypt(secret), expires);
    if (!after) return fail(404, NOT_FOUND);
    // The audit records THAT it rotated and until when the old one signs — never either secret.
    await insertOutboundAudit(c, { ...auditBase(ctx), action: 'destination.secret_rotated', targetType: 'destination', targetId: id, after: { previous_valid_until: expires.toISOString() } });
    return { ok: true as const, value: { destination: destinationView(after), secret } };
  });
}

export async function deleteDestination(ctx: OutboundCtx, id: string): Promise<ServiceResult<{ id: string }>> {
  return withTransaction(async (c) => {
    const before = await getDestination(ctx.tenantId, ctx.clientId, id, c, { forUpdate: true });
    if (!before) return fail(404, NOT_FOUND);
    const using = await countEnabledTriggersForDestination(c, ctx.tenantId, ctx.clientId, id);
    if (using > 0) return fail(409, `Este destino lo usan ${using} disparador(es) activo(s). Desactívalos o cámbialos de destino primero.`);
    await softDeleteDestination(c, ctx.tenantId, ctx.clientId, id);
    await insertOutboundAudit(c, { ...auditBase(ctx), action: 'destination.deleted', targetType: 'destination', targetId: id, before: destAudit(before) });
    return { ok: true as const, value: { id } };
  });
}

// ── triggers ──────────────────────────────────────────────────────────────────

/** Filters shape-checked for the event type AND every id proven to belong to THIS client. */
async function validateFiltersForClient(ctx: OutboundCtx, eventType: string, raw: unknown): Promise<ServiceResult<Record<string, string[]>>> {
  const parsed = parseFilters(eventType, raw);
  if (!parsed.ok) return fail(422, parsed.error);
  const { services, staff, sites } = parsed.value.idsToCheck;
  for (const [table, ids, label] of [
    ['services', services, 'servicio'],
    ['staff', staff, 'profesional'],
    ['sites', sites, 'sede'],
  ] as const) {
    if (ids.length === 0) continue;
    const own = await idsBelongingToClient(table, ctx.tenantId, ctx.clientId, ids);
    if (ids.some((x) => !own.has(x))) return fail(422, `Hay un ${label} en los filtros que no es de este negocio.`);
  }
  return { ok: true, value: parsed.value.filters as Record<string, string[]> };
}

async function liveDestinationOrFail(ctx: OutboundCtx, id: unknown, c: Parameters<typeof getDestination>[3]): Promise<ServiceResult<DestinationRow>> {
  if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/i.test(id)) return fail(422, 'Elige un destino.');
  const d = await getDestination(ctx.tenantId, ctx.clientId, id, c);
  return d ? { ok: true, value: d } : fail(422, 'Ese destino no existe en este negocio.');
}

export async function createTrigger(
  ctx: OutboundCtx,
  input: { name?: unknown; event_type?: unknown; destination_id?: unknown; fields?: unknown; filters?: unknown; enabled?: unknown },
): Promise<ServiceResult<TriggerView>> {
  const name = cleanName(input.name);
  if (!name) return fail(422, 'Escribe un nombre (hasta 120 caracteres).');
  if (!isOutboundEventType(input.event_type)) return fail(422, 'Elige un evento de la lista.');
  const eventType = input.event_type;
  const fields = validateFields(eventType, input.fields === undefined ? [...outboundEventDef(eventType)!.defaultFields] : input.fields);
  if (!fields.ok) return fail(422, fields.error);
  const filters = await validateFiltersForClient(ctx, eventType, input.filters);
  if (!filters.ok) return filters;
  if (input.enabled !== undefined && typeof input.enabled !== 'boolean') return fail(422, 'Valor no válido para «activo».');
  return withTransaction(async (c) => {
    await c.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`outbound-trig:${ctx.clientId}`]);
    if ((await countLiveTriggers(ctx.tenantId, ctx.clientId, c)) >= MAX_TRIGGERS_PER_CLIENT) {
      return fail(409, `Puedes tener hasta ${MAX_TRIGGERS_PER_CLIENT} disparadores.`);
    }
    const dest = await liveDestinationOrFail(ctx, input.destination_id, c);
    if (!dest.ok) return dest;
    const row = await insertTrigger(c, {
      tenantId: ctx.tenantId,
      clientId: ctx.clientId,
      name,
      enabled: input.enabled === undefined ? true : (input.enabled as boolean),
      eventType,
      filters: filters.value,
      fields: fields.fields,
      destinationId: dest.value.id,
      createdBy: ctx.actorUserId,
    });
    await insertOutboundAudit(c, { ...auditBase(ctx), action: 'trigger.created', targetType: 'trigger', targetId: row.id, after: trigAudit(row) });
    return { ok: true as const, value: triggerView(row) };
  });
}

/** Edit name / fields / filters / destination. The event type is fixed for a trigger's life (its
 *  fields and filters are defined by it) — make a new trigger to listen to another event. Edits
 *  apply to events that happen AFTER the edit; already-created deliveries keep their payload. */
export async function updateTrigger(
  ctx: OutboundCtx,
  id: string,
  input: { name?: unknown; fields?: unknown; filters?: unknown; destination_id?: unknown; event_type?: unknown },
): Promise<ServiceResult<TriggerView>> {
  const current = await getTrigger(ctx.tenantId, ctx.clientId, id);
  if (!current) return fail(404, NOT_FOUND);
  if (input.event_type !== undefined && input.event_type !== current.event_type) return fail(422, 'El evento de un disparador no se puede cambiar; crea uno nuevo.');
  const eventType = current.event_type ?? '';
  const patch: { name?: string; fields?: string[]; filters?: Record<string, unknown>; destinationId?: string } = {};
  if (input.name !== undefined) {
    const n = cleanName(input.name);
    if (!n) return fail(422, 'Escribe un nombre (hasta 120 caracteres).');
    patch.name = n;
  }
  if (input.fields !== undefined) {
    const f = validateFields(eventType, input.fields);
    if (!f.ok) return fail(422, f.error);
    patch.fields = f.fields;
  }
  if (input.filters !== undefined) {
    const f = await validateFiltersForClient(ctx, eventType, input.filters);
    if (!f.ok) return f;
    patch.filters = f.value;
  }
  if (Object.keys(patch).length === 0 && input.destination_id === undefined) return fail(400, 'Nada que cambiar.');
  return withTransaction(async (c) => {
    const before = await getTrigger(ctx.tenantId, ctx.clientId, id, c, { forUpdate: true });
    if (!before) return fail(404, NOT_FOUND);
    if (input.destination_id !== undefined) {
      const d = await liveDestinationOrFail(ctx, input.destination_id, c);
      if (!d.ok) return d;
      patch.destinationId = d.value.id;
    }
    const after = await updateTriggerFields(c, ctx.tenantId, ctx.clientId, id, patch);
    if (!after) return fail(404, NOT_FOUND);
    await insertOutboundAudit(c, { ...auditBase(ctx), action: 'trigger.updated', targetType: 'trigger', targetId: id, before: trigAudit(before), after: trigAudit(after) });
    return { ok: true as const, value: triggerView(after) };
  });
}

export async function setTriggerEnabled(ctx: OutboundCtx, id: string, enabled: boolean): Promise<ServiceResult<TriggerView>> {
  return withTransaction(async (c) => {
    const before = await getTrigger(ctx.tenantId, ctx.clientId, id, c, { forUpdate: true });
    if (!before) return fail(404, NOT_FOUND);
    if (enabled && !(await getDestination(ctx.tenantId, ctx.clientId, before.destination_id, c))) {
      return fail(409, 'El destino de este disparador se eliminó. Elige otro destino primero.');
    }
    const after = await updateTriggerFields(c, ctx.tenantId, ctx.clientId, id, { enabled });
    if (!after) return fail(404, NOT_FOUND);
    await insertOutboundAudit(c, { ...auditBase(ctx), action: enabled ? 'trigger.enabled' : 'trigger.disabled', targetType: 'trigger', targetId: id, before: { enabled: before.enabled }, after: { enabled } });
    return { ok: true as const, value: triggerView(after) };
  });
}

export async function deleteTrigger(ctx: OutboundCtx, id: string): Promise<ServiceResult<{ id: string }>> {
  return withTransaction(async (c) => {
    const before = await getTrigger(ctx.tenantId, ctx.clientId, id, c, { forUpdate: true });
    if (!before) return fail(404, NOT_FOUND);
    await softDeleteTrigger(c, ctx.tenantId, ctx.clientId, id);
    await insertOutboundAudit(c, { ...auditBase(ctx), action: 'trigger.deleted', targetType: 'trigger', targetId: id, before: trigAudit(before) });
    return { ok: true as const, value: { id } };
  });
}

// ── preview ───────────────────────────────────────────────────────────────────

/** The client's most recent REAL record of the event's entity → its snapshot (nothing is sent). */
async function latestSnapshot(ctx: OutboundCtx, eventType: OutboundEventType): Promise<Snapshot | null> {
  const def = outboundEventDef(eventType)!;
  if (def.entity === 'appointment') {
    const r = await query<{ id: string }>(`SELECT id FROM appointments WHERE tenant_id = $1 AND client_id = $2 ORDER BY created_at DESC LIMIT 1`, [ctx.tenantId, ctx.clientId]);
    if (!r.rows[0]) return null;
    return (await buildAppointmentSnapshot(pool, ctx.tenantId, r.rows[0].id))?.snapshot ?? null;
  }
  if (def.entity === 'payment') {
    const r = await query<{ id: string }>(`SELECT id FROM payments WHERE tenant_id = $1 AND client_id = $2 ORDER BY created_at DESC LIMIT 1`, [ctx.tenantId, ctx.clientId]);
    if (!r.rows[0]) return null;
    return (await buildPaymentSnapshot(pool, ctx.tenantId, ctx.clientId, r.rows[0].id))?.snapshot ?? null;
  }
  // conversation: the most recent escalation of a conversation of this client's workflows.
  const r = await query<{ conversation_id: string; created_at: Date; reason_code: string | null; detail: string | null }>(
    `SELECT t.conversation_id, t.created_at, t.reason_code, t.detail
       FROM conversation_mode_transitions t
       JOIN conversations c ON c.id = t.conversation_id AND c.tenant_id = t.tenant_id
      WHERE t.tenant_id = $1 AND t.from_mode = 'bot' AND t.to_mode = 'pending'
        AND (SELECT w.client_id FROM workflows w WHERE w.tenant_id = c.tenant_id AND w.n8n_workflow_id = c.n8n_workflow_id
              ORDER BY w.last_synced_at DESC NULLS LAST LIMIT 1) = $2
      ORDER BY t.created_at DESC LIMIT 1`,
    [ctx.tenantId, ctx.clientId],
  );
  const e = r.rows[0];
  if (!e) return null;
  const built = await buildConversationSnapshot(pool, ctx.tenantId, e.conversation_id, {
    at: new Date(e.created_at),
    reasonCode: e.reason_code,
    detail: e.detail,
  });
  return built && built.clientId === ctx.clientId ? built.snapshot : null;
}

async function siteTimezone(ctx: OutboundCtx): Promise<string> {
  const r = await query<{ timezone: string }>(`SELECT timezone FROM sites WHERE tenant_id = $1 AND client_id = $2 ORDER BY created_at LIMIT 1`, [ctx.tenantId, ctx.clientId]);
  return r.rows[0]?.timezone ?? 'America/Bogota';
}

async function clientName(ctx: OutboundCtx): Promise<string> {
  const r = await query<{ name: string }>(`SELECT name FROM clients WHERE tenant_id = $1 AND id = $2`, [ctx.tenantId, ctx.clientId]);
  return r.rows[0]?.name ?? '';
}

export interface PreviewResult {
  /** The envelope this trigger WOULD send for the most recent real record; null = no record yet. */
  payload: Envelope | null;
  message: string | null;
}

/** Preview for a saved trigger (id) or an unsaved one ({event_type, fields}). Returned to the screen only. */
export async function previewTrigger(ctx: OutboundCtx, input: { triggerId?: string; event_type?: unknown; fields?: unknown }): Promise<ServiceResult<PreviewResult>> {
  let eventType: OutboundEventType;
  let fields: string[];
  let trigger: { id: string | null; name: string | null } = { id: null, name: null };
  if (input.triggerId) {
    const t = await getTrigger(ctx.tenantId, ctx.clientId, input.triggerId);
    if (!t || !isOutboundEventType(t.event_type)) return fail(404, NOT_FOUND);
    eventType = t.event_type;
    fields = t.fields;
    trigger = { id: t.id, name: t.name };
  } else {
    if (!isOutboundEventType(input.event_type)) return fail(422, 'Elige un evento de la lista.');
    eventType = input.event_type;
    const f = validateFields(eventType, input.fields === undefined ? [...outboundEventDef(eventType)!.defaultFields] : input.fields);
    if (!f.ok) return fail(422, f.error);
    fields = f.fields;
  }
  const snap = await latestSnapshot(ctx, eventType);
  if (!snap) return { ok: true, value: { payload: null, message: 'Aún no hay registros de este tipo para previsualizar.' } };
  const payload = buildEnvelope({
    eventId: '00000000-0000-0000-0000-000000000000',
    deliveryId: '00000000-0000-0000-0000-000000000000',
    type: eventType,
    occurredAt: new Date(),
    test: false,
    client: { id: ctx.clientId, name: await clientName(ctx) },
    trigger,
    data: selectData(snap, fields),
  });
  return { ok: true, value: { payload, message: null } };
}

// ── test send ─────────────────────────────────────────────────────────────────

const TEST_RATE_WINDOW_MS = 10_000;

/**
 * FABRICATED data only — never a real customer: the receiving workflow may message whoever is in the
 * payload. Contact "Cliente de prueba", +57 300 000 0000, an appointment TOMORROW at 15:00 local.
 */
export function fabricatedSnapshot(eventType: OutboundEventType, clientId: string, now: Date = new Date(), timeZone = 'America/Bogota'): Snapshot {
  const tomorrow = new Date(now.getTime() + 24 * 3600_000);
  const p = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(tomorrow);
  const start = localWallClockToUtc(`${p}T15:00`, timeZone);
  const end = new Date(start.getTime() + 60 * 60_000);
  const prev = new Date(start.getTime() - 24 * 3600_000);
  const fake = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
  return {
    'appointment.id': fake(1),
    'appointment.reference': 'PRUEBA',
    'appointment.status': eventType === 'appointment.cancelled' ? 'cancelled' : eventType === 'appointment.completed' ? 'completed' : eventType === 'appointment.no_show' ? 'no_show' : 'scheduled',
    'appointment.starts_at': isoWithOffset(start, timeZone),
    'appointment.ends_at': isoWithOffset(end, timeZone),
    'appointment.duration_minutes': 60,
    'appointment.starts_at_local_date': localDate(start, timeZone),
    'appointment.starts_at_local_time': localTime(start, timeZone),
    'appointment.starts_at_local_text': localText(start, timeZone),
    'appointment.booking_channel': 'whatsapp',
    'appointment.previous_starts_at': isoWithOffset(prev, timeZone),
    'appointment.previous_starts_at_local_date': localDate(prev, timeZone),
    'appointment.previous_starts_at_local_time': localTime(prev, timeZone),
    'appointment.previous_starts_at_local_text': localText(prev, timeZone),
    'appointment.cancelled_by': 'client',
    'appointment.cancellation_reason': 'Motivo de prueba',
    'service.id': fake(2),
    'service.name': 'Servicio de prueba',
    'service.price': 50000,
    'staff.id': fake(3),
    'staff.name': 'Profesional de prueba',
    'site.id': fake(4),
    'site.name': 'Sede de prueba',
    'site.address': 'Dirección de prueba',
    'site.timezone': timeZone,
    'payment.id': fake(5),
    'payment.amount': 50000,
    'payment.currency': 'COP',
    'payment.method': 'efectivo',
    'payment.method_label': 'Efectivo',
    'payment.paid_at': isoWithOffset(now, timeZone),
    'payment.voided_at': eventType === 'payment.voided' ? isoWithOffset(now, timeZone) : null,
    'payment.void_reason': eventType === 'payment.voided' ? 'Motivo de prueba' : null,
    'conversation.id': fake(6),
    'conversation.escalated_at': isoWithOffset(now, timeZone),
    'conversation.escalation_reason': 'prueba',
    'conversation.escalation_summary': 'Resumen de prueba',
    'conversation.url': conversationUrl(clientId, fake(6)),
    'contact.id': fake(7),
    'contact.name': 'Cliente de prueba',
    'contact.first_name': 'Cliente',
    'contact.phone': '+573000000000',
    'contact.whatsapp_id': null,
  };
}

/**
 * POST a synthetic event to a destination, now, and report the result. `"test": true`, fabricated
 * data, the trigger's fields (or the event type's defaults). Stored as a delivery with is_test = true:
 * no retries, never counted for auto-pause or in the summaries.
 */
export async function sendTest(
  ctx: OutboundCtx,
  destinationId: string,
  input: { trigger_id?: unknown; event_type?: unknown; fields?: unknown },
): Promise<ServiceResult<DeliveryView>> {
  let eventType: OutboundEventType;
  let fields: string[];
  let trigger: { id: string | null; name: string | null } = { id: null, name: 'Prueba' };
  if (input.trigger_id !== undefined) {
    if (typeof input.trigger_id !== 'string' || !UUID_RE.test(input.trigger_id)) return fail(422, 'Disparador no válido.');
    const t = await getTrigger(ctx.tenantId, ctx.clientId, input.trigger_id);
    if (!t || !isOutboundEventType(t.event_type)) return fail(404, NOT_FOUND);
    eventType = t.event_type;
    fields = t.fields;
    trigger = { id: t.id, name: t.name };
  } else {
    const type = input.event_type ?? 'appointment.created';
    if (!isOutboundEventType(type)) return fail(422, 'Elige un evento de la lista.');
    eventType = type;
    // An unsaved trigger (the stepper) sends its selected fields so the test matches the preview.
    const f = validateFields(eventType, input.fields === undefined ? [...outboundEventDef(eventType)!.defaultFields] : input.fields);
    if (!f.ok) return fail(422, f.error);
    fields = f.fields;
  }
  const deliveryId = randomUUID();
  const payload = buildEnvelope({
    eventId: randomUUID(),
    deliveryId,
    type: eventType,
    occurredAt: new Date(),
    test: true,
    client: { id: ctx.clientId, name: await clientName(ctx) },
    trigger,
    data: selectData(fabricatedSnapshot(eventType, ctx.clientId, new Date(), await siteTimezone(ctx)), fields),
  });
  const created = await withTransaction(async (c) => {
    const dest = await getDestination(ctx.tenantId, ctx.clientId, destinationId, c, { forUpdate: true });
    if (!dest) return fail(404, NOT_FOUND);
    const recent = await c.query(
      `SELECT 1 FROM outbound_deliveries WHERE destination_id = $1 AND is_test AND created_at > now() - ($2::int * interval '1 millisecond') LIMIT 1`,
      [destinationId, TEST_RATE_WINDOW_MS],
    );
    if (recent.rowCount) return fail(429, 'Espera unos segundos antes de enviar otra prueba.');
    const r = await c.query<ClaimedDelivery>(
      `INSERT INTO outbound_deliveries (id, tenant_id, client_id, trigger_id, destination_id, status, attempt_count, sending_started_at, is_test, created_by, payload)
       VALUES ($1, $2, $3, $4, $5, 'sending', 1, now(), true, $6, $7)
       RETURNING ${CLAIM_COLS}`,
      [deliveryId, ctx.tenantId, ctx.clientId, trigger.id, destinationId, ctx.actorUserId, JSON.stringify(payload)],
    );
    await insertOutboundAudit(c, { ...auditBase(ctx), action: 'destination.tested', targetType: 'destination', targetId: destinationId, after: { event_type: eventType, delivery_id: publicId('dlv', deliveryId) } });
    return { ok: true as const, value: r.rows[0] };
  });
  if (!created.ok) return created;
  await deliverClaimed(deps(), created.value);
  const row = await getDelivery(ctx.tenantId, ctx.clientId, deliveryId);
  return row ? { ok: true, value: deliveryView(row) } : fail(404, NOT_FOUND);
}

// ── deliveries ────────────────────────────────────────────────────────────────

/** The delivery + its payload, `body` (the exact bytes sent and signed; null once the payload is
 *  purged) and every attempt. */
export async function getDeliveryDetail(
  ctx: OutboundCtx,
  id: string,
): Promise<ServiceResult<DeliveryView & { payload: Record<string, unknown> | null; body: string | null; attempts: Awaited<ReturnType<typeof listAttempts>> }>> {
  const row = await getDelivery(ctx.tenantId, ctx.clientId, id);
  if (!row) return fail(404, NOT_FOUND);
  const attempts = await listAttempts(ctx.tenantId, ctx.clientId, id);
  return { ok: true, value: { ...deliveryView(row), payload: row.payload, body: row.payload ? serializeEnvelope(row.payload) : null, attempts } };
}

/**
 * MANUAL RESEND — a NEW delivery (new delivery_id, on purpose: a receiver deduplicating on
 * delivery_id must not drop it), same payload, resent_from + created_by set. Allowed for succeeded,
 * failed and expired real deliveries whose payload is still retained; at most once per source
 * delivery per minute. The dispatcher sends it on its next cycle.
 */
export async function resendDelivery(ctx: OutboundCtx, id: string): Promise<ServiceResult<DeliveryView>> {
  return withTransaction(async (c) => {
    await c.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`outbound-resend:${id}`]);
    const src = await getDelivery(ctx.tenantId, ctx.clientId, id, c);
    if (!src) return fail(404, NOT_FOUND);
    if (src.is_test) return fail(422, 'Las pruebas no se reenvían; envía otra prueba.');
    if (!['succeeded', 'failed', 'expired'].includes(src.status)) return fail(409, 'Solo se reenvían entregas terminadas (exitosas, fallidas o vencidas).');
    // A scheduled delivery is rebuilt from live data on send (and re-checked), so it needs no stored
    // payload — but resending after its deadline (the appointment already began) is pointless.
    const scheduled = !!src.occurrence_key;
    if (!src.trigger_id || (!scheduled && (!src.payload || !src.event_id))) return fail(409, 'El contenido de esta entrega ya no se conserva (más de 30 días).');
    if (scheduled && (!src.deadline_at || new Date(src.deadline_at).getTime() <= Date.now())) return fail(409, 'Ya pasó el plazo de este aviso; no se puede reenviar.');
    const trig = await getTrigger(ctx.tenantId, ctx.clientId, src.trigger_id, c);
    if (!trig || !trig.enabled) return fail(409, 'Activa el disparador para poder reenviar.');
    if (!(await getDestination(ctx.tenantId, ctx.clientId, src.destination_id, c))) return fail(409, 'El destino de esta entrega se eliminó.');
    const recent = await c.query(
      `SELECT 1 FROM outbound_deliveries WHERE resent_from_delivery_id = $1 AND created_at > now() - ($2::int * interval '1 millisecond') LIMIT 1`,
      [id, RESEND_RATE_WINDOW_MS],
    );
    if (recent.rowCount) return fail(429, 'Ya reenviaste esta entrega hace menos de un minuto.');
    const newId = randomUUID();
    await c.query(
      `INSERT INTO outbound_deliveries (id, tenant_id, client_id, trigger_id, destination_id, event_id, resent_from_delivery_id, created_by, payload,
                                        occurrence_key, entity_type, entity_id, anchor_at, fire_at, deadline_at)
       SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9, src.occurrence_key, src.entity_type, src.entity_id, src.anchor_at, src.fire_at,
              CASE WHEN src.occurrence_key IS NOT NULL THEN src.deadline_at END
         FROM outbound_deliveries src WHERE src.id = $7`,
      [
        newId,
        ctx.tenantId,
        ctx.clientId,
        src.trigger_id,
        src.destination_id,
        src.event_id,
        id,
        ctx.actorUserId,
        src.payload ? JSON.stringify(withDeliveryId(src.payload, newId)) : null,
      ],
    );
    await insertOutboundAudit(c, { ...auditBase(ctx), action: 'delivery.resent', targetType: 'delivery', targetId: newId, before: { resent_from: publicId('dlv', id) }, after: { delivery_id: publicId('dlv', newId) } });
    const row = await getDelivery(ctx.tenantId, ctx.clientId, newId, c);
    return { ok: true as const, value: deliveryView(row!) };
  });
}
