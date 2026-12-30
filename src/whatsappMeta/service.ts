import { encrypt } from '../crypto.js';
import { withTransaction } from '../db/client.js';
import { getTrigger, insertOutboundAudit, updateTriggerFields } from '../db/repositories/outbound.js';
import { listClientsWithCatalogCandidatesWithoutState } from '../db/repositories/inboxChannels.js';
import {
  claimStaleCatalogStates,
  claimStaleConnections,
  deleteConnection as deleteConnectionRow,
  ensureCatalogState,
  getConnection,
  getTemplate,
  listTemplateTriggers,
  listTemplates as listTemplateRows,
  recordCatalogStateCheck,
  recordCatalogStateTemplatesError,
  recordConnectionCheck,
  recordTemplatesError,
  replaceTemplates,
  setTriggerReview,
  upsertConnection,
  type ConnectionRow,
  type TemplateRow,
} from '../db/repositories/whatsappMeta.js';
import { logger } from '../logger.js';
import { payloadTypeDef } from '../outbound/registry.js';
import { parseWhatsappTemplate, triggerPayloadType, type WhatsappTemplate } from '../outbound/whatsapp.js';
import { normalizeMetaTemplate, type MetaTemplateView } from './catalog.js';
import { checkConnection, DEFAULT_GRAPH_API_VERSION, fetchTemplates, MetaApiError, META_ERROR_MESSAGE, type MetaClientDeps, type MetaCredentials } from './client.js';
import { linkManualTemplate, resolveLinkedConfig, reviewReason } from './link.js';
import { resolveCatalogSource, sourceCredentials, sourceFetchedAt, sourceStatus, type CatalogSource } from './source.js';

/**
 * WA-1 — THE WHATSAPP (META) TEMPLATE SERVICE behind /api/outbound/{clientId}/whatsapp/… The route
 * has already authorized `automations.outbound.manage` on ctx.clientId (agency + the client's Dueño,
 * the same gate as every outbound route); everything here is scoped by (tenantId, clientId) in SQL.
 *
 * READ-ONLY toward Meta (src/whatsappMeta/client.ts issues GETs only). The token: validated BEFORE it
 * is stored, stored encrypted, decrypted only right before a Meta call, never returned (the view
 * carries «…» + its last 4 characters), never logged, never in an audit row.
 *
 * saas-4A-3: the catalog is read through the client's WhatsApp CONNECTION (saas-2.4) when it may read
 * it and is on the same WABA as any WA-1 token; otherwise through the WA-1 token as before. The rule
 * lives in ./source.ts; nothing here picks a source on its own.
 *
 * Catalog freshness: refreshed on save, on «Actualizar desde Meta», when the WhatsApp step opens and
 * the cache is older than 10 minutes, and daily by the worker (runTemplateSweepOnce). Every refresh
 * then (1) links hand-configured triggers whose template now matches (linkManualTemplate) and
 * (2) re-checks the linked triggers («Necesita revisión»).
 */

export interface WaCtx {
  tenantId: string;
  clientId: string;
  actorUserId: string | null;
}

export type WaResult<T> = { ok: true; value: T } | { ok: false; status: 404 | 409 | 422 | 502; error: string };
const fail = (status: 404 | 409 | 422 | 502, error: string) => ({ ok: false as const, status, error });

export const AUTO_REFRESH_MS = 10 * 60_000;
export const DAILY_MS = 24 * 3600_000;
/** The kinds that mean the CONNECTION is wrong (vs. Meta being briefly unavailable). */
const INVALIDATING = new Set(['token_invalid', 'missing_permission', 'no_access', 'wrong_waba']);

export interface ConnectionView {
  connected: true;
  waba_id: string;
  waba_name: string | null;
  /** «…» + the last 4 characters. The token itself never leaves the server. */
  token_hint: string;
  graph_api_version: string;
  status: ConnectionRow['status'];
  last_checked_at: string | null;
  last_error: string | null;
  templates_fetched_at: string | null;
  templates_error: string | null;
  templates_total: number;
  templates_approved: number;
  /** saas-4A-3: 'connection' = read through the WhatsApp connection (no token on this page). */
  source: 'integration' | 'connection';
  /** The connection's name / number when `source` is 'connection'. */
  connection_label: string | null;
  /** A WhatsApp connection exists but on ANOTHER WABA: the Integraciones token is still used. */
  waba_mismatch: boolean;
}

