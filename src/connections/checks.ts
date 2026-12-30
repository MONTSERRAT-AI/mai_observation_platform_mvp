import { STAGING_BLOCKED_MESSAGE } from '../egress.js';
import type { ConnectionGraph, GraphFailure, GraphResult } from './graph.js';
import { plural, SEND_CAPACITY_STAFF } from './types.js';
export { SEND_CAPACITY_STAFF };

/**
 * saas-2.4 — the six checks of design saas-1 §4.3, in order, each green or red with a plain reason.
 * Pure over a ConnectionGraph (mocked in tests). Nothing here stores anything or sees the DB.
 *
 *   1. the token is valid, belongs to MAI's app and to a system user (debug_token; expiry kept);
 *   2. it has both permissions and they cover this WABA;
 *   3. the number belongs to that WABA and is active (CONNECTED, CLOUD_API, quality read);
 *      a coexistence number (WhatsApp Business app) is refused for now;
 *   4. MAI's app is subscribed to the WABA (if not: «Suscribir», which never touches callbacks);
 *   5. read test: the template list;
 *   6. send test (sendTestMessage): to a phone the agency types; never in the client's Inbox.
 *
 * Beside them, the SENDING CAPACITY (saas-ES follow-up): Meta's `health_status` of the number, which
 * also covers its WABA, business and app. It never fails a check — a missing payment method blocks
 * only the messages the business STARTS (templates: reminders, the test), not replies — but it is
 * read with checks 3, by the health worker and before a test send, stored on the connection and
 * shown to the Dueño in plain words with what to do (readSendCapacity / evaluateHealthStatus).
 */

export type CheckStep = 1 | 2 | 3 | 4 | 5 | 6;
export type CheckStatus = 'ok' | 'fail' | 'skipped';
export interface CheckResult {
  step: CheckStep;
  status: CheckStatus;
  code: string;
  reason: string;
  /** Safe facts shown to MAI staff (never a token). */
  detail: Record<string, unknown>;
  /** Check 4 only: the page may offer «Suscribir». */
  action?: 'subscribe';
}

export const CHECK_TITLES: Record<CheckStep, string> = {
  1: 'Token del usuario de sistema de MAI',
  2: 'Permisos sobre la cuenta de WhatsApp Business',
  3: 'Número activo en esa cuenta',
  4: 'MAI recibe los mensajes de la cuenta',
  5: 'MAI puede leer la cuenta',
  6: 'Prueba de envío',
};

export const REQUIRED_SCOPES = ['whatsapp_business_management', 'whatsapp_business_messaging'] as const;
const EXPIRY_WARNING_DAYS = 7;
const asObject = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);
const dateEs = (d: Date) => d.toLocaleDateString('es-CO', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });

/** A Graph failure in plain words (the token never appears: GraphFailure does not carry it). */
export function graphFailureReason(f: GraphFailure, what: string): { code: string; reason: string } {
  if (f.kind === 'blocked') return { code: 'staging_blocked', reason: `${STAGING_BLOCKED_MESSAGE}: este número no está permitido aquí. No se llamó a Meta.` };
  if (f.kind === 'network') return { code: 'meta_unreachable', reason: `Meta no respondió al ${what}. No se cambió nada.` };
  if (f.code === 190) return { code: 'token_invalid', reason: 'Meta dice que el token no es válido: venció, fue revocado o se copió mal.' };
  if (f.code === 10 || (f.code !== null && f.code >= 200 && f.code <= 299)) {
    return { code: 'no_permission', reason: `El usuario de sistema no tiene permiso para ${what}.` };
  }
  if (f.code === 4 || f.code === 17 || f.code === 32 || f.code === 613 || f.code === 80008) {
    return { code: 'rate_limited', reason: 'Meta pidió esperar: hubo demasiadas consultas seguidas.' };
  }
  if (f.code === 100) return { code: 'not_found', reason: `Meta no encontró lo pedido al ${what}.` };
  return { code: 'meta_error', reason: `Meta rechazó la consulta al ${what} (código ${f.code ?? f.status}). No se cambió nada.` };
}

