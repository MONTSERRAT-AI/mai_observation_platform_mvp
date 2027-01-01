import { inactiveCloud, INACTIVE_CLOUD } from '../n8n/cloud.js';
import { TRANSITION_ONLY } from './reminderRoute.js';
import { getAssistantMode } from '../assistant/mode.js';
import { randomUUID } from 'node:crypto';
import { pool, query, withTransaction } from '../db/client.js';
import { localWallClockToUtc } from '../scheduling/timezone.js';
import { encrypt } from '../crypto.js';
import { ownerClientIdOf } from '../conversations/owner.js';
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
import { isOutboundEventType, payloadTypeDef, validateFields } from './registry.js';
import { anchorDef, parseSchedule, type Schedule } from './schedule.js';
import { presetByKey } from './presets.js';
import { upcomingOccurrences, type UpcomingOccurrence } from './upcoming.js';
import { buildWhatsappMessage, buttonLabels, parseWhatsappTemplate, renderTemplateText, resolveParams, triggerPayloadType, whatsappRecipient, type WhatsappTemplate } from './whatsapp.js';
import { resolveTriggerTemplate } from '../whatsappMeta/service.js';
import { dialingRegionForTimezone, normalizeE164 } from '../scheduling/phone.js';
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
  destination_id: string | null;
  template_key: string | null;
  /** hooks-3: set for kind = 'scheduled' (null for event triggers). */
  schedule: Schedule | null;
  /** The envelope `type` it sends: the event type, or the anchor's (`appointment.reminder`, ...). */
  payload_type: string | null;
  whatsapp_template: WhatsappTemplate | null;
  enabled_at: string | null;
  /** WA-1 «Necesita revisión»: why the linked Meta template needs attention (null = fine). */
  review_reason: string | null;
  review_flagged_at: string | null;
  /** Scheduled triggers in the list/detail: the next send (null = none upcoming). Absent elsewhere. */
  next_occurrence?: UpcomingOccurrence | null;
  created_at: string;
  updated_at: string;
}

export function triggerView(r: TriggerRow): TriggerView {
  const schedule = r.kind === 'scheduled' ? parseSchedule(r.schedule) : null;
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
    schedule: schedule && schedule.ok ? schedule.value : null,
    payload_type: triggerPayloadType(r),
    whatsapp_template: (r.whatsapp_template as WhatsappTemplate | null) ?? null,
    enabled_at: iso(r.enabled_at),
    review_reason: r.review_reason ?? null,
    review_flagged_at: iso(r.review_flagged_at ?? null),
    created_at: iso(r.created_at)!,
    updated_at: iso(r.updated_at)!,
  };
}

/** The view + the next send of a scheduled trigger (list and detail). */
export async function triggerViewWithNext(r: TriggerRow): Promise<TriggerView> {
  const v = triggerView(r);
  if (v.kind !== 'scheduled' || !v.schedule) return v;
  const next = await upcomingOccurrences(r.tenant_id, r.client_id, v.schedule, v.filters, 1);
  return { ...v, next_occurrence: next[0] ?? null };
}

export interface DeliveryView {
  id: string;
  event_id: string | null;
  event_type: string | null;
  trigger_id: string | null;
  /** Name of the trigger / destination, kept after they are deleted. null for a test without a
   *  trigger (its payload says "Prueba"). */
  trigger_name: string | null;
  destination_id: string | null;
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
  /** saas-4A-4: 'meta' = sent by MAI straight to WhatsApp (no webhook). */
  transport: 'meta' | null;
  is_test: boolean;
  resent_from_delivery_id: string | null;
  /** hooks-3: what a scheduled delivery is about (null for event deliveries and tests). */
  occurrence: { entity_type: string; entity_id: string; anchor_at: string; fire_at: string } | null;
  created_at: string;
  updated_at: string;
}