export type ConnectionState = ConnectionView | { connected: false };

const iso = (d: Date | null) => (d ? new Date(d).toISOString() : null);

export function connectionView(r: ConnectionRow, templates: readonly Pick<TemplateRow, 'status'>[]): ConnectionView {
  return {
    connected: true,
    waba_id: r.waba_id,
    waba_name: r.waba_name,
    token_hint: `…${r.token_hint}`,
    graph_api_version: r.graph_api_version,
    status: r.status,
    last_checked_at: iso(r.last_checked_at),
    last_error: r.last_error,
    templates_fetched_at: iso(r.templates_fetched_at),
    templates_error: r.templates_error,
    templates_total: templates.length,
    templates_approved: templates.filter((t) => t.status === 'APPROVED').length,
    source: 'integration',
    connection_label: null,
    waba_mismatch: false,
  };
}

/** The view for whichever source the catalog is read from (./source.ts). */
export function sourceView(source: CatalogSource, templates: readonly Pick<TemplateRow, 'status'>[]): ConnectionState {
  if (source.kind === 'integration') return { ...connectionView(source.connection, templates), waba_mismatch: source.wabaMismatch };
  if (source.kind === 'none') return { connected: false };
  const st = source.state;
  const a = source.account;
  return {
    connected: true,
    waba_id: a.waba_id,
    waba_name: null,
    token_hint: '',
    graph_api_version: '',
    status: st?.status ?? 'unchecked',
    last_checked_at: iso(st?.last_checked_at ?? null),
    last_error: st?.last_error ?? null,
    templates_fetched_at: iso(st?.templates_fetched_at ?? null),
    templates_error: st?.templates_error ?? null,
    templates_total: templates.length,
    templates_approved: templates.filter((t) => t.status === 'APPROVED').length,
    source: 'connection',
    connection_label: [a.label, a.address].filter(Boolean).join(' · ') || null,
    waba_mismatch: false,
  };
}

/** A cached row → the normalized view (the cache stores Meta's raw components). */
export function viewFromRow(r: TemplateRow): MetaTemplateView | null {
  return normalizeMetaTemplate({ id: r.meta_id, name: r.name, language: r.language, status: r.status, category: r.category, parameter_format: r.parameter_format, components: r.components });
}

export async function getConnectionState(ctx: Pick<WaCtx, 'tenantId' | 'clientId'>): Promise<ConnectionState> {
  const source = await resolveCatalogSource(ctx.tenantId, ctx.clientId);
  if (source.kind === 'none') return { connected: false };
  return sourceView(source, await listTemplateRows(ctx.tenantId, ctx.clientId));
}

async function currentView(tenantId: string, clientId: string): Promise<ConnectionState> {
  return sourceView(await resolveCatalogSource(tenantId, clientId), await listTemplateRows(tenantId, clientId));
}

const CONNECTION_UNAVAILABLE = 'La conexión de WhatsApp no tiene una autorización vigente para leer las plantillas. Revísala en «Conexión de WhatsApp».';
const metaMessage = (err: unknown) => (err instanceof MetaApiError ? err.message : META_ERROR_MESSAGE.unavailable);

// ── connection ────────────────────────────────────────────────────────────────

const TOKEN_RE = /^[A-Za-z0-9_\-|.]{20,2048}$/;

/** Validate against Meta (two GETs), then store (encrypted) and fetch the catalog. Nothing is stored
 *  when Meta refuses — the Spanish reason is returned instead. */