function fail(step: CheckStep, code: string, reason: string, detail: Record<string, unknown> = {}, action?: 'subscribe'): CheckResult {
  return { step, status: 'fail', code, reason, detail, ...(action ? { action } : {}) };
}
function ok(step: CheckStep, code: string, reason: string, detail: Record<string, unknown> = {}): CheckResult {
  return { step, status: 'ok', code, reason, detail };
}
function graphFail(step: CheckStep, r: GraphFailure, what: string): CheckResult {
  const f = graphFailureReason(r, what);
  return fail(step, f.code, f.reason);
}

// ── checks 1 + 2: debug_token ────────────────────────────────────────────────────────────────────

export interface TokenFacts {
  expiresAt: Date | null;
  scopes: string[];
  granular: { scope: string; targetIds: string[] | null }[];
}

export function evaluateTokenDebug(r: GraphResult, appId: string, now: Date): { result: CheckResult; facts: TokenFacts | null } {
  if (!r.ok) {
    if (r.kind === 'graph') {
      // A top-level error from debug_token is about the APP credentials, not the pasted token.
      return { result: fail(1, 'app_credentials_rejected', 'Meta rechazó las credenciales de la app de MAI en este servidor, así que el token no se probó.'), facts: null };
    }
    return { result: graphFail(1, r, 'revisar el token'), facts: null };
  }
  const d = asObject(r.body.data);
  const nowS = Math.floor(now.getTime() / 1000);
  const expiresAtS = typeof d.expires_at === 'number' && d.expires_at > 0 ? d.expires_at : null;
  const dataExpiresS = typeof d.data_access_expires_at === 'number' && d.data_access_expires_at > 0 ? d.data_access_expires_at : null;
  if (d.is_valid !== true || (expiresAtS !== null && expiresAtS <= nowS) || (dataExpiresS !== null && dataExpiresS <= nowS)) {
    const at = expiresAtS !== null && expiresAtS <= nowS ? expiresAtS : dataExpiresS !== null && dataExpiresS <= nowS ? dataExpiresS : null;
    return {
      result: at !== null
        ? fail(1, 'token_expired', `El token venció el ${dateEs(new Date(at * 1000))}.`)
        : fail(1, 'token_invalid', 'Meta dice que este token no es válido: fue revocado o se copió mal.'),
      facts: null,
    };
  }
  const tokenApp = str(d.app_id);
  if (tokenApp !== appId) {
    return { result: fail(1, 'token_other_app', `Este token es de otra app de Meta${tokenApp ? ` (id ${tokenApp})` : ''}, no de la app de MAI (id ${appId}).`), facts: null };
  }
  if (d.type !== 'SYSTEM_USER') {
    return { result: fail(1, 'token_not_system_user', 'Este token es de una persona, no de un usuario de sistema, y los de personas caducan pronto.'), facts: null };
  }
  const scopes = Array.isArray(d.scopes) ? d.scopes.filter((s): s is string => typeof s === 'string') : [];
  const granular = (Array.isArray(d.granular_scopes) ? d.granular_scopes : []).map(asObject).flatMap((g) => {
    const scope = str(g.scope);
    if (!scope) return [];
    const ids = Array.isArray(g.target_ids) ? g.target_ids.map((v) => String(v)) : null;
    return [{ scope, targetIds: ids }];
  });
  const expiresAt = expiresAtS !== null ? new Date(expiresAtS * 1000) : null;
  const soon = expiresAt !== null && expiresAt.getTime() - now.getTime() <= EXPIRY_WARNING_DAYS * 86_400_000;
  const reason = expiresAt === null
    ? 'Token válido del usuario de sistema de MAI. No caduca.'
    : `Token válido del usuario de sistema de MAI. Caduca el ${dateEs(expiresAt)}${soon ? ': renuévalo ya' : ''}.`;
  return {
    result: ok(1, soon ? 'token_expiring' : 'token_ok', reason, { expiresAt: expiresAt?.toISOString() ?? null, ...(soon ? { warning: true } : {}) }),
    facts: { expiresAt, scopes, granular },
  };
}

