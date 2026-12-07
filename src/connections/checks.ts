import { STAGING_BLOCKED_MESSAGE } from '../egress.js';
import type { ConnectionGraph, GraphFailure, GraphResult } from './graph.js';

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
  1: 'El token es válido, de la app de MAI y de un usuario de sistema',
  2: 'Tiene los dos permisos y cubren esta cuenta de WhatsApp',
  3: 'El número es de esa cuenta y está activo',
  4: 'La app de MAI está suscrita a la cuenta',
  5: 'Prueba de lectura: plantillas',
  6: 'Prueba de envío',
};

export const REQUIRED_SCOPES = ['whatsapp_business_management', 'whatsapp_business_messaging'] as const;
const EXPIRY_WARNING_DAYS = 7;
const asObject = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);
const dateEs = (d: Date) => d.toLocaleDateString('es-CO', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });

/** A Graph failure in plain words (the token never appears: GraphFailure does not carry it). */
export function graphFailureReason(f: GraphFailure, what: string): { code: string; reason: string } {
  if (f.kind === 'blocked') return { code: 'staging_blocked', reason: `${STAGING_BLOCKED_MESSAGE}: este número no está en la lista de staging (STAGING_META_PHONE_ALLOW). No se llamó a Meta.` };
  if (f.kind === 'network') return { code: 'meta_unreachable', reason: `Meta no respondió al ${what}. No se cambió nada; vuelve a intentar en unos minutos.` };
  if (f.code === 190) return { code: 'token_invalid', reason: 'Meta dice que el token no es válido: venció, fue revocado o se copió mal. Genera uno nuevo para el usuario de sistema.' };
  if (f.code === 10 || (f.code !== null && f.code >= 200 && f.code <= 299)) {
    return { code: 'no_permission', reason: `El usuario de sistema no tiene permiso para el ${what}. Revisa que la cuenta esté asignada al usuario de sistema y vuelve a generar el token.` };
  }
  if (f.code === 4 || f.code === 17 || f.code === 32 || f.code === 613 || f.code === 80008) {
    return { code: 'rate_limited', reason: 'Meta pidió esperar (demasiadas consultas). Vuelve a intentar en unos minutos.' };
  }
  if (f.code === 100) return { code: 'not_found', reason: `Meta no encontró lo pedido en el ${what}: revisa que el id esté bien copiado y que la cuenta esté compartida con MAI.` };
  return { code: 'meta_error', reason: `Meta rechazó el ${what} (código ${f.code ?? f.status}). No se cambió nada.` };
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
      return { result: fail(1, 'app_credentials_rejected', 'Meta rechazó las credenciales de la app de MAI (META_APP_ID / META_APP_SECRET en Railway). Revísalas; el token no se probó.'), facts: null };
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
        ? fail(1, 'token_expired', `El token venció el ${dateEs(new Date(at * 1000))}. Genera uno nuevo para el usuario de sistema.`)
        : fail(1, 'token_invalid', 'Meta dice que este token no es válido: fue revocado o se copió mal. Genera uno nuevo para el usuario de sistema.'),
      facts: null,
    };
  }
  const tokenApp = str(d.app_id);
  if (tokenApp !== appId) {
    return { result: fail(1, 'token_other_app', `Este token es de otra app de Meta${tokenApp ? ` (id ${tokenApp})` : ''}, no de la app de MAI (id ${appId}). Genéralo desde la app de MAI.`), facts: null };
  }
  if (d.type !== 'SYSTEM_USER') {
    return { result: fail(1, 'token_not_system_user', 'Este token no es de un usuario de sistema (parece de una persona, y esos caducan pronto). Genéralo en Configuración del negocio → Usuarios del sistema.'), facts: null };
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
    ? 'Token válido de un usuario de sistema de la app de MAI. No caduca.'
    : `Token válido de un usuario de sistema de la app de MAI. Caduca el ${dateEs(expiresAt)}${soon ? ': renuévalo ya' : ''}.`;
  return {
    result: ok(1, soon ? 'token_expiring' : 'token_ok', reason, { expiresAt: expiresAt?.toISOString() ?? null, ...(soon ? { warning: true } : {}) }),
    facts: { expiresAt, scopes, granular },
  };
}

