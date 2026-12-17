import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { query, withTransaction } from '../db/client.js';
import { ciphertextKeyVersion, currentKeyVersion, decrypt, encryptVersioned } from '../crypto.js';
import { META_BASE_VARIABLES, readMetaBaseConfiguration, type MetaBaseConfiguration } from '../inboxChannels/meta.js';
import {
  describeThreadNamespace, getClientConnection, getNumberEntryWatch, getTestSendLog, insertConnectionLog, latestFailureCodes, listClientConnections, listConnectionLog, phoneNumberHolder,
  storeSendCapacity, type ConnectionLogRow, type ConnectionRow,
} from '../db/repositories/whatsappConnections.js';
import {
  CHECK_TITLES, isSendableTemplate, maskRecipient, normalizeTestRecipient, readSendCapacity, runChecksOneToFive, sendTestMessage,
  type CheckResult, type ConnectionFacts,
} from './checks.js';
import { createConnectionGraph } from './graph.js';
import { signupOffer } from './signup.js';
import { promoteToConnected } from './connectedRule.js';
import { paceWhatsappSend } from './sendPace.js';
import { phoneWroteInLast24Hours } from '../db/repositories/inboxChannels.js';
import {
  CONNECTION_STATUS_LABEL, ownerAttention, ownerHistory, ownerPhase, ownerSendNotice, qualityView, type CheckResultDTO, type ConnectionLogDTO, type ConnectionPageView,
  type ConnectionStatus, type OwnerConnectionDTO, type StaffConnectionDTO,
} from './types.js';

/**
 * saas-2.4 — the WhatsApp connection of a client (design saas-1 §4).
 *
 *  - `runConnectionChecks`: MAI staff paste token + WABA id + phone-number id (or re-check the stored
 *    token). Checks 1–5 run in order; only when all pass is the token stored (encrypted, versioned)
 *    through `saveWhatsappConnection`, and the connection is «comprobada, falta envío».
 *  - `sendConnectionTest` + `confirmConnectionTest`: check 6. A real message to a phone the agency
 *    types, recorded ONLY in the connection log (no conversation, no Inbox message). Meta accepting
 *    it is not proof that it arrived, so the agency confirms receipt → «lista para enviar».
 *  - `saveWhatsappConnection`: the ONE save function. Embedded Signup (saas-ES, src/connections/signup.ts,
 *    switched off by default) must end here too, with origin 'embedded_signup', after the same
 *    checks — so the engine never knows where a connection came from.
 *  - DTO builders for the page: the Dueño's view and the staff view.
 *
 * Without the base Meta variables nothing here calls Meta (the page says «no configurado»).
 * Nothing here touches webhook callbacks, overrides, conversations or n8n.
 */

const ID_RE = /^\d{1,80}$/;
const TOKEN_RE = /^\S{20,2048}$/;
const TRANSIENT = new Set(['meta_unreachable', 'rate_limited', 'staging_blocked']);
const TEST_CONFIRM_WINDOW_MS = 60 * 60_000;
const iso = (d: Date | null | undefined) => (d ? new Date(d).toISOString() : null);

export type ConnectionError = { ok: false; code: string; error: string };
const err = (code: string, error: string): ConnectionError => ({ ok: false, code, error });

export const NOT_CONFIGURED = 'La conexión con Meta no está configurada en esta instalación. No se hizo ninguna llamada a Meta.';

export function missingBaseVariables(env: NodeJS.ProcessEnv = process.env): string[] {
  if (readMetaBaseConfiguration(env)) return [];
  const bad: string[] = [];
  if (!/^\d{1,32}$/.test(env.META_APP_ID ?? '')) bad.push('META_APP_ID');
  if (!env.META_APP_SECRET) bad.push('META_APP_SECRET');
  if (!env.META_WEBHOOK_VERIFY_TOKEN) bad.push('META_WEBHOOK_VERIFY_TOKEN');
  if (!/^v\d+\.\d+$/.test(env.META_GRAPH_VERSION ?? '')) bad.push('META_GRAPH_VERSION');
  return bad.length ? bad : [...META_BASE_VARIABLES];
}

// ── status + DTOs ────────────────────────────────────────────────────────────────────────────────

export function connectionStatus(row: Pick<ConnectionRow, 'state' | 'send_verified_at'>): ConnectionStatus {
  switch (row.state) {
    case 'attention': return 'attention';
    case 'disconnected': return 'disconnected';
    case 'connected': return 'connected';
    case 'verification_pending': return row.send_verified_at ? 'ready_to_send' : 'checked_send_pending';
    default: return 'configuring';
  }
}