const SCOPE_LABEL: Record<string, string> = {
  whatsapp_business_management: 'de administrar la cuenta (whatsapp_business_management)',
  whatsapp_business_messaging: 'de enviar mensajes (whatsapp_business_messaging)',
};

/** Check 2, first half: permissions + WABA coverage from debug_token (no extra call). */
export function evaluateScopes(facts: TokenFacts, wabaId: string): CheckResult | null {
  const missing = REQUIRED_SCOPES.filter((s) => !facts.scopes.includes(s));
  if (missing.length) {
    return fail(2, 'missing_permission', `Al token le falta el permiso ${missing.map((s) => SCOPE_LABEL[s]).join(' y el permiso ')}.`, { missing });
  }
  for (const scope of REQUIRED_SCOPES) {
    // Meta: when a permission applies to every asset, its target ids are omitted.
    const g = facts.granular.find((x) => x.scope === scope);
    if (g?.targetIds && !g.targetIds.includes(wabaId)) {
      return fail(2, 'waba_not_covered', `El permiso ${SCOPE_LABEL[scope]} del token no incluye la cuenta ${wabaId}.`, { scope });
    }
  }
  return null;
}

// ── the checks, in order ──────────────────────────────────────────────────────────────────────────

export interface ConnectionFacts {
  token: TokenFacts | null;
  wabaName: string | null;
  displayPhone: string | null;
  address: string | null;
  verifiedName: string | null;
  qualityRating: string | null;
  platformType: string | null;
  numberStatus: string | null;
  /** saas-ES 3b: Meta's is_on_biz_app (null = not readable). */
  onBizApp?: boolean | null;
  subscribedNow: boolean;
  sendableTemplates: { name: string; language: string }[];
  /** null = Meta's health_status could not be read (the stored value is then left as it was). */
  sendCapacity: SendCapacity | null;
}

// ── sending capacity (Meta health_status) ─────────────────────────────────────────────────────────

/** What blocks or limits the messages the business starts. null = nothing (Meta says AVAILABLE). */
export type SendCapacityCode = 'payment_method' | 'blocked' | 'limited';
export interface SendCapacityError { entity: string; code: number | null; description: string | null }
export interface SendCapacity { code: SendCapacityCode | null; errors: SendCapacityError[] }

/** Meta's health codes that mean «the WABA has no valid payment method». */
const PAYMENT_HEALTH_CODES = new Set([141006]);

/**
 * Meta's `health_status` (phone-number node) → the capacity MAI stores. Only entities whose
 * `can_send_message` is not AVAILABLE count (a calling/SIP error on an entity that can send is not a
 * sending problem). Overall BLOCKED with a payment error → 'payment_method'; other BLOCKED →
 * 'blocked'; LIMITED → 'limited'. Anything unreadable → null (unknown, never a guess).
 */
export function evaluateHealthStatus(body: Record<string, unknown>): SendCapacity | null {
  const h = asObject(body.health_status);
  const overall = h.can_send_message;
  if (overall !== 'AVAILABLE' && overall !== 'LIMITED' && overall !== 'BLOCKED') return null;
  const errors: SendCapacityError[] = [];
  let payment = false;
  for (const e of (Array.isArray(h.entities) ? h.entities : []).map(asObject)) {
    if (e.can_send_message !== 'LIMITED' && e.can_send_message !== 'BLOCKED') continue;
    for (const x of (Array.isArray(e.errors) ? e.errors : []).map(asObject).slice(0, 5)) {
      const code = typeof x.error_code === 'number' ? x.error_code : null;
      if (code !== null && PAYMENT_HEALTH_CODES.has(code) && e.can_send_message === 'BLOCKED') payment = true;
      errors.push({ entity: str(e.entity_type)?.slice(0, 30) ?? 'UNKNOWN', code, description: str(x.error_description)?.slice(0, 300) ?? null });
    }
  }
  const code: SendCapacityCode | null = overall === 'AVAILABLE' ? null : overall === 'LIMITED' ? 'limited' : payment ? 'payment_method' : 'blocked';
  return { code, errors: errors.slice(0, 10) };
}