export function deliveryView(r: DeliveryListRow): DeliveryView {
  return {
    id: publicId('dlv', r.id),
    event_id: r.event_id ? publicId('evt', r.event_id) : null,
    // A scheduled row that never got a payload (cancelled before sending) is named by its anchor.
    event_type: r.event_type ?? (r.occurrence_key ? (anchorDef(r.schedule_anchor)?.payloadType ?? null) : null),
    trigger_id: r.trigger_id,
    trigger_name: r.trigger_name,
    destination_id: r.destination_id,
    destination_name: r.destination_id === null ? 'WhatsApp de MAI' : r.destination_name,
    status: r.status,
    attempt_count: r.attempt_count,
    next_attempt_at: r.status === 'pending' ? iso(r.next_attempt_at) : null,
    deadline_at: iso(r.deadline_at),
    last_status_code: r.last_status_code,
    last_latency_ms: r.last_latency_ms,
    last_error: r.last_error,
    last_response_excerpt: r.last_response_excerpt,
    external_id: r.external_id,
    transport: r.transport ?? null,
    is_test: r.is_test,
    resent_from_delivery_id: r.resent_from_delivery_id ? publicId('dlv', r.resent_from_delivery_id) : null,
    occurrence:
      r.occurrence_key && r.entity_type && r.entity_id && r.anchor_at && r.fire_at
        ? { entity_type: r.entity_type, entity_id: r.entity_id, anchor_at: iso(r.anchor_at)!, fire_at: iso(r.fire_at)! }
        : null,
    created_at: iso(r.created_at)!,
    updated_at: iso(r.updated_at)!,
  };
}

const destAudit = (r: DestinationRow) => ({ name: r.name, url: r.url, status: r.status });
const trigAudit = (r: TriggerRow) => ({
  name: r.name,
  enabled: r.enabled,
  event_type: r.event_type,
  schedule: r.schedule,
  whatsapp_template: r.whatsapp_template
    ? {
        name: (r.whatsapp_template as { name?: unknown }).name ?? null,
        mode: (r.whatsapp_template as { source?: unknown }).source === 'meta' ? 'meta' : 'manual',
        template_id: (r.whatsapp_template as { template_id?: unknown }).template_id ?? null,
      }
    : null,
  fields: r.fields,
  filters: r.filters,
  destination_id: r.destination_id,
});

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
    if (!paused && await inactiveCloud(ctx.tenantId, before.url, c)) return fail(409, INACTIVE_CLOUD);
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

export async function usesDirectReminders(ctx: Pick<OutboundCtx, 'tenantId' | 'clientId'>, db: Pick<typeof pool, 'query'> = pool): Promise<boolean> {
  if ((await getAssistantMode(ctx.tenantId, ctx.clientId, db)) !== 'mai') return false;
  const r = await db.query<{ pending: boolean }>(
    `SELECT ${TRANSITION_ONLY} AS pending FROM (SELECT $1::uuid AS tenant_id, $2::uuid AS client_id) t`, [ctx.tenantId, ctx.clientId]);
  return !r.rows[0].pending;
}

async function liveDestinationOrFail(ctx: OutboundCtx, id: unknown, c: Parameters<typeof getDestination>[3]): Promise<ServiceResult<DestinationRow>> {
  if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/i.test(id)) return fail(422, 'Elige un destino.');
  const d = await getDestination(ctx.tenantId, ctx.clientId, id, c);
  return d ? { ok: true, value: d } : fail(422, 'Ese destino no existe en este negocio.');
}

/** What a trigger listens to: an event, or a schedule (whose anchor names the payload type). */
interface TriggerSpec {
  kind: 'event' | 'scheduled';
  eventType: string | null;
  schedule: Schedule | null;
  payloadType: string;
}