/** The Dueño's view of one connection: phase, profile, quality and, in «attention», plain words
 *  worded from the latest failure's CODE (never its staff reason, never a Meta value). */
export function toOwnerDTO(row: ConnectionRow, lastFailureCode: string | null = null): OwnerConnectionDTO {
  const status = connectionStatus(row);
  const phase = ownerPhase(status);
  return {
    id: row.id,
    phase,
    displayPhone: row.display_phone ?? row.address,
    verifiedName: row.verified_name,
    quality: qualityView(row.quality_rating),
    healthCheckedAt: iso(row.health_checked_at),
    attention: phase === 'attention' ? ownerAttention(lastFailureCode) : null,
    nextStep: status === 'checked_send_pending' ? 'test_send' : status === 'ready_to_send' ? 'mai_activation' : null,
    // «Requiere atención» already says the connection cannot work; the sending notice adds nothing there.
    sendNotice: phase === 'attention' ? null : ownerSendNotice(row.send_capacity),
    coexistence: row.connection_type === 'coexistence' ? { history: ownerHistory(row.coexistence_history_state) } : null,
  };
}

const logDTO = (r: ConnectionLogRow): ConnectionLogDTO => ({
  id: r.id, source: r.source, step: r.step, ok: r.ok, code: r.code, reason: r.reason, detail: r.detail ?? {}, createdAt: iso(r.created_at)!,
});

export async function toStaffDTO(row: ConnectionRow): Promise<StaffConnectionDTO> {
  const log = await listConnectionLog(row.tenant_id, row.client_id, row.id);
  const step5 = log.lastRun.find((r) => r.step === 5 && r.ok);
  const sendable = Array.isArray(step5?.detail?.sendable) ? (step5!.detail.sendable as { name: string; language: string }[]) : [];
  const status = connectionStatus(row);
  const lastFailure = [...log.recent, ...log.lastRun].filter((r) => r.ok === false).sort((x, y) => +new Date(y.created_at) - +new Date(x.created_at))[0];
  const ns = row.thread_namespace ? await describeThreadNamespace(row.tenant_id, row.client_id, row.thread_namespace) : null;
  const namespace = row.thread_namespace && ns ? { workflowId: row.thread_namespace, workflowName: ns.workflowName, conversations: ns.conversations } : null;
  const watch = row.external_account_id ? await getNumberEntryWatch(row.id, row.external_account_id) : null;
  return {
    ...toOwnerDTO(row, lastFailure?.code ?? null),
    status,
    statusLabel: CONNECTION_STATUS_LABEL[status],
    healthIssue: row.health_issue,
    wabaId: row.waba_id,
    phoneNumberId: row.external_account_id,
    appId: row.app_id,
    origin: row.origin,
    connectionType: row.connection_type,
    webhookRoute: row.webhook_route,
    threadNamespace: namespace,
    overrideSetAt: iso(row.webhook_override_set_at),
    entryWatch: watch ? { status: watch.status, reason: watch.reason, checkedAt: iso(watch.checked_at)! } : null,
    tokenHint: row.token_hint ? `…${row.token_hint}` : null,
    tokenExpiresAt: iso(row.token_expires_at),
    tokenKeyVersion: row.token_key_version,
    lastVerifiedAt: iso(row.last_verified_at),
    sendVerifiedAt: iso(row.send_verified_at),
    lastRun: log.lastRun.map(logDTO),
    recent: log.recent.map(logDTO),
    sendableTemplates: sendable,
    sendCapacity: row.send_capacity_checked_at
      ? { code: row.send_capacity, errors: row.send_capacity_detail ?? [], checkedAt: iso(row.send_capacity_checked_at) }
      : null,
  };
}

export async function buildConnectionPageView(tenantId: string, clientId: string, viewer: 'owner' | 'staff'): Promise<ConnectionPageView> {
  const configured = readMetaBaseConfiguration() !== null;
  const rows = await listClientConnections(tenantId, clientId);
  if (viewer === 'owner') {
    const failures = rows.some((r) => r.state === 'attention' || r.state === 'disconnected') ? await latestFailureCodes(tenantId, clientId) : new Map<string, string>();
    // saas-ES: the «Conectar WhatsApp» button, only when signup is on and the business has no
    // connection — or an unfinished signup to resume (same account + number, on the same row).
    const offer = await signupOffer(tenantId, clientId);
    return {
      viewer, configured, signupAvailable: offer !== null, signup: offer?.launch ?? null, signupResume: offer?.resume === true,
      connections: rows.map((r) => toOwnerDTO(r, failures.get(r.id) ?? null)),
    };
  }
  return { viewer, configured, signupAvailable: false, connections: await Promise.all(rows.map(toStaffDTO)), missingVariables: missingBaseVariables() };
}