/** One tolerant read: a Meta that does not know the field, or fails, gives null (unknown). */
export async function readSendCapacity(graph: ConnectionGraph, phoneNumberId: string): Promise<SendCapacity | null> {
  const r = await graph.get(phoneNumberId, { fields: 'health_status' });
  return r.ok ? evaluateHealthStatus(r.body) : null;
}


/** Staff words for Meta's quality_rating: the same three words the Dueño sees. */
export const QUALITY_LABEL: Record<string, string> = { GREEN: 'buena', YELLOW: 'media', RED: 'en riesgo', UNKNOWN: 'sin calificar' };

/** A template the test send can use: approved and without any variable or media to fill. */
export function isSendableTemplate(t: Record<string, unknown>): boolean {
  if (t.status !== 'APPROVED' || !str(t.name) || !str(t.language)) return false;
  const components = Array.isArray(t.components) ? t.components.map(asObject) : [];
  for (const c of components) {
    if (c.type === 'HEADER' && c.format && c.format !== 'TEXT') return false;
    if (JSON.stringify(c).includes('{{')) return false;
  }
  return true;
}

export async function runChecksOneToFive(input: {
  graph: ConnectionGraph;
  appId: string;
  wabaId: string;
  phoneNumberId: string;
  /** The agency pressed «Suscribir»: check 4 may subscribe the app (never touching callbacks). */
  subscribe: boolean;
  now?: Date;
  /** saas-ES 3b: a coexistence number MUST be on the WhatsApp Business app; any other must not. */
  connectionType?: 'api_only' | 'coexistence';
}): Promise<{ results: CheckResult[]; facts: ConnectionFacts; passed: boolean }> {
  const { graph, appId, wabaId, phoneNumberId } = input;
  const now = input.now ?? new Date();
  const facts: ConnectionFacts = {
    token: null, wabaName: null, displayPhone: null, address: null, verifiedName: null, qualityRating: null,
    platformType: null, numberStatus: null, subscribedNow: false, sendableTemplates: [], sendCapacity: null,
  };
  const results: CheckResult[] = [];
  const finish = () => {
    for (let s = results.length + 1; s <= 5; s++) {
      results.push({ step: s as CheckStep, status: 'skipped', code: 'skipped', reason: 'No se comprobó porque un paso anterior falló.', detail: {} });
    }
    return { results, facts, passed: results.every((r) => r.status === 'ok') };
  };

  // 1. token
  const debug = evaluateTokenDebug(await graph.debugToken(), appId, now);
  results.push(debug.result);
  if (debug.result.status !== 'ok' || !debug.facts) return finish();
  facts.token = debug.facts;

  // 2. permissions + WABA coverage, then prove the WABA opens with this token
  const scopeFail = evaluateScopes(debug.facts, wabaId);
  if (scopeFail) {
    results.push(scopeFail);
    return finish();
  }
  const waba = await graph.get(wabaId, { fields: 'id,name' });
  if (!waba.ok) {
    results.push(waba.kind === 'graph'
      ? fail(2, 'waba_unreadable', `Con este token no se puede abrir la cuenta ${wabaId}: el id está mal, o la cuenta no está compartida con MAI ni asignada al usuario de sistema.`)
      : graphFail(2, waba, 'leer la cuenta'));
    return finish();
  }
  facts.wabaName = str(waba.body.name);
  results.push(ok(2, 'permissions_ok', `Puede administrar la cuenta${facts.wabaName ? ` «${facts.wabaName}»` : ` ${wabaId}`} y enviar mensajes desde ella.`, { wabaName: facts.wabaName }));

  // 3. number: belongs to the WABA, then its state
  const list = await graph.get(`${wabaId}/phone_numbers`, { fields: 'id', limit: '100' });
  if (!list.ok) {
    results.push(graphFail(3, list, 'leer los números de la cuenta'));
    return finish();
  }
  const ids = (Array.isArray(list.body.data) ? list.body.data : []).map((x) => asObject(x).id);
  if (!ids.includes(phoneNumberId)) {
    results.push(fail(3, 'number_other_waba', `El número ${phoneNumberId} no pertenece a la cuenta ${wabaId}.`));
    return finish();
  }
  const phone = await graph.get(phoneNumberId, { fields: 'id,display_phone_number,verified_name,quality_rating,platform_type,status,code_verification_status,messaging_limit_tier' });
  if (!phone.ok) {
    results.push(graphFail(3, phone, 'leer el número'));
    return finish();
  }
  // A separate, tolerant read: an unknown field must not turn the whole check red.
  const biz = await graph.get(phoneNumberId, { fields: 'is_on_biz_app' });
  const onBizApp = biz.ok && biz.body.is_on_biz_app === true;
  const p = phone.body;
  facts.displayPhone = str(p.display_phone_number);
  const digits = (facts.displayPhone ?? '').replace(/\D/g, '');
  facts.address = /^[1-9]\d{6,14}$/.test(digits) ? `+${digits}` : null;
  facts.verifiedName = str(p.verified_name);
  facts.qualityRating = str(p.quality_rating);
  facts.platformType = str(p.platform_type);
  facts.numberStatus = str(p.status);
  const numberDetail = {
    displayPhone: facts.displayPhone, verifiedName: facts.verifiedName, qualityRating: facts.qualityRating,
    platformType: facts.platformType, status: facts.numberStatus, messagingLimitTier: str(p.messaging_limit_tier),
  };
  facts.onBizApp = biz.ok ? onBizApp : null;
  if (input.connectionType === 'coexistence') {
    // Coexistence (saas-ES 3b): the number stays in the app on the phone AND is on Meta's cloud.
    if (!onBizApp) {
      results.push(fail(3, 'coexistence_off', biz.ok
        ? 'Meta ya no muestra este número en la app WhatsApp Business del celular: la coexistencia se desconectó (el dueño debe abrir la app o repetir la conexión).'
        : 'Meta no dejó leer si el número sigue en la app WhatsApp Business del celular.', numberDetail));
      return finish();
    }
  } else if (onBizApp) {
    results.push(fail(3, 'coexistence', 'Este número también se usa en la app WhatsApp Business del celular (coexistencia). Se conecta con «Conectar el WhatsApp Business que ya uso», no como número nuevo.', numberDetail));
    return finish();
  }
  if (facts.platformType !== 'CLOUD_API') {
    results.push(fail(3, 'number_not_cloud_api', 'El número no está registrado para enviar desde la nube de Meta.', numberDetail));
    return finish();
  }
  if (facts.numberStatus !== 'CONNECTED') {
    results.push(fail(3, 'number_not_connected', 'Meta tiene el número desconectado.', numberDetail));
    return finish();
  }
  if (!facts.address) {
    results.push(fail(3, 'number_unreadable', 'Meta no devolvió un teléfono para este id.', numberDetail));
    return finish();
  }
  const q = QUALITY_LABEL[facts.qualityRating ?? 'UNKNOWN'] ?? 'sin calificar';
  // Sending capacity: never fails the check (replies still go out), but it is said and stored.
  facts.sendCapacity = await readSendCapacity(graph, phoneNumberId);
  const blocked = facts.sendCapacity?.code === 'payment_method' || facts.sendCapacity?.code === 'blocked' ? facts.sendCapacity.code : null;
  results.push(ok(3, facts.qualityRating === 'RED' ? 'number_quality_red' : 'number_ok',
    `${facts.verifiedName ? `«${facts.verifiedName}» ` : ''}${facts.displayPhone} está activo. Calidad: ${q}.${facts.qualityRating === 'RED' ? ' Ojo: en riesgo, Meta puede limitar los envíos.' : ''}${blocked ? ` Ojo: ${SEND_CAPACITY_STAFF[blocked]}` : ''}`,
    { ...numberDetail, ...(facts.sendCapacity ? { sendCapacity: facts.sendCapacity.code ?? 'available' } : {}), ...(facts.qualityRating === 'RED' || blocked ? { warning: true } : {}) }));

  // 4. subscription of MAI's app to the WABA
  const subscribed = async (): Promise<{ r: GraphResult; yes: boolean; override: boolean }> => {
    const r = await graph.get(`${wabaId}/subscribed_apps`);
    if (!r.ok) return { r, yes: false, override: false };
    const apps = (Array.isArray(r.body.data) ? r.body.data : []).map(asObject);
    const mine = apps.find((a) => String(asObject(a.whatsapp_business_api_data).id ?? a.id ?? '') === appId);
    return { r, yes: !!mine, override: !!mine && !!str(mine.override_callback_uri) };
  };
  const before = await subscribed();
  if (!before.r.ok) {
    results.push(graphFail(4, before.r as GraphFailure, 'leer las apps suscritas'));
    return finish();
  }
  if (before.yes) {
    results.push(ok(4, 'subscribed', 'La app de MAI ya recibía los mensajes de la cuenta. No se cambió nada.', { overrideCallback: before.override }));
  } else if (!input.subscribe) {
    results.push(fail(4, 'not_subscribed', 'La app de MAI todavía no recibe los mensajes de esta cuenta.', {}, 'subscribe'));
    return finish();
  } else {
    const post = await graph.post(`${wabaId}/subscribed_apps`);
    const after = post.ok ? await subscribed() : null;
    if (!post.ok || !after?.yes) {
      results.push(post.ok ? fail(4, 'subscribe_unconfirmed', 'Meta aceptó la suscripción, pero todavía no la muestra.', {}, 'subscribe') : { ...graphFail(4, post, 'suscribir la app'), action: 'subscribe' });
      return finish();
    }
    facts.subscribedNow = true;
    results.push(ok(4, 'subscribed_now', 'La app de MAI quedó suscrita y ya recibe los mensajes de la cuenta. No se cambió a dónde llegan.', { subscribedNow: true, overrideCallback: after.override }));
  }

  // 5. read test
  const templates = await graph.get(`${wabaId}/message_templates`, { fields: 'name,status,language,category,components', limit: '200' });
  if (!templates.ok) {
    results.push(graphFail(5, templates, 'leer las plantillas'));
    return finish();
  }
  const list5 = (Array.isArray(templates.body.data) ? templates.body.data : []).map(asObject);
  const approved = list5.filter((t) => t.status === 'APPROVED').length;
  facts.sendableTemplates = list5.filter(isSendableTemplate).slice(0, 50).map((t) => ({ name: String(t.name), language: String(t.language) }));
  results.push(ok(5, 'read_ok', `Se leyeron ${plural(list5.length, 'plantilla', 'plantillas')}: ${plural(approved, 'aprobada', 'aprobadas')}.`, { total: list5.length, approved, sendable: facts.sendableTemplates }));
  return finish();
}