function resolveSpec(input: { kind?: unknown; event_type?: unknown; schedule?: unknown }): ServiceResult<TriggerSpec> {
  const kind = input.kind === undefined || input.kind === null ? 'event' : input.kind;
  if (kind === 'scheduled') {
    if (input.event_type != null) return fail(422, 'Un aviso programado no lleva evento.');
    const sch = parseSchedule(input.schedule);
    if (!sch.ok) return fail(422, sch.error);
    return { ok: true, value: { kind, eventType: null, schedule: sch.value, payloadType: anchorDef(sch.value.anchor)!.payloadType } };
  }
  if (kind !== 'event') return fail(422, 'Tipo de disparador no válido.');
  if (input.schedule != null) return fail(422, 'Un aviso por evento no lleva programación.');
  if (!isOutboundEventType(input.event_type)) return fail(422, 'Elige un evento de la lista.');
  return { ok: true, value: { kind, eventType: input.event_type, schedule: null, payloadType: input.event_type } };
}

/** hooks-3 structure + (WA-1) a template chosen from Meta checked against the current cached snapshot. */
async function validateTemplate(ctx: OutboundCtx, raw: unknown, payloadType: string): Promise<ServiceResult<WhatsappTemplate | null>> {
  const t = await resolveTriggerTemplate(ctx, raw, payloadType);
  return t.ok ? { ok: true, value: t.value } : fail(422, t.error);
}

export async function createTrigger(
  ctx: OutboundCtx,
  input: {
    name?: unknown;
    kind?: unknown;
    event_type?: unknown;
    schedule?: unknown;
    destination_id?: unknown;
    fields?: unknown;
    filters?: unknown;
    enabled?: unknown;
    whatsapp_template?: unknown;
    template_key?: unknown;
  },
): Promise<ServiceResult<TriggerView>> {
  const name = cleanName(input.name);
  if (!name) return fail(422, 'Escribe un nombre (hasta 120 caracteres).');
  const spec = resolveSpec(input);
  if (!spec.ok) return spec;
  const { payloadType } = spec.value;
  const fields = validateFields(payloadType, input.fields === undefined ? [...payloadTypeDef(payloadType)!.defaultFields] : input.fields);
  if (!fields.ok) return fail(422, fields.error);
  const filters = await validateFiltersForClient(ctx, payloadType, input.filters);
  if (!filters.ok) return filters;
  const template = await validateTemplate(ctx, input.whatsapp_template, payloadType);
  if (!template.ok) return template;
  if (input.template_key != null && !presetByKey(input.template_key)) return fail(422, 'Plantilla lista desconocida.');
  if (input.enabled !== undefined && typeof input.enabled !== 'boolean') return fail(422, 'Valor no válido para «activo».');
  return withTransaction(async (c) => {
    await c.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`outbound-trig:${ctx.clientId}`]);
    if ((await countLiveTriggers(ctx.tenantId, ctx.clientId, c)) >= MAX_TRIGGERS_PER_CLIENT) {
      return fail(409, `Puedes tener hasta ${MAX_TRIGGERS_PER_CLIENT} disparadores.`);
    }
    let destinationId: string | null = null;
    if (input.destination_id == null && spec.value.kind === 'scheduled' && template.value) {
      if (!(await usesDirectReminders(ctx, c))) return fail(422, 'El envío directo requiere que MAI responda.');
    } else {
      const dest = await liveDestinationOrFail(ctx, input.destination_id, c);
      if (!dest.ok) return dest;
      destinationId = dest.value.id;
    }
    const row = await insertTrigger(c, {
      tenantId: ctx.tenantId,
      clientId: ctx.clientId,
      name,
      enabled: input.enabled === undefined ? true : (input.enabled as boolean),
      kind: spec.value.kind,
      eventType: spec.value.eventType,
      schedule: spec.value.schedule as unknown as Record<string, unknown> | null,
      whatsappTemplate: template.value as unknown as Record<string, unknown> | null,
      templateKey: (input.template_key as string | null | undefined) ?? null,
      filters: filters.value,
      fields: fields.fields,
      destinationId,
      createdBy: ctx.actorUserId,
    });
    await insertOutboundAudit(c, { ...auditBase(ctx), action: 'trigger.created', targetType: 'trigger', targetId: row.id, after: trigAudit(row) });
    return { ok: true as const, value: triggerView(row) };
  });
}