const resultDTO = (r: CheckResult): CheckResultDTO => ({ step: r.step, title: CHECK_TITLES[r.step], status: r.status, code: r.code, reason: r.reason, detail: r.detail, ...(r.action ? { action: r.action } : {}) });

// ── the one save function ────────────────────────────────────────────────────────────────────────

export interface SaveConnectionInput {
  tenantId: string;
  clientId: string;
  actorUserId: string | null;
  origin: 'manual' | 'embedded_signup';
  appId: string;
  wabaId: string;
  phoneNumberId: string;
  token: string;
  facts: ConnectionFacts;
  /** Set by the signup. Omitted (a re-check) = the stored type stays; a new row is 'api_only'. */
  connectionType?: 'api_only' | 'coexistence';
}

/** Stores a connection whose checks 1–5 passed. Returns null when the client does not exist here,
 *  'number_taken' when another client holds the number (one number, one client). */
export async function saveWhatsappConnection(input: SaveConnectionInput, db: PoolClient): Promise<ConnectionRow | null | 'number_taken'> {
  const client = await db.query('SELECT id FROM clients WHERE tenant_id=$1 AND id=$2 AND is_default=false FOR UPDATE', [input.tenantId, input.clientId]);
  if (!client.rows.length) return null;
  const holder = await phoneNumberHolder(input.tenantId, input.clientId, input.phoneNumberId, db, true);
  if (holder.holder === 'other') return 'number_taken';
  const existing = holder.holder === 'this' ? holder.row : null;
  let sameToken = false;
  if (existing?.access_token_encrypted) {
    try { sameToken = decrypt(existing.access_token_encrypted) === input.token; } catch { sameToken = false; }
  }
  const sealed = encryptVersioned(input.token);
  const f = input.facts;
  const values = [
    f.verifiedName?.slice(0, 160) ?? 'WhatsApp del negocio', f.address, input.wabaId, sealed, input.appId, input.token.slice(-4),
    ciphertextKeyVersion(sealed) ?? currentKeyVersion(), f.token?.expiresAt ?? null, JSON.stringify(f.token?.scopes ?? []),
    f.displayPhone?.slice(0, 40) ?? null, f.qualityRating?.slice(0, 20) ?? null, f.platformType?.slice(0, 40) ?? null,
  ];
  if (existing) {
    const r = await db.query<ConnectionRow>(
      `UPDATE inbox_channel_accounts SET
         label=$3, address=$4, waba_id=$5, access_token_encrypted=$6, app_id=$7, token_hint=$8, token_key_version=$9,
         token_expires_at=$10, token_scopes=$11::jsonb, display_phone=$12, verified_name=$18, quality_rating=$13, platform_type=$14,
         origin=COALESCE(origin,$15), connection_type=COALESCE($19,connection_type),
         state=CASE WHEN state='connected' THEN 'connected' ELSE 'verification_pending' END,
         send_verified_at=CASE WHEN $16::boolean THEN send_verified_at ELSE NULL END,
         last_verified_at=now(), catalog_authorized_at=now(), issue=NULL, health_issue=NULL,
         health_checked_at=now(), health_token_checked_at=now(), health_number_checked_at=now(), updated_at=now()
       WHERE tenant_id=$1 AND client_id=$2 AND id=$17 RETURNING *`,
      [input.tenantId, input.clientId, ...values, input.origin, sameToken, existing.id, f.verifiedName?.slice(0, 160) ?? null, input.connectionType ?? null]);
    return withCapacity(r.rows[0], f, db);
  }
  const r = await db.query<ConnectionRow>(
    `INSERT INTO inbox_channel_accounts(
       tenant_id,client_id,kind,transport,label,address,state,external_account_id,waba_id,access_token_encrypted,app_id,token_hint,
       token_key_version,token_expires_at,token_scopes,display_phone,verified_name,quality_rating,platform_type,origin,connection_type,
       last_verified_at,catalog_authorized_at,health_checked_at,health_token_checked_at,health_number_checked_at,created_by)
     VALUES($1,$2,'whatsapp','meta',$3,$4,'verification_pending',$15,$5,$6,$7,$8,$9,$10,$11::jsonb,$12,$18,$13,$14,$16,$19,
       now(),now(),now(),now(),now(),$17) RETURNING *`,
    [input.tenantId, input.clientId, ...values, input.phoneNumberId, input.origin, input.actorUserId, f.verifiedName?.slice(0, 160) ?? null, input.connectionType ?? 'api_only']);
  return withCapacity(r.rows[0], f, db);
}