// ── 6. the send test ─────────────────────────────────────────────────────────────────────────────

export const TEST_TEXT = 'Prueba de conexión de MAI: si recibiste este mensaje, este número ya puede enviar desde MAI.';

export type TestSendInput =
  | { kind: 'text'; to: string }
  | { kind: 'template'; to: string; name: string; language: string };

/** One attempt. `accepted` means Meta took it (a message id), not that it arrived. */
export async function sendTestMessage(graph: ConnectionGraph, phoneNumberId: string, input: TestSendInput): Promise<
  | { outcome: 'accepted'; messageId: string }
  | { outcome: 'rejected' | 'unknown'; code: string; reason: string }
> {
  const message = input.kind === 'text'
    ? { type: 'text', text: { body: TEST_TEXT, preview_url: false } }
    : { type: 'template', template: { name: input.name, language: { code: input.language } } };
  const r = await graph.post(`${phoneNumberId}/messages`, { messaging_product: 'whatsapp', recipient_type: 'individual', to: input.to, ...message });
  if (r.ok) {
    const first = asObject((Array.isArray(r.body.messages) ? r.body.messages : [])[0]);
    const id = str(first.id);
    if (id && id.length <= 240) return { outcome: 'accepted', messageId: id };
    return { outcome: 'unknown', code: 'unknown_outcome', reason: 'Meta respondió sin id de mensaje, así que no sabemos si salió.' };
  }
  if (r.kind === 'network') return { outcome: 'unknown', code: 'unknown_outcome', reason: 'Meta no respondió, así que no sabemos si envió el mensaje.' };
  if (r.kind === 'blocked') return { outcome: 'rejected', ...graphFailureReason(r, 'enviar el mensaje') };
  const known = r.code !== null ? SEND_ERRORS[r.code] : undefined;
  if (known) return { outcome: 'rejected', code: known[0], reason: known[1] };
  return { outcome: 'rejected', ...graphFailureReason(r, 'enviar el mensaje') };
}