export async function saveConnection(ctx: WaCtx, input: { waba_id?: unknown; access_token?: unknown }, deps?: MetaClientDeps): Promise<WaResult<ConnectionView>> {
  const wabaId = typeof input.waba_id === 'string' ? input.waba_id.trim() : '';
  if (!/^[0-9]{5,25}$/.test(wabaId)) return fail(422, 'Escribe el ID de la cuenta de WhatsApp Business (solo números).');
  const token = typeof input.access_token === 'string' ? input.access_token.trim() : '';
  if (!TOKEN_RE.test(token)) return fail(422, 'Pega el token de acceso completo (sin espacios).');
  const creds: MetaCredentials = { accessToken: token, graphApiVersion: DEFAULT_GRAPH_API_VERSION };
  let waba: { id: string; name: string | null };
  try {
    waba = await checkConnection(creds, wabaId, deps);
  } catch (err) {
    return fail(err instanceof MetaApiError && INVALIDATING.has(err.kind) ? 422 : 502, metaMessage(err));
  }
  const row = await withTransaction(async (c) => {
    const saved = await upsertConnection(c, {
      tenantId: ctx.tenantId,
      clientId: ctx.clientId,
      wabaId,
      wabaName: waba.name,
      tokenEncrypted: encrypt(token),
      tokenHint: token.slice(-4),
      graphApiVersion: DEFAULT_GRAPH_API_VERSION,
      userId: ctx.actorUserId,
    });
    await insertOutboundAudit(c, {
      tenantId: ctx.tenantId,
      clientId: ctx.clientId,
      actorUserId: ctx.actorUserId,
      action: 'whatsapp.connected',
      targetType: 'whatsapp_connection',
      targetId: saved.id,
      after: { waba_id: wabaId, waba_name: waba.name, token_hint: saved.token_hint },
    });
    return saved;
  });
  await refreshCatalog(ctx.tenantId, ctx.clientId, deps);
  const view = await currentView(ctx.tenantId, ctx.clientId);
  return { ok: true, value: view.connected ? view : connectionView(row, await listTemplateRows(ctx.tenantId, ctx.clientId)) };
}

/** «Probar conexión» on a saved connection: the same two GETs with the stored token. */
export async function recheckConnection(ctx: WaCtx, deps?: MetaClientDeps): Promise<WaResult<ConnectionView>> {
  const source = await resolveCatalogSource(ctx.tenantId, ctx.clientId);
  // saas-4A-3: through the WhatsApp connection there is no token to probe here — the check IS a
  // catalog read (the connection's own checks live in its page).
  if (source.kind === 'connection') {
    await refreshCatalog(ctx.tenantId, ctx.clientId, deps);
    const view = await currentView(ctx.tenantId, ctx.clientId);
    return view.connected ? { ok: true, value: view } : fail(404, 'Todavía no hay una conexión con WhatsApp.');
  }
  const creds = source.kind === 'integration' ? await sourceCredentials(ctx.tenantId, ctx.clientId, source) : null;
  if (!creds) return fail(404, 'Todavía no hay una conexión con WhatsApp.');
  try {
    const waba = await checkConnection(creds, creds.wabaId, deps);
    await recordConnectionCheck(ctx.tenantId, ctx.clientId, { status: 'ok', error: null, wabaName: waba.name });
    await refreshCatalog(ctx.tenantId, ctx.clientId, deps);
  } catch (err) {
    const invalid = err instanceof MetaApiError && INVALIDATING.has(err.kind);
    const prev = await getConnection(ctx.tenantId, ctx.clientId);
    await recordConnectionCheck(ctx.tenantId, ctx.clientId, { status: invalid ? 'invalid' : (prev?.status ?? 'unchecked'), error: metaMessage(err) });
  }
  const view = await currentView(ctx.tenantId, ctx.clientId);
  return view.connected ? { ok: true, value: view } : fail(404, 'Todavía no hay una conexión con WhatsApp.');
}

/** Removes the token and the cached catalog. Linked triggers keep sending (their snapshot is on the
 *  trigger; n8n sends); they just can't be re-checked until a connection exists again. */
export async function deleteConnection(ctx: WaCtx): Promise<WaResult<{ deleted: true }>> {
  // saas-4A-3: when the catalog is read through the WhatsApp connection (same WABA), only the WA-1
  // token goes; the cache it shares stays.
  const keepTemplates = (await resolveCatalogSource(ctx.tenantId, ctx.clientId)).kind === 'connection';
  return withTransaction(async (c) => {
    const row = await getConnection(ctx.tenantId, ctx.clientId, c);
    if (!row) return fail(404, 'Todavía no hay una conexión con WhatsApp.');
    await deleteConnectionRow(c, ctx.tenantId, ctx.clientId, { keepTemplates });
    await insertOutboundAudit(c, {
      tenantId: ctx.tenantId,
      clientId: ctx.clientId,
      actorUserId: ctx.actorUserId,
      action: 'whatsapp.disconnected',
      targetType: 'whatsapp_connection',
      targetId: row.id,
      before: { waba_id: row.waba_id, waba_name: row.waba_name, token_hint: row.token_hint },
    });
    return { ok: true as const, value: { deleted: true as const } };
  });
}