/** The sending capacity read with check 3, stored with the connection (an unread one keeps the old value). */
async function withCapacity(row: ConnectionRow, f: ConnectionFacts, db: PoolClient): Promise<ConnectionRow> {
  if (!row || !f.sendCapacity) return row;
  await storeSendCapacity(row, f.sendCapacity, db);
  return { ...row, send_capacity: f.sendCapacity.code, send_capacity_detail: f.sendCapacity.errors, send_capacity_checked_at: new Date() };
}

export async function logRun(db: Pick<PoolClient, 'query'>, row: Pick<ConnectionRow, 'tenant_id' | 'client_id' | 'id'>, runId: string, results: CheckResult[], actorUserId: string | null) {
  for (const r of results) {
    await insertConnectionLog({
      tenantId: row.tenant_id, clientId: row.client_id, accountId: row.id, runId, source: 'check', step: r.step,
      ok: r.status === 'skipped' ? null : r.status === 'ok', code: r.code, reason: r.reason, detail: r.detail, actorUserId,
    }, db);
  }
}

// ── checks 1–5 ───────────────────────────────────────────────────────────────────────────────────

export interface RunChecksInput {
  tenantId: string;
  clientId: string;
  actorUserId: string;
  /** A freshly pasted connection… */
  paste?: { token: unknown; wabaId: unknown; phoneNumberId: unknown };
  /** …or a re-check of a stored one with its stored token. */
  accountId?: string;
  subscribe?: boolean;
  fetcher?: typeof fetch;
  now?: Date;
}
export type RunChecksResult =
  | { ok: true; passed: boolean; results: CheckResultDTO[]; connection: StaffConnectionDTO | null }
  | ConnectionError;

export async function runConnectionChecks(input: RunChecksInput, env: NodeJS.ProcessEnv = process.env): Promise<RunChecksResult> {
  const config = readMetaBaseConfiguration(env);
  if (!config) return err('meta_not_configured', NOT_CONFIGURED);

  let token: string;
  let wabaId: string;
  let phoneNumberId: string;
  let stored: ConnectionRow | null = null;
  if (input.paste) {
    const p = input.paste;
    if (typeof p.token !== 'string' || !TOKEN_RE.test(p.token.trim())) return err('invalid_input', 'Pega el token completo del usuario de sistema (sin espacios).');
    if (typeof p.wabaId !== 'string' || !ID_RE.test(p.wabaId.trim())) return err('invalid_input', 'El id de la cuenta de WhatsApp (WABA) son solo números.');
    if (typeof p.phoneNumberId !== 'string' || !ID_RE.test(p.phoneNumberId.trim())) return err('invalid_input', 'El id del número son solo números.');
    token = p.token.trim();
    wabaId = p.wabaId.trim();
    phoneNumberId = p.phoneNumberId.trim();
    if (wabaId === phoneNumberId) return err('invalid_input', 'El id de la cuenta y el id del número no pueden ser el mismo. Revisa cuál es cuál en el panel de Meta.');
  } else if (input.accountId) {
    stored = await getClientConnection(input.tenantId, input.clientId, input.accountId);
    if (!stored || !stored.access_token_encrypted || !stored.waba_id || !stored.external_account_id) return err('not_found', 'No se encontró esta conexión.');
    try { token = decrypt(stored.access_token_encrypted); } catch { return err('token_unreadable', 'El token guardado no se puede leer con la clave de este servidor. Pega un token nuevo.'); }
    wabaId = stored.waba_id;
    phoneNumberId = stored.external_account_id;
  } else {
    return err('invalid_input', 'Faltan los datos de la conexión.');
  }

  // One number, one client — decided before any call to Meta.
  const holder = await phoneNumberHolder(input.tenantId, input.clientId, phoneNumberId);
  if (holder.holder === 'other') return err('number_taken', 'Este número ya está conectado en MAI a otro negocio. Un número solo puede ser de un negocio.');
  const existing = stored ?? (holder.holder === 'this' ? holder.row : null);

  const graph = createConnectionGraph({ config, token, phoneNumberId, fetcher: input.fetcher });
  const connectionType = existing?.connection_type === 'coexistence' ? 'coexistence' as const : 'api_only' as const;
  const run = await runChecksOneToFive({ graph, appId: config.appId, wabaId, phoneNumberId, subscribe: input.subscribe === true, now: input.now, connectionType });
  const runId = randomUUID();

  if (run.passed) {
    const wasOff = existing?.state === 'disconnected';
    const saved = await withTransaction(async (db) => {
      const row = await saveWhatsappConnection({ tenantId: input.tenantId, clientId: input.clientId, actorUserId: input.actorUserId, origin: 'manual', appId: config.appId, wabaId, phoneNumberId, token, facts: run.facts }, db);
      if (row && row !== 'number_taken') {
        await logRun(db, row, runId, run.results, input.actorUserId);
        // saas-C2-2: a passing run is what reactivates a deactivated connection («Reactivar»).
        if (wasOff) {
          await db.query(`UPDATE inbox_channel_accounts SET disconnected_at=NULL, updated_at=now() WHERE tenant_id=$1 AND client_id=$2 AND id=$3`, [row.tenant_id, row.client_id, row.id]);
          await insertConnectionLog({
            tenantId: row.tenant_id, clientId: row.client_id, accountId: row.id, runId, source: 'activation', step: null, ok: true,
            code: 'reactivated', reason: 'Reactivada: las cinco comprobaciones salieron bien con el token guardado.', detail: { to: row.state }, actorUserId: input.actorUserId,
          }, db);
        }
      }
      return row;
    });
    if (saved === null) return err('not_found', 'Este negocio no está disponible.');
    if (saved === 'number_taken') return err('number_taken', 'Este número ya está conectado en MAI a otro negocio. Un número solo puede ser de un negocio.');
    return { ok: true, passed: true, results: run.results.map(resultDTO), connection: await toStaffDTO(saved) };
  }

  // A failed run never stores a pasted token. On a stored connection it is recorded, and a
  // non-transient failure of the STORED token puts the connection in «requiere atención».
  if (existing) {
    const failed = run.results.find((r) => r.status === 'fail')!;
    await withTransaction(async (db) => {
      await logRun(db, existing, runId, run.results, input.actorUserId);
      if (stored && !TRANSIENT.has(failed.code) && failed.step !== 4) {
        await db.query(`UPDATE inbox_channel_accounts SET state='attention', health_issue=$4, health_checked_at=now(), updated_at=now()
          WHERE tenant_id=$1 AND client_id=$2 AND id=$3 AND state IN ('verification_pending','connected')`,
        [input.tenantId, input.clientId, existing.id, failed.reason.slice(0, 500)]);
      }
    });
    const fresh = await getClientConnection(input.tenantId, input.clientId, existing.id);
    return { ok: true, passed: false, results: run.results.map(resultDTO), connection: fresh ? await toStaffDTO(fresh) : null };
  }
  return { ok: true, passed: false, results: run.results.map(resultDTO), connection: null };
}