const SCOPE_LABEL: Record<string, string> = {
  whatsapp_business_management: 'whatsapp_business_management (administrar la cuenta)',
  whatsapp_business_messaging: 'whatsapp_business_messaging (enviar mensajes)',
};

/** Check 2, first half: permissions + WABA coverage from debug_token (no extra call). */
export function evaluateScopes(facts: TokenFacts, wabaId: string): CheckResult | null {
  const missing = REQUIRED_SCOPES.filter((s) => !facts.scopes.includes(s));
  if (missing.length) {
    return fail(2, 'missing_permission', `Al token le falta ${missing.map((s) => SCOPE_LABEL[s]).join(' y ')}. Vuelve a generarlo marcando los dos permisos de WhatsApp.`, { missing });
  }
  for (const scope of REQUIRED_SCOPES) {
    // Meta: when a permission applies to every asset, its target ids are omitted.
    const g = facts.granular.find((x) => x.scope === scope);
    if (g?.targetIds && !g.targetIds.includes(wabaId)) {
      return fail(2, 'waba_not_covered', `El permiso ${SCOPE_LABEL[scope]} del token no incluye la cuenta ${wabaId}. Asigna esa cuenta al usuario de sistema y genera el token otra vez.`, { scope });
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
  subscribedNow: boolean;
  sendableTemplates: { name: string; language: string }[];
}

export const QUALITY_LABEL: Record<string, string> = { GREEN: 'verde', YELLOW: 'amarilla', RED: 'roja', UNKNOWN: 'sin calificar' };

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
}): Promise<{ results: CheckResult[]; facts: ConnectionFacts; passed: boolean }> {
  const { graph, appId, wabaId, phoneNumberId } = input;
  const now = input.now ?? new Date();
  const facts: ConnectionFacts = {
    token: null, wabaName: null, displayPhone: null, address: null, verifiedName: null, qualityRating: null,
    platformType: null, numberStatus: null, subscribedNow: false, sendableTemplates: [],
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
      ? fail(2, 'waba_unreadable', `Con este token no se puede abrir la cuenta de WhatsApp ${wabaId}: el id está mal o la cuenta no está compartida con el portafolio de MAI y asignada al usuario de sistema.`)
      : graphFail(2, waba, 'leer la cuenta'));
    return finish();
  }
  facts.wabaName = str(waba.body.name);
  results.push(ok(2, 'permissions_ok', `Tiene los dos permisos y cubren la cuenta${facts.wabaName ? ` «${facts.wabaName}»` : ` ${wabaId}`}.`, { wabaName: facts.wabaName }));

  // 3. number: belongs to the WABA, then its state
  const list = await graph.get(`${wabaId}/phone_numbers`, { fields: 'id', limit: '100' });
  if (!list.ok) {
    results.push(graphFail(3, list, 'leer los números de la cuenta'));
    return finish();
  }
  const ids = (Array.isArray(list.body.data) ? list.body.data : []).map((x) => asObject(x).id);
  if (!ids.includes(phoneNumberId)) {
    results.push(fail(3, 'number_other_waba', `El número ${phoneNumberId} no pertenece a la cuenta de WhatsApp ${wabaId}. Revisa los dos ids en el panel de Meta.`));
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
  if (onBizApp) {
    results.push(fail(3, 'coexistence', 'Este número usa la app WhatsApp Business del celular (coexistencia). Por ahora MAI no conecta números en coexistencia; se podrá cuando MAI sea Tech Provider.', numberDetail));
    return finish();
  }
  if (facts.platformType !== 'CLOUD_API') {
    results.push(fail(3, 'number_not_cloud_api', `El número no está registrado en la API de WhatsApp en la nube (Meta dice: ${facts.platformType ?? 'sin dato'}). Regístralo en la nube antes de conectarlo.`, numberDetail));
    return finish();
  }
  if (facts.numberStatus !== 'CONNECTED') {
    results.push(fail(3, 'number_not_connected', `El número no está activo en Meta (estado: ${facts.numberStatus ?? 'sin dato'}; se necesita CONNECTED).`, numberDetail));
    return finish();
  }
  if (!facts.address) {
    results.push(fail(3, 'number_unreadable', 'Meta no devolvió un número de teléfono válido para este id.', numberDetail));
    return finish();
  }
  const q = facts.qualityRating ? QUALITY_LABEL[facts.qualityRating] ?? facts.qualityRating : 'sin dato';
  results.push(ok(3, facts.qualityRating === 'RED' ? 'number_quality_red' : 'number_ok',
    `${facts.verifiedName ? `«${facts.verifiedName}» ` : ''}${facts.displayPhone} está activo en la API en la nube. Calidad: ${q}.${facts.qualityRating === 'RED' ? ' Ojo: con calidad roja Meta puede limitar los envíos.' : ''}`,
    { ...numberDetail, ...(facts.qualityRating === 'RED' ? { warning: true } : {}) }));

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
    results.push(ok(4, 'subscribed', 'La app de MAI ya estaba suscrita a la cuenta. No se cambió nada.', { overrideCallback: before.override }));
  } else if (!input.subscribe) {
    results.push(fail(4, 'not_subscribed', 'La app de MAI no está suscrita a esta cuenta. Pulsa «Suscribir»: solo suscribe la app, no cambia a dónde llegan los mensajes.', {}, 'subscribe'));
    return finish();
  } else {
    const post = await graph.post(`${wabaId}/subscribed_apps`);
    const after = post.ok ? await subscribed() : null;
    if (!post.ok || !after?.yes) {
      results.push(post.ok ? fail(4, 'subscribe_unconfirmed', 'Meta aceptó la suscripción pero no la muestra todavía. Vuelve a comprobar en un minuto.', {}, 'subscribe') : { ...graphFail(4, post, 'suscribir la app'), action: 'subscribe' });
      return finish();
    }
    facts.subscribedNow = true;
    results.push(ok(4, 'subscribed_now', 'La app de MAI quedó suscrita a la cuenta (sin cambiar a dónde llegan los mensajes).', { subscribedNow: true, overrideCallback: after.override }));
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
  results.push(ok(5, 'read_ok', `Se leyeron ${list5.length} plantillas (${approved} aprobadas).`, { total: list5.length, approved, sendable: facts.sendableTemplates }));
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
    return { outcome: 'unknown', code: 'unknown_outcome', reason: 'Meta respondió sin id de mensaje. Revisa tu teléfono antes de volver a probar.' };
  }
  if (r.kind === 'network') return { outcome: 'unknown', code: 'unknown_outcome', reason: 'No sabemos si Meta envió el mensaje (sin respuesta). Revisa tu teléfono antes de volver a probar.' };
  if (r.kind === 'blocked') return { outcome: 'rejected', ...graphFailureReason(r, 'envío') };
  const known: Record<number, [string, string]> = {
    131047: ['window_closed', 'Ese teléfono no le ha escrito al número en las últimas 24 horas. Usa una plantilla aprobada, o escríbele primero al número y vuelve a probar con texto.'],
    131030: ['recipient_not_allowed', 'Meta solo deja enviar a los teléfonos agregados como destinatarios de prueba de la app. Agrégalo en el panel de Meta o usa otro.'],
    131026: ['undeliverable', 'Meta no puede entregar a ese teléfono (no tiene WhatsApp o no aceptó las condiciones). Prueba con otro.'],
    132001: ['template_missing', 'Esa plantilla no existe en ese idioma. Elige otra de la lista.'],
    131056: ['pair_rate_limited', 'Se enviaron demasiados mensajes a ese teléfono seguidos. Espera unos minutos.'],
    368: ['number_blocked', 'Meta bloqueó temporalmente los envíos de este número por políticas. Revisa la calidad en el panel de Meta.'],
    131031: ['account_locked', 'Meta bloqueó la cuenta de WhatsApp. Revisa el panel de Meta.'],
  };
  if (r.code !== null && known[r.code]) return { outcome: 'rejected', code: known[r.code][0], reason: known[r.code][1] };
  return { outcome: 'rejected', ...graphFailureReason(r, 'envío') };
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