/** Meta's message error codes, the same at send time and in a `failed` status → [MAI code, staff words]. */
const SEND_ERRORS: Record<number, [string, string]> = {
  131047: ['window_closed', 'Ese teléfono no le ha escrito al número en las últimas 24 horas, así que no se le puede enviar texto.'],
  131030: ['recipient_not_allowed', 'Meta solo deja enviar a los destinatarios de prueba de la app.'],
  131026: ['undeliverable', 'Meta no puede entregar a ese teléfono: no tiene WhatsApp o no aceptó las condiciones.'],
  132001: ['template_missing', 'Esa plantilla no existe en ese idioma.'],
  131056: ['pair_rate_limited', 'Se enviaron demasiados mensajes seguidos a ese teléfono.'],
  368: ['number_blocked', 'Meta frenó por un tiempo los envíos de este número por sus reglas de mensajes.'],
  131031: ['account_locked', 'Meta bloqueó la cuenta de WhatsApp Business.'],
  131042: ['payment_method', 'La cuenta no tiene un método de pago válido, así que Meta no deja que el negocio inicie conversaciones (plantillas).'],
  131049: ['meta_held_back', 'Meta decidió no entregarlo para cuidar la experiencia de ese cliente (límite de mensajes de marketing).'],
  131050: ['recipient_opted_out', 'Ese teléfono dejó de aceptar mensajes de marketing de este negocio.'],
};

/** A `failed` delivery status of a message Meta had accepted → MAI code + staff words (with Meta's code). */
export function deliveryFailure(errorCode: number | null): { code: string; reason: string } {
  const known = errorCode !== null ? SEND_ERRORS[errorCode] : undefined;
  if (known) return { code: known[0], reason: `Meta lo aceptó, pero no lo entregó (código ${errorCode}): ${known[1]}` };
  return { code: 'delivery_failed', reason: `Meta lo aceptó, pero informó que no lo entregó${errorCode !== null ? ` (código ${errorCode})` : ''}.` };
}

/** Digits only, E.164 without "+": what the test send accepts from the agency. */
export function normalizeTestRecipient(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const digits = raw.replace(/[\s()+.-]/g, '');
  return /^[1-9]\d{7,14}$/.test(digits) ? digits : null;
}
/** What the log and the page show: country code + last 4. */
export function maskRecipient(digits: string): string {
  return `+${digits.slice(0, 2)}•••••${digits.slice(-4)}`;
}