// ── check 6 ──────────────────────────────────────────────────────────────────────────────────────

export interface TestSendRequest {
  tenantId: string; clientId: string; actorUserId: string; accountId: string;
  to: unknown; kind: unknown; templateName?: unknown; templateLanguage?: unknown;
  /** saas-ES (operator decision 4): the Dueño sends the test from their page too. The Dueño picks only
   *  the phone (MAI picks an approved template without variables, else text), gets owner words and the
   *  owner DTO back. */
  viewer?: 'owner' | 'staff';
  fetcher?: typeof fetch;
}
export type TestSendResult =
  | { ok: true; outcome: 'accepted' | 'rejected' | 'unknown' | 'needs_hello'; logId: string; reason: string; connection: StaffConnectionDTO | OwnerConnectionDTO }
  | ConnectionError;

/** The Dueño's words for a test send (never a Meta code or a staff fix). */
export const OWNER_TEST_COPY = {
  accepted: 'Enviamos el mensaje de prueba. Mira tu WhatsApp: ¿te llegó?',
  /** Said BEFORE sending: no approved template and that phone has not written in 24 h, so text cannot reach it. */
  needsHello: 'Primero escríbele "hola" a tu número desde este celular, y después pulsa Enviar prueba',
  windowClosed: 'Primero escríbele «hola» a tu número de WhatsApp del negocio desde ese celular y vuelve a probar.',
  unknown: 'No sabemos si el mensaje salió. Mira tu celular antes de volver a probar.',
  rejected: 'No se pudo enviar la prueba a ese teléfono. Prueba con otro celular o escríbele al equipo de MAI.',
  received: 'Listo: tu WhatsApp ya puede enviar mensajes desde MAI.',
  notReceived: 'Gracias. Si no te llegó, escríbele «hola» a tu número del negocio desde ese celular y vuelve a probar.',
  /** Meta blocks what the business starts: the test goes as text, which only reaches a phone that wrote first. */
  blockedWindowClosed: 'Como tu cuenta todavía no puede iniciar conversaciones, la prueba solo le llega a un celular que le haya escrito a tu número. Escríbele «hola» a tu número del negocio desde ese celular y vuelve a probar.',
  paymentMissing: 'Meta no entregó la prueba porque tu cuenta de WhatsApp no tiene un método de pago. Arriba te explicamos cómo agregarlo.',
  undeliverable: 'Meta no pudo entregar la prueba a ese celular: puede que no tenga WhatsApp. Prueba con otro celular.',
  deliveryFailed: 'Meta no pudo entregar la prueba a ese celular. Prueba con otro celular o escríbele al equipo de MAI.',
} as const;