// ── catalog ───────────────────────────────────────────────────────────────────

export type RefreshOutcome = { ok: true; count: number } | { ok: false; error: string };

/** Fetch the WHOLE catalog from Meta and replace the cache; then auto-link + review. Never throws. */
export async function refreshCatalog(tenantId: string, clientId: string, deps?: MetaClientDeps): Promise<RefreshOutcome> {
  try {
    const source = await resolveCatalogSource(tenantId, clientId);
    if (source.kind === 'none') return { ok: false, error: 'Todavía no hay una conexión con WhatsApp.' };
    const via = source.kind;
    if (source.kind === 'connection') await withTransaction((c) => ensureCatalogState(c, tenantId, clientId, source.account.id, source.account.waba_id));
    const creds = await sourceCredentials(tenantId, clientId, source);
    if (!creds) {
      if (via === 'connection') await recordCatalogStateTemplatesError(tenantId, clientId, CONNECTION_UNAVAILABLE);
      return { ok: false, error: via === 'connection' ? CONNECTION_UNAVAILABLE : 'Todavía no hay una conexión con WhatsApp.' };
    }
    let raw: unknown[];
    try {
      raw = await fetchTemplates(creds, creds.wabaId, deps);
    } catch (err) {
      const msg = metaMessage(err);
      const invalid = err instanceof MetaApiError && INVALIDATING.has(err.kind);
      if (via === 'connection') {
        await recordCatalogStateTemplatesError(tenantId, clientId, msg);
        await recordCatalogStateCheck(tenantId, clientId, { status: invalid ? 'invalid' : (source.state?.status ?? 'unchecked'), error: msg });
      } else {
        await recordTemplatesError(tenantId, clientId, msg);
        if (invalid) await recordConnectionCheck(tenantId, clientId, { status: 'invalid', error: msg });
      }
      return { ok: false, error: msg };
    }
    // Unreadable objects are skipped (logged by count); the rest keep Meta's raw components.
    const pairs = raw.map((r) => ({ r: r as { components: unknown[] }, v: normalizeMetaTemplate(r) })).filter((p): p is { r: { components: unknown[] }; v: MetaTemplateView } => p.v !== null);
    if (pairs.length < raw.length) logger.warn({ clientId, skipped: raw.length - pairs.length }, 'meta templates: unreadable templates skipped');
    const views = pairs.map((p) => p.v);
    await withTransaction((c) =>
      replaceTemplates(
        c,
        tenantId,
        clientId,
        pairs.map(({ r, v }) => ({
          meta_id: v.id,
          name: v.name,
          language: v.language,
          status: v.status,
          category: v.category,
          parameter_format: v.parameter_format,
          components: r.components,
          structure_hash: v.structure_hash,
        })),
        via,
      ),
    );
    if (via === 'connection') await recordCatalogStateCheck(tenantId, clientId, { status: 'ok', error: null });
    else await recordConnectionCheck(tenantId, clientId, { status: 'ok', error: null });
    await afterCatalogRefresh(tenantId, clientId, views);
    return { ok: true, count: views.length };
  } catch (err) {
    logger.error({ err: err instanceof Error ? err.message : String(err), clientId }, 'meta templates: catalog refresh failed');
    return { ok: false, error: META_ERROR_MESSAGE.unavailable };
  }
}

export interface TemplateList {
  connection: ConnectionState;
  templates: MetaTemplateView[];
  /** Set when an automatic refresh was attempted and failed (the cached list is still returned). */
  refresh_error: string | null;
}