/** Edit name / fields / filters / destination / schedule timing / WhatsApp template. The event type
 *  (or the schedule's ANCHOR) is fixed for a trigger's life — its payload type depends on it. Edits
 *  apply to what happens AFTER the edit: already-created deliveries keep their payload, and a
 *  schedule change restarts the no-backfill clock (enabled_at) so nothing already due fires late. */
export async function updateTrigger(
  ctx: OutboundCtx,
  id: string,
  input: {
    name?: unknown;
    fields?: unknown;
    filters?: unknown;
    destination_id?: unknown;
    event_type?: unknown;
    kind?: unknown;
    schedule?: unknown;
    whatsapp_template?: unknown;
  },
): Promise<ServiceResult<TriggerView>> {
  const current = await getTrigger(ctx.tenantId, ctx.clientId, id);
  if (!current) return fail(404, NOT_FOUND);
  if (input.kind !== undefined && input.kind !== current.kind) return fail(422, 'El tipo de un disparador no se puede cambiar; crea uno nuevo.');
  if (input.event_type !== undefined && input.event_type !== current.event_type) return fail(422, 'El evento de un disparador no se puede cambiar; crea uno nuevo.');
  const payloadType = triggerPayloadType(current) ?? '';
  const patch: {
    name?: string;
    fields?: string[];
    filters?: Record<string, unknown>;
    destinationId?: string | null;
    schedule?: Record<string, unknown>;
    whatsappTemplate?: Record<string, unknown> | null;
  } = {};
  if (input.name !== undefined) {
    const n = cleanName(input.name);
    if (!n) return fail(422, 'Escribe un nombre (hasta 120 caracteres).');
    patch.name = n;
  }
  if (input.schedule !== undefined) {
    if (current.kind !== 'scheduled') return fail(422, 'Un aviso por evento no lleva programación.');
    const sch = parseSchedule(input.schedule);
    if (!sch.ok) return fail(422, sch.error);
    const was = parseSchedule(current.schedule);
    if (was.ok && was.value.anchor !== sch.value.anchor) return fail(422, 'El momento de un aviso programado no se puede cambiar de tipo; crea uno nuevo.');
    patch.schedule = sch.value as unknown as Record<string, unknown>;
  }
  if (input.fields !== undefined) {
    const f = validateFields(payloadType, input.fields);
    if (!f.ok) return fail(422, f.error);
    patch.fields = f.fields;
  }
  if (input.filters !== undefined) {
    const f = await validateFiltersForClient(ctx, payloadType, input.filters);
    if (!f.ok) return f;
    patch.filters = f.value;
  }
  if (input.whatsapp_template !== undefined) {
    const t = await validateTemplate(ctx, input.whatsapp_template, payloadType);
    if (!t.ok) return t;
    patch.whatsappTemplate = t.value as unknown as Record<string, unknown> | null;
  }
  if (Object.keys(patch).length === 0 && input.destination_id === undefined) return fail(400, 'Nada que cambiar.');
  return withTransaction(async (c) => {
    const before = await getTrigger(ctx.tenantId, ctx.clientId, id, c, { forUpdate: true });
    if (!before) return fail(404, NOT_FOUND);
    const finalTemplate = patch.whatsappTemplate === undefined ? before.whatsapp_template : patch.whatsappTemplate;
    if (input.destination_id === null || (input.destination_id === undefined && before.destination_id === null)) {
      if (before.kind !== 'scheduled' || !finalTemplate || !(await usesDirectReminders(ctx, c))) {
        return fail(422, 'Elige un destino o configura un recordatorio de WhatsApp con MAI.');
      }
      patch.destinationId = null;
    } else if (input.destination_id !== undefined) {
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
    if (enabled && before.destination_id === null && !(await usesDirectReminders(ctx, c))) {
      return fail(409, 'Este recordatorio necesita que MAI responda.');
    }
    if (enabled && before.destination_id !== null && !(await getDestination(ctx.tenantId, ctx.clientId, before.destination_id, c))) {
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
async function latestSnapshot(ctx: OutboundCtx, eventType: string): Promise<Snapshot | null> {
  const def = payloadTypeDef(eventType)!;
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
  // conversation: the most recent escalation of a conversation this client owns (owner resolver).
  const r = await query<{ conversation_id: string; created_at: Date; reason_code: string | null; detail: string | null }>(
    `SELECT t.conversation_id, t.created_at, t.reason_code, t.detail
       FROM conversation_mode_transitions t
       JOIN conversations c ON c.id = t.conversation_id AND c.tenant_id = t.tenant_id
      WHERE t.tenant_id = $1 AND t.from_mode = 'bot' AND t.to_mode = 'pending'
        AND ${ownerClientIdOf('c')} = $2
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

export interface WhatsappPreview {
  /** The approved body with the variables filled from the sample record (never sent). */
  text: string;
  header_text: string | null;
  buttons: number;
  /** WA-1: the labels the customer sees (linked: Meta's; manual: «Botón n»). */
  button_labels: string[];
  /** Who it would go to for that record (digits / BSUID), or null. */
  to: string | null;
  /** Why it would NOT be sent for that record ("Sin hora de cita."), or null. */
  reason: string | null;
}

export interface PreviewResult {
  /** The envelope this trigger WOULD send for a real record; null = no record yet. */
  payload: Envelope | null;
  message: string | null;
  /** Scheduled triggers: the next sends, "Juan · vie 20 nov, 2:30 p. m.". null for event triggers. */
  upcoming: UpcomingOccurrence[] | null;
  /** Present when a WhatsApp template is given: the rendered message for the sample record, or the
   *  template's validation error (the stepper previews while the owner types). */
  whatsapp: WhatsappPreview | { error: string } | null;
}

interface ResolvedTrigger {
  spec: TriggerSpec;
  fields: string[];
  filters: Record<string, unknown>;
  trigger: Envelope['trigger'];
  /** The raw template (a saved trigger's, or the unsaved stepper's), validated later. */
  template: unknown;
}

/** A saved trigger (id) or an unsaved one ({kind, event_type | schedule, fields, filters, whatsapp_template}). */
async function resolveTriggerInput(
  ctx: OutboundCtx,
  input: { triggerId?: string; kind?: unknown; event_type?: unknown; schedule?: unknown; fields?: unknown; filters?: unknown; whatsapp_template?: unknown },
): Promise<ServiceResult<ResolvedTrigger>> {
  if (input.triggerId) {
    const t = await getTrigger(ctx.tenantId, ctx.clientId, input.triggerId);
    if (!t) return fail(404, NOT_FOUND);
    const spec = resolveSpec({ kind: t.kind, event_type: t.event_type, schedule: t.schedule });
    if (!spec.ok) return fail(404, NOT_FOUND);
    return {
      ok: true,
      value: {
        spec: spec.value,
        fields: t.fields,
        filters: t.filters ?? {},
        trigger: { id: t.id, name: t.name, ...(spec.value.schedule ? { schedule: { anchor: spec.value.schedule.anchor, offset_minutes: spec.value.schedule.offset_minutes } } : {}) },
        template: t.whatsapp_template,
      },
    };
  }
  const spec = resolveSpec(input);
  if (!spec.ok) return spec;
  const def = payloadTypeDef(spec.value.payloadType)!;
  const f = validateFields(spec.value.payloadType, input.fields === undefined ? [...def.defaultFields] : input.fields);
  if (!f.ok) return fail(422, f.error);
  const parsedFilters = parseFilters(spec.value.payloadType, input.filters);
  if (!parsedFilters.ok) return fail(422, parsedFilters.error);
  return {
    ok: true,
    value: {
      spec: spec.value,
      fields: f.fields,
      filters: parsedFilters.value.filters,
      trigger: { id: null, name: null, ...(spec.value.schedule ? { schedule: { anchor: spec.value.schedule.anchor, offset_minutes: spec.value.schedule.offset_minutes } } : {}) },
      template: input.whatsapp_template,
    },
  };
}

function whatsappPreview(template: unknown, payloadType: string, snap: Snapshot | null): WhatsappPreview | { error: string } | null {
  if (template == null) return null;
  const parsed = parseWhatsappTemplate(template, payloadType);
  if (!parsed.ok) return { error: parsed.error };
  const t = parsed.value;
  const labels = buttonLabels(t);
  if (!snap) return { text: t.body_text, header_text: t.header_text, buttons: labels.length, button_labels: labels, to: null, reason: null };
  const params = resolveParams(t, snap, payloadType);
  const recipient = whatsappRecipient(snap);
  const built = buildWhatsappMessage(t, snap, payloadType);
  // Show the text even when this record can't receive it, with the reason.
  const texts = params.ok ? params.texts : t.body_params.map((p) => cleanParamForPreview(snap[p.field], p.fallback));
  const headerValue = t.header_param ? (params.ok ? params.header : cleanParamForPreview(snap[t.header_param.field], t.header_param.fallback)) : null;
  return {
    text: renderTemplateText(t.body_text, t.body_params, texts),
    header_text: t.header_text && t.header_param && headerValue !== null ? renderTemplateText(t.header_text, [t.header_param], [headerValue]) : t.header_text,
    buttons: labels.length,
    button_labels: labels,
    to: recipient?.value ?? null,
    reason: built.ok ? null : built.reason,
  };
}


function cleanParamForPreview(v: unknown, fallback: string | null): string {
  const s = v == null ? '' : String(v).replace(/\s+/g, ' ').trim();
  return s || fallback || '…';
}

/** Preview for a saved trigger (id) or an unsaved one. Returned to the screen only; nothing is sent. */
export async function previewTrigger(
  ctx: OutboundCtx,
  input: { triggerId?: string; kind?: unknown; event_type?: unknown; schedule?: unknown; fields?: unknown; filters?: unknown; whatsapp_template?: unknown },
): Promise<ServiceResult<PreviewResult>> {
  const r = await resolveTriggerInput(ctx, input);
  if (!r.ok) return r;
  const { spec, fields, filters, trigger, template } = r.value;
  let upcoming: UpcomingOccurrence[] | null = null;
  let snap: Snapshot | null = null;
  if (spec.schedule) {
    upcoming = await upcomingOccurrences(ctx.tenantId, ctx.clientId, spec.schedule, filters, 5);
    // The sample is the FIRST upcoming send (current data, as it will be built); else the latest record.
    if (upcoming[0]) snap = (await buildAppointmentSnapshot(pool, ctx.tenantId, upcoming[0].appointment_id))?.snapshot ?? null;
  }
  snap ??= await latestSnapshot(ctx, spec.payloadType);
  const wa = whatsappPreview(template, spec.payloadType, snap);
  if (!snap) {
    return {
      ok: true,
      value: { payload: null, message: 'Aún no hay registros de este tipo para previsualizar.', upcoming, whatsapp: wa },
    };
  }
  let data = selectData(snap, fields);
  const parsedTemplate = template == null ? null : parseWhatsappTemplate(template, spec.payloadType);
  if (parsedTemplate && parsedTemplate.ok) {
    const built = buildWhatsappMessage(parsedTemplate.value, snap, spec.payloadType);
    if (built.ok) data = { ...data, whatsapp: built.value as unknown as Record<string, unknown> };
  }
  const payload = buildEnvelope({
    eventId: '00000000-0000-0000-0000-000000000000',
    deliveryId: '00000000-0000-0000-0000-000000000000',
    type: spec.payloadType,
    occurredAt: upcoming?.[0] ? new Date(upcoming[0].fire_at) : new Date(),
    test: false,
    client: { id: ctx.clientId, name: await clientName(ctx) },
    trigger,
    data,
  });
  const message = spec.schedule && upcoming && upcoming.length === 0 ? 'No hay envíos próximos. El ejemplo usa tu registro más reciente.' : null;
  return { ok: true, value: { payload, message, upcoming, whatsapp: wa } };
}

// ── test send ─────────────────────────────────────────────────────────────────

const TEST_RATE_WINDOW_MS = 10_000;

/**
 * FABRICATED data only — never a real customer: the receiving workflow may message whoever is in the
 * payload. Contact "Cliente de prueba", +57 300 000 0000, an appointment TOMORROW at 15:00 local.
 */
export function fabricatedSnapshot(eventType: string, clientId: string, now: Date = new Date(), timeZone = 'America/Bogota'): Snapshot {
  const tomorrow = new Date(now.getTime() + 24 * 3600_000);
  const p = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(tomorrow);
  const start = localWallClockToUtc(`${p}T15:00`, timeZone);
  const end = new Date(start.getTime() + 60 * 60_000);
  const prev = new Date(start.getTime() - 24 * 3600_000);
  const fake = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
  const status =
    eventType === 'appointment.cancelled'
      ? 'cancelled'
      : eventType === 'appointment.completed' || eventType === 'appointment.after_completed'
        ? 'completed'
        : eventType === 'appointment.no_show'
          ? 'no_show'
          : 'scheduled';
  return {
    'appointment.id': fake(1),
    'appointment.reference': 'PRUEBA',
    'appointment.status': status,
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
 * data, the trigger's fields (or the type's defaults). Stored as a delivery with is_test = true: no
 * retries, never counted for auto-pause or in the summaries.
 *
 * With a WhatsApp template (the trigger's or the unsaved stepper's) `whatsapp_to` is REQUIRED: the
 * phone the user typed (their own) becomes `data.whatsapp.message.to`, so they see the real message
 * arrive. Never prefilled, never a customer's number.
 */
export async function sendTest(
  ctx: OutboundCtx,
  destinationId: string,
  input: { trigger_id?: unknown; kind?: unknown; event_type?: unknown; schedule?: unknown; fields?: unknown; whatsapp_template?: unknown; whatsapp_to?: unknown },
): Promise<ServiceResult<DeliveryView>> {
  let resolved: ResolvedTrigger;
  if (input.trigger_id !== undefined) {
    if (typeof input.trigger_id !== 'string' || !UUID_RE.test(input.trigger_id)) return fail(422, 'Disparador no válido.');
    const r = await resolveTriggerInput(ctx, { triggerId: input.trigger_id });
    if (!r.ok) return r;
    resolved = r.value;
  } else {
    // An unsaved trigger (the stepper) sends its selected fields so the test matches the preview.
    const r = await resolveTriggerInput(ctx, {
      kind: input.kind,
      event_type: input.kind === 'scheduled' ? input.event_type : (input.event_type ?? 'appointment.created'),
      schedule: input.schedule,
      fields: input.fields,
      whatsapp_template: input.whatsapp_template,
    });
    if (!r.ok) return r;
    resolved = { ...r.value, trigger: { ...r.value.trigger, name: 'Prueba' } };
  }
  if (resolved.spec.kind === 'scheduled' && resolved.template != null && await usesDirectReminders(ctx)) {
    return fail(409, 'Los recordatorios de MAI no admiten pruebas por un destino externo.');
  }
  const { spec, fields } = resolved;
  const tz = await siteTimezone(ctx);
  const snap = fabricatedSnapshot(spec.payloadType, ctx.clientId, new Date(), tz);
  let data = selectData(snap, fields);
  if (resolved.template != null) {
    // A saved trigger's template was validated on save; an unsaved one (the stepper) is checked like a
    // save — a template chosen from Meta against the current cached snapshot (WA-1).
    const parsed =
      input.trigger_id !== undefined ? parseWhatsappTemplate(resolved.template, spec.payloadType) : await validateTemplate(ctx, resolved.template, spec.payloadType);
    if (!parsed.ok) return fail(422, parsed.error);
    if (!parsed.value) return fail(422, 'El mensaje de WhatsApp no tiene un formato válido.');
    if (typeof input.whatsapp_to !== 'string' || input.whatsapp_to.trim() === '') return fail(422, 'Escribe tu número de WhatsApp para recibir la prueba.');
    const phone = normalizeE164(input.whatsapp_to, { defaultRegion: dialingRegionForTimezone(tz) });
    if (!phone) return fail(422, 'Ese número de WhatsApp no es válido. Escríbelo con el indicativo, por ejemplo +57 300 123 4567.');
    const built = buildWhatsappMessage(parsed.value, snap, spec.payloadType, phone);
    if (!built.ok) return fail(422, built.reason);
    data = { ...data, whatsapp: built.value as unknown as Record<string, unknown> };
  }
  const deliveryId = randomUUID();
  const payload = buildEnvelope({
    eventId: randomUUID(),
    deliveryId,
    type: spec.payloadType,
    occurredAt: new Date(),
    test: true,
    client: { id: ctx.clientId, name: await clientName(ctx) },
    trigger: resolved.trigger,
    data,
  });
  const triggerId = resolved.trigger.id;
  const created = await withTransaction(async (c) => {
    const dest = await getDestination(ctx.tenantId, ctx.clientId, destinationId, c, { forUpdate: true });
    if (!dest) return fail(404, NOT_FOUND);
    if (await inactiveCloud(ctx.tenantId, dest.url, c)) return fail(409, INACTIVE_CLOUD);
    const recent = await c.query(
      `SELECT 1 FROM outbound_deliveries WHERE destination_id = $1 AND is_test AND created_at > now() - ($2::int * interval '1 millisecond') LIMIT 1`,
      [destinationId, TEST_RATE_WINDOW_MS],
    );
    if (recent.rowCount) return fail(429, 'Espera unos segundos antes de enviar otra prueba.');
    const r = await c.query<ClaimedDelivery>(
      `INSERT INTO outbound_deliveries (id, tenant_id, client_id, trigger_id, destination_id, status, attempt_count, sending_started_at, is_test, created_by, payload)
       VALUES ($1, $2, $3, $4, $5, 'sending', 1, now(), true, $6, $7)
       RETURNING ${CLAIM_COLS}`,
      [deliveryId, ctx.tenantId, ctx.clientId, triggerId, destinationId, ctx.actorUserId, JSON.stringify(payload)],
    );
    await insertOutboundAudit(c, {
      ...auditBase(ctx),
      action: 'destination.tested',
      targetType: 'destination',
      targetId: destinationId,
      after: { event_type: spec.payloadType, delivery_id: publicId('dlv', deliveryId) },
    });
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
    // saas-4A-4: an «unconfirmed» reminder can be resent by hand — the person decides, MAI never does.
    if (!['succeeded', 'failed', 'expired', 'unconfirmed'].includes(src.status)) return fail(409, 'Solo se reenvían entregas terminadas (exitosas, fallidas, vencidas o sin confirmar).');
    // A scheduled delivery is rebuilt from live data on send (and re-checked), so it needs no stored
    // payload — but resending after its deadline (the appointment already began) is pointless.
    const scheduled = !!src.occurrence_key;
    if (!src.trigger_id || (!scheduled && (!src.payload || !src.event_id))) return fail(409, 'El contenido de esta entrega ya no se conserva (más de 30 días).');
    if (scheduled && (!src.deadline_at || new Date(src.deadline_at).getTime() <= Date.now())) return fail(409, 'Ya pasó el plazo de este aviso; no se puede reenviar.');
    const trig = await getTrigger(ctx.tenantId, ctx.clientId, src.trigger_id, c);
    if (!trig || !trig.enabled) return fail(409, 'Activa el disparador para poder reenviar.');
    if (src.destination_id !== null && !(await getDestination(ctx.tenantId, ctx.clientId, src.destination_id, c))) return fail(409, 'El destino de esta entrega se eliminó.');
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