/** A test Meta accepted and then reported as not delivered → the Dueño's words (by MAI code, never Meta's). */
export function ownerDeliveryReason(code: string): string {
  if (code === 'payment_method') return OWNER_TEST_COPY.paymentMissing;
  if (code === 'window_closed') return OWNER_TEST_COPY.windowClosed;
  if (code === 'undeliverable') return OWNER_TEST_COPY.undeliverable;
  return OWNER_TEST_COPY.deliveryFailed;
}

/** The Dueño's words after «Ya lo agregué». */
export const OWNER_CAPACITY_COPY = {
  cleared: 'Listo: Meta ya deja que tu número inicie conversaciones.',
  stillPayment: 'Meta todavía no ve el método de pago. A veces tarda unos minutos en reflejarse: vuelve a revisar más tarde.',
  stillBlocked: 'Meta todavía tiene un aviso en tu cuenta. Escríbele al equipo de MAI y lo revisamos contigo.',
  unknown: 'No pudimos revisar con Meta en este momento. Vuelve a intentar en unos minutos.',
} as const;

const dtoFor = async (row: ConnectionRow, viewer: 'owner' | 'staff' | undefined) => (viewer === 'owner' ? toOwnerDTO(row) : toStaffDTO(row));

async function usableConnection(tenantId: string, clientId: string, accountId: string, config: MetaBaseConfiguration | null) {
  if (!config) return err('meta_not_configured', NOT_CONFIGURED);
  const row = await getClientConnection(tenantId, clientId, accountId);
  if (!row) return err('not_found', 'No se encontró esta conexión.');
  if (!['verification_pending', 'connected'].includes(row.state) || !row.last_verified_at || !row.access_token_encrypted || !row.external_account_id || !row.waba_id) {
    return err('not_ready', 'Primero tienen que pasar las comprobaciones 1 a 5.');
  }
  let token: string;
  try { token = decrypt(row.access_token_encrypted); } catch { return err('token_unreadable', 'El token guardado no se puede leer con la clave de este servidor. Pega un token nuevo.'); }
  return { ok: true as const, row, token, config };
}