/** The cached catalog; `auto` refreshes first when the cache is older than 10 minutes. */
export async function listTemplatesForClient(ctx: Pick<WaCtx, 'tenantId' | 'clientId'>, opts: { auto?: boolean; force?: boolean } = {}, deps?: MetaClientDeps): Promise<TemplateList> {
  const source = await resolveCatalogSource(ctx.tenantId, ctx.clientId);
  let refreshError: string | null = null;
  if (source.kind !== 'none') {
    const fetchedAt = sourceFetchedAt(source);
    const stale = !fetchedAt || Date.now() - new Date(fetchedAt).getTime() > AUTO_REFRESH_MS;
    if (opts.force || (opts.auto && stale && sourceStatus(source) !== 'invalid')) {
      const r = await refreshCatalog(ctx.tenantId, ctx.clientId, deps);
      if (!r.ok) refreshError = r.error;
    }
  }
  const rows = await listTemplateRows(ctx.tenantId, ctx.clientId);
  const views = rows.map(viewFromRow).filter((v): v is MetaTemplateView => v !== null);
  // Usable first, then by name.
  views.sort((a, b) => Number(b.usable) - Number(a.usable) || a.name.localeCompare(b.name) || a.language.localeCompare(b.language));
  return { connection: sourceView(await resolveCatalogSource(ctx.tenantId, ctx.clientId), rows), templates: views, refresh_error: refreshError };
}

// ── triggers ──────────────────────────────────────────────────────────────────

type ParseOut = { ok: true; value: WhatsappTemplate | null } | { ok: false; status: 422; error: string };

/**
 * The trigger-config gate (createTrigger / updateTrigger / sendTest): hooks-3's structural parse,
 * then — for a template chosen from Meta — the check against the CURRENT cached snapshot, which also
 * REBUILDS name/language/texts/buttons from the cache (the browser's copy is never stored).
 */
export async function resolveTriggerTemplate(ctx: Pick<WaCtx, 'tenantId' | 'clientId'>, raw: unknown, payloadType: string): Promise<ParseOut> {
  if (raw == null) return { ok: true, value: null };
  const parsed = parseWhatsappTemplate(raw, payloadType);
  if (!parsed.ok) return { ok: false, status: 422, error: parsed.error };
  if (parsed.value.source !== 'meta') return { ok: true, value: parsed.value };
  if ((await resolveCatalogSource(ctx.tenantId, ctx.clientId)).kind === 'none') {
    return { ok: false, status: 422, error: 'Conecta WhatsApp en Ajustes → Integraciones para elegir una plantilla, o configúrala a mano.' };
  }
  const row = await getTemplate(ctx.tenantId, ctx.clientId, parsed.value.template_id!);
  const entity = payloadTypeDef(payloadType)!.entity;
  const r = resolveLinkedConfig(parsed.value, row ? viewFromRow(row) : null, entity);
  return r.ok ? { ok: true, value: r.value } : { ok: false, status: 422, error: r.error };
}

/** After a refresh: link matching manual triggers, then re-check every linked one. */
async function afterCatalogRefresh(tenantId: string, clientId: string, views: MetaTemplateView[]): Promise<void> {
  await autoLinkManualTriggers(tenantId, clientId, views);
  await reviewLinkedTriggers(tenantId, clientId, views);
}

/**
 * hooks-3 triggers configured BY HAND (no `source` key — the shape they were saved in) are linked
 * when a usable template with the same name + language produces the exact same message. One that
 * was explicitly saved as «Configuración manual» (`source: 'manual'`) is left alone.
 */
export async function autoLinkManualTriggers(tenantId: string, clientId: string, views: MetaTemplateView[]): Promise<{ linked: string[] }> {
  const linked: string[] = [];
  for (const t of await listTemplateTriggers(tenantId, clientId)) {
    const cfg = t.whatsapp_template as unknown as WhatsappTemplate & { source?: unknown };
    if (cfg.source !== undefined) continue;
    await withTransaction(async (c) => {
      const row = await getTrigger(tenantId, clientId, t.id, c, { forUpdate: true });
      if (!row || !row.whatsapp_template || (row.whatsapp_template as { source?: unknown }).source !== undefined) return;
      const type = triggerPayloadType(row);
      const parsed = type ? parseWhatsappTemplate(row.whatsapp_template, type) : null;
      if (!type || !parsed?.ok) return;
      const r = linkManualTemplate(parsed.value, views, payloadTypeDef(type)!.entity);
      if (!r.ok) return;
      const after = await updateTriggerFields(c, tenantId, clientId, row.id, { whatsappTemplate: r.value as unknown as Record<string, unknown> });
      if (!after) return;
      await insertOutboundAudit(c, {
        tenantId,
        clientId,
        actorUserId: null,
        action: 'trigger.updated',
        targetType: 'trigger',
        targetId: row.id,
        before: { whatsapp_template: { name: parsed.value.name, mode: 'manual' } },
        after: { whatsapp_template: { name: r.value.name, mode: 'meta', template_id: r.value.template_id, linked_automatically: true } },
      });
      linked.push(row.id);
    });
  }
  return { linked };
}