export async function sendConnectionTest(input: TestSendRequest, env: NodeJS.ProcessEnv = process.env): Promise<TestSendResult> {
  const u = await usableConnection(input.tenantId, input.clientId, input.accountId, readMetaBaseConfiguration(env));
  if (!u.ok) return u;
  const to = normalizeTestRecipient(input.to);
  if (!to) return err('invalid_input', 'Escribe el teléfono de prueba con el indicativo del país, solo números (por ejemplo 573001234567).');
  const owner = input.viewer === 'owner';
  if (!owner && input.kind !== 'text' && input.kind !== 'template') return err('invalid_input', 'Elige texto o plantilla.');
  const graph = createConnectionGraph({ config: u.config, token: u.token, phoneNumberId: u.row.external_account_id!, fetcher: input.fetcher });
  // The sending capacity first: a template from a blocked account is accepted by Meta and then fails.
  const capacity = await readSendCapacity(graph, u.row.external_account_id!);
  await storeSendCapacity(u.row, capacity);
  const blocked = capacity?.code === 'payment_method' || capacity?.code === 'blocked'
    || (!capacity && (u.row.send_capacity === 'payment_method' || u.row.send_capacity === 'blocked'));

  if (owner) {
    // MAI chooses: an approved template with nothing to fill reaches a phone that never wrote; else text.
    // A blocked account cannot start a conversation, so the test goes as text (a reply to a phone that wrote).
    const t = blocked ? null : await graph.get(`${u.row.waba_id}/message_templates`, { fields: 'name,status,language,category,components', limit: '200' });
    const pick = (t?.ok && Array.isArray(t.body.data) ? (t.body.data as Record<string, unknown>[]) : []).find(isSendableTemplate);
    input = pick ? { ...input, kind: 'template', templateName: pick.name, templateLanguage: pick.language } : { ...input, kind: 'text' };
    // saas-ES («MAI Piloto», 2026-12-16): a text only reaches a phone that wrote to the number in the
    // last 24 hours (Meta 131047). Without an approved template and without that message, nothing is
    // sent: the Dueño is told to write «hola» first, before a test that can only fail.
    if (!pick && !(await phoneWroteInLast24Hours(u.row.tenant_id, u.row.client_id, u.row.id, to))) {
      const logId = await insertConnectionLog({
        tenantId: input.tenantId, clientId: input.clientId, accountId: u.row.id, runId: randomUUID(), source: 'test_send', step: 6,
        ok: false, code: 'needs_hello',
        reason: `No se envió: ${maskRecipient(to)} no le ha escrito al número en las últimas 24 horas y la cuenta no tiene plantillas aprobadas sin datos. Se le pidió al Dueño escribir «hola» primero.`,
        detail: { recipient: maskRecipient(to), kind: 'text', by: 'owner' }, actorUserId: input.actorUserId,
      });
      const fresh = (await getClientConnection(input.tenantId, input.clientId, u.row.id))!;
      return { ok: true, outcome: 'needs_hello', logId, reason: OWNER_TEST_COPY.needsHello, connection: await dtoFor(fresh, input.viewer) };
    }
  }

  let template: { name: string; language: string } | null = null;
  if (input.kind === 'template') {
    if (typeof input.templateName !== 'string' || typeof input.templateLanguage !== 'string') return err('invalid_input', 'Elige una plantilla aprobada.');
    // Re-read: the template must still be approved and need nothing to fill.
    const t = await graph.get(`${u.row.waba_id}/message_templates`, { fields: 'name,status,language,category,components', limit: '200' });
    const list = t.ok && Array.isArray(t.body.data) ? (t.body.data as Record<string, unknown>[]) : [];
    const found = list.find((x) => x.name === input.templateName && x.language === input.templateLanguage);
    if (!found || !isSendableTemplate(found)) return err('invalid_input', 'Esa plantilla no está aprobada o necesita datos que llenar. Elige otra de la lista.');
    template = { name: input.templateName, language: input.templateLanguage };
  }

  await paceWhatsappSend(u.row.external_account_id!); // saas-ES 3d: under 20 messages per second per number
  const sent = await sendTestMessage(graph, u.row.external_account_id!, template ? { kind: 'template', to, ...template } : { kind: 'text', to });
  const detail = { recipient: maskRecipient(to), kind: input.kind, ...(template ? { template: template.name, language: template.language } : {}), ...(sent.outcome === 'accepted' ? { messageId: sent.messageId } : {}) };
  const staffReason = sent.outcome === 'accepted'
    ? `Meta aceptó el mensaje a ${maskRecipient(to)}. ¿Te llegó? Confírmalo para terminar.`
    : sent.reason;
  const reason = !owner ? staffReason
    : sent.outcome === 'accepted' ? OWNER_TEST_COPY.accepted
    : sent.outcome === 'unknown' ? OWNER_TEST_COPY.unknown
    : sent.code === 'window_closed' ? (blocked ? OWNER_TEST_COPY.blockedWindowClosed : OWNER_TEST_COPY.windowClosed)
    : sent.code === 'payment_method' ? OWNER_TEST_COPY.paymentMissing : OWNER_TEST_COPY.rejected;
  const logId = await insertConnectionLog({
    tenantId: input.tenantId, clientId: input.clientId, accountId: u.row.id, runId: randomUUID(), source: 'test_send', step: 6,
    ok: sent.outcome === 'accepted' ? null : false, code: sent.outcome === 'accepted' ? 'accepted' : sent.code, reason: staffReason,
    detail: { ...detail, ...(owner ? { by: 'owner' } : {}) }, actorUserId: input.actorUserId,
  });
  if (sent.outcome === 'rejected' && sent.code === 'token_invalid') {
    await query(`UPDATE inbox_channel_accounts SET state='attention', health_issue=$4, updated_at=now()
      WHERE tenant_id=$1 AND client_id=$2 AND id=$3 AND state IN ('verification_pending','connected')`, [input.tenantId, input.clientId, u.row.id, sent.reason]);
  }
  const fresh = (await getClientConnection(input.tenantId, input.clientId, u.row.id))!;
  return { ok: true, outcome: sent.outcome, logId, reason, connection: await dtoFor(fresh, input.viewer) };
}

export async function confirmConnectionTest(input: { tenantId: string; clientId: string; actorUserId: string; accountId: string; logId: unknown; received: unknown; viewer?: 'owner' | 'staff' }): Promise<
  { ok: true; connection: StaffConnectionDTO | OwnerConnectionDTO; reason: string } | ConnectionError