/** «Necesita revisión» for the client's ENABLED linked triggers, from a fresh catalog. */
export async function reviewLinkedTriggers(tenantId: string, clientId: string, views?: MetaTemplateView[]): Promise<void> {
  const status = sourceStatus(await resolveCatalogSource(tenantId, clientId));
  // An invalid connection is ONE banner on the page, not a reason per trigger.
  if (!status || status === 'invalid') return;
  const list = views ?? (await listTemplateRows(tenantId, clientId)).map(viewFromRow).filter((v): v is MetaTemplateView => v !== null);
  const byId = new Map(list.map((v) => [v.id, v]));
  for (const t of await listTemplateTriggers(tenantId, clientId)) {
    if (!t.enabled) continue;
    const cfg = t.whatsapp_template as unknown as WhatsappTemplate;
    if (cfg.source !== 'meta' || !cfg.template_id) continue;
    await setTriggerReview(undefined, tenantId, clientId, t.id, reviewReason(cfg, byId.get(cfg.template_id) ?? null));
  }
}

/**
 * SEND-TIME check (every fan-out / scheduled build of a linked trigger): compares the trigger's
 * snapshot with the CACHED template and flags «Necesita revisión». Never blocks or changes the send
 * (MAI does not auto-pause: if Meta refuses, the delivery shows it as today). Never throws.
 */
export async function noteTemplateAtSend(
  runner: Parameters<typeof setTriggerReview>[0],
  trigger: { id: string; tenant_id: string; client_id: string; enabled?: boolean; whatsapp_template: unknown },
): Promise<void> {
  try {
    const cfg = trigger.whatsapp_template as WhatsappTemplate | null;
    if (!cfg || cfg.source !== 'meta' || !cfg.template_id) return;
    const status = sourceStatus(await resolveCatalogSource(trigger.tenant_id, trigger.client_id));
    if (!status || status === 'invalid') return;
    const row = await getTemplate(trigger.tenant_id, trigger.client_id, cfg.template_id, runner);
    await setTriggerReview(runner, trigger.tenant_id, trigger.client_id, trigger.id, reviewReason(cfg, row ? viewFromRow(row) : null));
  } catch (err) {
    logger.warn({ err: err instanceof Error ? err.message : String(err), triggerId: trigger.id }, 'meta templates: send-time review failed; send unaffected');
  }
}

// ── the daily sweep (worker) ──────────────────────────────────────────────────

/** Refresh every connection whose catalog is older than a day (lease-claimed, a few per run). */
export async function runTemplateSweepOnce(deps?: MetaClientDeps, limit = 20): Promise<{ refreshed: number; failed: number }> {
  // saas-4A-3: a client read through its WhatsApp connection gets its state row the first time (the
  // resolver decides; a WA-1 client is left to the WA-1 claim), then both claims run.
  for (const c of await listClientsWithCatalogCandidatesWithoutState(limit)) {
    const source = await resolveCatalogSource(c.tenant_id, c.client_id);
    if (source.kind === 'connection') await withTransaction((tx) => ensureCatalogState(tx, c.tenant_id, c.client_id, source.account.id, source.account.waba_id));
  }
  const due = [...(await claimStaleConnections(DAILY_MS, 15 * 60_000, limit)), ...(await claimStaleCatalogStates(DAILY_MS, 15 * 60_000, limit))];
  let refreshed = 0;
  let failed = 0;
  for (const c of due) {
    const r = await refreshCatalog(c.tenant_id, c.client_id, deps);
    if (r.ok) refreshed += 1;
    else failed += 1;
  }
  return { refreshed, failed };
}