> {
  if (typeof input.logId !== 'string' || !/^[0-9a-f-]{36}$/i.test(input.logId) || typeof input.received !== 'boolean') return err('invalid_input', 'Respuesta inválida.');
  const done = await withTransaction(async (db) => {
    const row = await getClientConnection(input.tenantId, input.clientId, input.accountId, db, true);
    if (!row) return err('not_found', 'No se encontró esta conexión.');
    const log = await getTestSendLog(input.tenantId, input.clientId, row.id, input.logId as string, db);
    // The Dueño answers «¿Te llegó?» only for the test THEY sent (it went to their phone).
    if (log && input.viewer === 'owner' && log.actor_user_id !== input.actorUserId) return err('not_pending', 'Esa prueba la envió otra persona. Envía tu propia prueba.');
    // Meta already said it was NOT delivered (a `failed` status reached MAI): its reason, whatever the answer.
    if (log && log.ok === false && log.detail?.deliveryStatus === 'failed') {
      return { ok: true as const, reason: input.viewer === 'owner' ? ownerDeliveryReason(log.code) : log.reason };
    }
    if (!log || log.ok !== null || log.code !== 'accepted') return err('not_pending', 'Ese envío ya se confirmó o no fue aceptado por Meta.');
    if (Date.now() - new Date(log.created_at).getTime() > TEST_CONFIRM_WINDOW_MS) return err('expired', 'Pasó más de una hora desde el envío. Haz una prueba nueva.');
    if (input.received) {
      await db.query(`UPDATE inbox_channel_connection_log SET ok=true, code='received', reason=$2, resolved_at=now() WHERE id=$1`,
        [log.id, `Llegó a ${String(log.detail?.recipient ?? 'el teléfono de prueba')}. La conexión puede enviar.`]);
      await db.query(`UPDATE inbox_channel_accounts SET send_verified_at=now(), updated_at=now()
        WHERE tenant_id=$1 AND client_id=$2 AND id=$3 AND state IN ('verification_pending','connected')`, [input.tenantId, input.clientId, row.id]);
      // saas-ES: a real person already wrote after the checks → the connection is «Conectada» now.
      await promoteToConnected(db, row.id);
      return { ok: true as const, reason: OWNER_TEST_COPY.received };
    }
    await db.query(`UPDATE inbox_channel_connection_log SET ok=false, code='not_received', reason=$2, resolved_at=now() WHERE id=$1`,
      [log.id, 'Meta lo aceptó, pero no llegó. Si era texto, puede que ese teléfono no le haya escrito al número en las últimas 24 horas.']);
    return { ok: true as const, reason: OWNER_TEST_COPY.notReceived };
  });
  if (!done.ok) return done;
  const fresh = (await getClientConnection(input.tenantId, input.clientId, input.accountId))!;
  return { ok: true, connection: await dtoFor(fresh, input.viewer), reason: done.reason };
}

// ── «Ya lo agregué»: read the sending capacity again ──────────────────────────────────────────────

/** The Dueño (or MAI staff) re-reads Meta's sending capacity after fixing it. One Graph GET, no state change. */
export async function recheckSendCapacity(input: { tenantId: string; clientId: string; accountId: string; viewer?: 'owner' | 'staff'; fetcher?: typeof fetch }, env: NodeJS.ProcessEnv = process.env): Promise<
  { ok: true; cleared: boolean; reason: string; connection: StaffConnectionDTO | OwnerConnectionDTO } | ConnectionError
> {
  const u = await usableConnection(input.tenantId, input.clientId, input.accountId, readMetaBaseConfiguration(env));
  if (!u.ok) return u;
  const graph = createConnectionGraph({ config: u.config, token: u.token, phoneNumberId: u.row.external_account_id!, fetcher: input.fetcher });
  const capacity = await readSendCapacity(graph, u.row.external_account_id!);
  await storeSendCapacity(u.row, capacity);
  const fresh = (await getClientConnection(input.tenantId, input.clientId, u.row.id))!;
  const code = capacity?.code ?? null;
  const cleared = capacity !== null && code !== 'payment_method' && code !== 'blocked';
  const reason = !capacity ? OWNER_CAPACITY_COPY.unknown : cleared ? OWNER_CAPACITY_COPY.cleared
    : code === 'payment_method' ? OWNER_CAPACITY_COPY.stillPayment : OWNER_CAPACITY_COPY.stillBlocked;
  return { ok: true, cleared, reason, connection: await dtoFor(fresh, input.viewer) };
}
