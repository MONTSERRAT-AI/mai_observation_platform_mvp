import { randomInt, randomUUID } from 'node:crypto';
import { withTransaction } from '../db/client.js';
import { ciphertextKeyVersion, currentKeyVersion, decrypt, encryptVersioned } from '../crypto.js';
import { readMetaBaseConfiguration, type MetaBaseConfiguration } from '../inboxChannels/meta.js';
import { raiseAlertSafely } from '../alerts/store.js';
import { ENTRY_PATH, isOwnEntryUrl, maiPublicUrl } from '../ops/publicUrl.js';
import { GALLERY_PHONES } from '../saas/testNumberOverride.js';
import { insertConnectionLog, phoneNumberHolder, type ConnectionRow } from '../db/repositories/whatsappConnections.js';
import {
  finishSignupSession, markSignupAttention, type SignupPath, markSignupRegistered, phonesHeldElsewhere, recordRefusedSignup, recordSignupRoute,
  recordSignupUnrouted, reserveSignupAccount, signupEligibility, wabaHeldElsewhere,
} from '../db/repositories/whatsappSignup.js';
import { evaluateScopes, evaluateTokenDebug, runChecksOneToFive } from './checks.js';
import { createConnectionGraph, type ConnectionGraph, type GraphResult } from './graph.js';
import { createSignupGraph, type SignupGraph } from './signupGraph.js';
import { logRun, saveWhatsappConnection } from './whatsapp.js';
import { requestCoexistenceSync } from '../inboxChannels/coexistence.js';

/**
 * saas-ES (PR 2) — THE end of «Conectar WhatsApp». Called once per signup session (single-use, see
 * src/connections/signup.ts), with what Meta's window returned: the one-time code, the account
 * (WABA) and the number the business chose. Docs: docs/saas/saas-es-plan.md §3–§5.
 *
 * THE GUARANTEE: no signup ends with the number able to receive while the app's general webhook
 * (Gallery's n8n) could get its messages. By ORDER, because Meta cannot route and subscribe
 * atomically:
 *
 *   A. Refusals before any write to Meta — Gallery's numbers (by id, hard-coded), a number or an
 *      account another business holds in MAI, a second number while one is pending, a number already
 *      registered by someone else (operator: «requiere atención» + alert), coexistence, a number Meta
 *      has not verified, an account MAI's app already routes elsewhere, no known MAI entry here.
 *   B. Reserve the connection row (token + PIN sealed) — a retry with the same account and number
 *      resumes on THIS row, never a second one (operator, 2026-12-11).
 *   C. Subscribe the app WITH the account override pointing at this environment's native entry
 *      (`override_callback_uri`); Meta documents «subscribe first», so on error 100 it subscribes
 *      plainly and sets the override right after. The number is NOT registered yet: it cannot
 *      receive a message, so this window is harmless.
 *   D. Read the route back from Meta (subscribed_apps + the number's webhook_configuration), up to
 *      3 times. Not confirmed → UNSUBSCRIBE the app from this new account (never Gallery's: refused
 *      in A), «requiere atención», alert (operator, 2026-12-11). Confirmed → MAI records
 *      webhook_route = 'waba_override' (the entry watcher expects exactly that from then on).
 *   E. Register the number with the PIN — the LAST write. Then read the route once more: a route
 *      that changed under us is undone like D.
 *   F. Checks 1–5 (read-only, the 2.4 ones) → `saveWhatsappConnection`, origin 'embedded_signup' →
 *      «comprobada, falta envío». The owner's «¿Te llegó?» test send makes it «lista para enviar».
 *
 * COEXISTENCE (saas-ES PR 3b, docs/saas/saas-es-coexistencia.md §3–§4): the owner chose «Conectar el
 * WhatsApp Business que ya uso». The number is ALREADY LIVE on the phone, so there is no «register
 * last» protection. Accepted only when all four hold (operator, 2026-12-16): the session's path is
 * coexistence, the popup ended with Meta's Business-app event, Meta reads is_on_biz_app=true AND
 * CLOUD_API, and no other app / no other registered number sits on the account. Then:
 *   - the number may be missing from the popup: read from the account (one number, or the one on the app);
 *   - no registeredOnMeta refusal (it is registered by definition), no PIN, NO /register;
 *   - C is the combined subscribe+route call right after the code exchange, WITHOUT the plain-subscribe
 *     fallback (that gap would send live messages to Gallery's n8n). Meta rejects it → stop, undo,
 *     «requiere atención» + alert (operator decision 4);
 *   - the gap (popup FINISH → route confirmed) is measured and logged;
 *   - checks with connection_type='coexistence' (check 3 requires the app), saved as coexistence;
 *   - contacts + history sync requested once, best effort, right after the save (the Worker sweeps
 *     what is left within the 24 h).
 * Choosing «número nuevo» with a number that IS on the app is refused with its own words; choosing
 * the app with a number that is NOT on it follows the new-number rules.
 *
 * Writes to Meta live only in signupGraph.ts (guard test). Nothing here logs a token, the code or
 * the PIN; the connection log gets codes and plain reasons only.
 */

const ROUTE_TRIES = 3;
const ROUTE_WAIT_MS = 2_000;
const CHECK_TRIES = 3;
const CHECK_WAIT_MS = 3_000;
/** Coexistence: how many other numbers of the account are read for condition 4 (more = refused). */
const OTHER_NUMBERS_MAX = 10;
/** Gallery's live numbers: never signed up, whatever MAI's tables say (belt and braces). */
const PROTECTED_PHONES: readonly string[] = GALLERY_PHONES;

const asObject = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);
const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Owner words per outcome code. No Meta value, no id, no «token», «WABA» or «API». */
export const FINISH_COPY: Record<string, string> = {
  checked: 'Listo: tu WhatsApp quedó conectado a MAI. Falta una prueba: envíate un mensaje desde aquí y dinos si te llegó.',
  checked_coexistence: 'Listo: tu WhatsApp Business quedó conectado a MAI y sigue funcionando en tu celular. Falta una prueba: escribe «hola» desde otro celular, porque el tuyo ya es el WhatsApp del negocio.',
  not_configured: 'La conexión automática todavía no está disponible aquí. No se cambió nada en tu WhatsApp.',
  entry_unknown: 'La conexión automática no está lista en este servidor. No se cambió nada en tu WhatsApp; el equipo de MAI ya está avisado.',
  protected_number: 'Ese número ya está conectado a MAI de otra forma. No se cambió nada; escríbele al equipo de MAI.',
  number_taken: 'Ese número ya está conectado en MAI a otro negocio. Un número solo puede ser de un negocio.',
  account_taken: 'Esa cuenta de WhatsApp ya la usa otro negocio en MAI. No se cambió nada; escríbele al equipo de MAI.',
  other_pending: 'Ya empezaste a conectar otro número. Vuelve a conectar ese mismo número, o escríbele al equipo de MAI para cambiarlo.',
  has_connection: 'Este negocio ya tiene un WhatsApp conectado a MAI. Si quieres cambiarlo, escríbele al equipo de MAI.',
  code_rejected: 'Meta no aceptó la conexión (pudo pasar demasiado tiempo). No se cambió nada; vuelve a pulsar «Conectar WhatsApp».',
  staging_blocked: 'Este número no está permitido en este entorno de pruebas. No se llamó a Meta.',
  meta_unreachable: 'Meta no respondió. No se cambió nada en tu WhatsApp; vuelve a intentarlo en unos minutos.',
  permissions_missing: 'En la ventana de Meta faltó dar a MAI los permisos para tu WhatsApp. No se cambió nada; vuelve a intentarlo y acepta todos los permisos.',
  number_not_in_account: 'Meta no devolvió el número que elegiste. No se cambió nada; vuelve a intentarlo.',
  coexistence: 'Ese número está en la app WhatsApp Business de tu celular. Vuelve a empezar y elige «Conectar el WhatsApp Business que ya uso». No se cambió nada.',
  other_platform: 'Tu WhatsApp está conectado a otra plataforma. Desconéctalo de ahí y vuelve a intentarlo.',
  coexistence_not_ready: 'Meta todavía no terminó de conectar tu WhatsApp Business. Espera unos minutos y vuelve a intentarlo; tu WhatsApp sigue funcionando en tu celular como siempre.',
  coexistence_event_missing: 'No recibimos bien la respuesta de Meta. Tu WhatsApp sigue funcionando en tu celular como siempre; vuelve a intentarlo.',
  number_ambiguous: 'Meta no nos dijo cuál de los números de tu cuenta conectaste. Tu WhatsApp sigue funcionando como siempre; el equipo de MAI te ayuda a terminar.',
  route_rejected: 'Meta no aceptó enviar los mensajes de tu WhatsApp a MAI, así que la conexión se detuvo. Tu WhatsApp Business sigue funcionando en tu celular como siempre; el equipo de MAI ya está avisado.',
  number_not_verified: 'Meta todavía no verificó tu número. Termina la verificación con el código que te llegó y vuelve a intentarlo.',
  number_registered: 'Ese número ya está activo en otra plataforma, así que MAI no puede conectarlo solo. No se cambió nada; el equipo de MAI te ayuda a terminar.',
  account_routed_elsewhere: 'Esa cuenta de WhatsApp ya envía sus mensajes a otro lugar. No se cambió nada; el equipo de MAI te ayuda a terminar.',
  route_unconfirmed: 'Meta no confirmó que los mensajes de tu número lleguen a MAI, así que la conexión quedó en pausa. Tu WhatsApp no cambió para tus clientes; el equipo de MAI ya está avisado.',
  register_failed: 'Meta no terminó de activar tu número. La conexión quedó en pausa y el equipo de MAI ya está avisado; puedes volver a intentarlo.',
  checks_failed: 'Tu número quedó activo, pero una revisión final no pasó. El equipo de MAI ya está avisado; puedes volver a intentarlo.',
  failed: 'Algo falló al terminar la conexión. El equipo de MAI ya está avisado; puedes volver a intentarlo.',
};

export type SignupFinishResult =
  | { ok: true; outcome: 'checked'; accountId: string; connectionType: 'api_only' | 'coexistence' }
  | { ok: false; outcome: string; accountId: string | null; error: string; phoneNumberId?: string | null };

export interface FinishSignupInput {
  tenantId: string;
  clientId: string;
  actorUserId: string;
  sessionId: string;
  code: string;
  wabaId: string;
  /** Null only on a coexistence session: Meta's Business-app event may carry only the account. */
  phoneNumberId: string | null;
  /** The path stored on the session at `begin` (the server's truth). Default: new number. */
  path?: SignupPath;
  /** The popup ended with FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING (condition 2 of 4). */
  popupBusinessApp?: boolean;
  /** Browser-measured ms between the popup's FINISH and the call to the server (the gap, part 1). */
  finishToCompleteMs?: number | null;
  fetcher?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: Date;
  /** Test seam for the gap measurement (monotonic ms). */
  clock?: () => number;
}

/** Runs the signup and closes its session (done / failed) whatever happens. */
export async function finishWhatsappSignup(input: FinishSignupInput, env: NodeJS.ProcessEnv = process.env): Promise<SignupFinishResult> {
  let result: SignupFinishResult = { ok: false, outcome: 'failed', accountId: null, error: FINISH_COPY.failed };
  try {
    result = await run(input, env);
    return result;
  } finally {
    await finishSignupSession(input.sessionId, result.ok ? 'done' : 'failed', result.outcome, result.accountId);
  }
}

type Refusal = Extract<SignupFinishResult, { ok: false }>;
function refuse(outcome: string, accountId: string | null = null): Refusal {
  return { ok: false, outcome, accountId, error: FINISH_COPY[outcome] ?? FINISH_COPY.failed };
}

interface RouteReading { readable: boolean; subscribed: boolean; overrideOwn: boolean; numberOk: boolean }

/** Pure: Meta's subscribed_apps for the account → is MAI's app there, and with which override. */
export function readSubscription(body: Record<string, unknown>, appId: string): { subscribed: boolean; override: string | null; others: number } {
  const apps = (Array.isArray(body.data) ? body.data : []).map(asObject);
  const idOf = (a: Record<string, unknown>) => String(asObject(a.whatsapp_business_api_data).id ?? a.id ?? '');
  const mine = apps.find((a) => idOf(a) === appId);
  return { subscribed: !!mine, override: mine ? str(mine.override_callback_uri) : null, others: apps.filter((a) => idOf(a) !== appId).length };
}

/** Pure: the number's webhook_configuration must not send it anywhere but MAI: no number-level
 *  override other than MAI's entry, and the account level (when Meta shows it) is MAI's entry. */
export function numberRouteOk(body: Record<string, unknown>, env: NodeJS.ProcessEnv): boolean {
  const wc = asObject(body.webhook_configuration);
  const phone = wc.phone_number;
  const waba = wc.whatsapp_business_account;
  if (phone !== undefined && phone !== null && phone !== '' && !isOwnEntryUrl(phone, env)) return false;
  if (waba !== undefined && waba !== null && waba !== '' && !isOwnEntryUrl(waba, env)) return false;
  // Meta shows the account level only when set; without it the number must still not carry a foreign override.
  return true;
}

async function readRoute(graph: ConnectionGraph, appId: string, wabaId: string, phoneNumberId: string, callback: string, env: NodeJS.ProcessEnv): Promise<RouteReading> {
  const subs = await graph.get(`${wabaId}/subscribed_apps`);
  const phone = await graph.get(phoneNumberId, { fields: 'webhook_configuration' });
  // Meta may refuse the field for a number it has not registered yet (a Graph error, not an outage):
  // then the account's exact override in subscribed_apps decides. An outage is never a confirmation.
  const phoneRefused = !phone.ok && phone.kind === 'graph';
  if (!subs.ok || (!phone.ok && !phoneRefused)) return { readable: false, subscribed: false, overrideOwn: false, numberOk: false };
  const s = readSubscription(subs.body, appId);
  return { readable: true, subscribed: s.subscribed, overrideOwn: s.override === callback, numberOk: phone.ok ? numberRouteOk(phone.body, env) : true };
}

const confirmed = (r: RouteReading) => r.readable && r.subscribed && r.overrideOwn && r.numberOk;

async function run(input: FinishSignupInput, env: NodeJS.ProcessEnv): Promise<SignupFinishResult> {
  const { tenantId, clientId, actorUserId, wabaId } = input;
  const chosenCoexistence = input.path === 'coexistence';
  let phoneNumberId: string | null = input.phoneNumberId;
  if (!phoneNumberId && !chosenCoexistence) return refuse('number_not_in_account');
  const sleep = input.sleep ?? realSleep;
  const clock = input.clock ?? (() => performance.now());
  const startedAt = clock();
  const config = readMetaBaseConfiguration(env);
  if (!config) return refuse('not_configured');
  const base = maiPublicUrl(env);
  const callback = base ? `${base}${ENTRY_PATH}` : null;
  if (!callback || !isOwnEntryUrl(callback, env)) {
    await alert(input, null, 'entry_unknown');
    return refuse('entry_unknown');
  }

  // ── A. refusals before any write to Meta ─────────────────────────────────────────────────────
  // The number's own refusals. A coexistence popup may not name it: then they run once it is read.
  const numberRefusal = async (id: string): Promise<SignupFinishResult | null> => {
    if (PROTECTED_PHONES.includes(id)) {
      await alert(input, null, 'protected_number');
      return refuse('protected_number');
    }
    if ((await phoneNumberHolder(tenantId, clientId, id)).holder === 'other') return refuse('number_taken');
    return null;
  };
  if (phoneNumberId) {
    const r = await numberRefusal(phoneNumberId);
    if (r) return r;
  }
  if (await wabaHeldElsewhere(tenantId, clientId, wabaId)) return refuse('account_taken');
  const eligibility = await signupEligibility(tenantId, clientId);
  if (eligibility.kind === 'blocked') return refuse('has_connection');
  let resume = null as ConnectionRow | null;
  const resumeRefusal = (id: string): SignupFinishResult | null => {
    if (eligibility.kind !== 'resume') return null;
    if (eligibility.row.waba_id !== wabaId || eligibility.row.external_account_id !== id) return refuse('other_pending', eligibility.row.id);
    resume = eligibility.row;
    return null;
  };
  if (phoneNumberId) {
    const r = resumeRefusal(phoneNumberId);
    if (r) return r;
  }

  // In staging the egress rule is per number: a coexistence popup without the number is blocked here
  // (the WABA id is logged for MAI staff, who read the number id in Meta's WhatsApp Manager).
  const exchange = await createSignupGraph({ config, phoneNumberId: phoneNumberId ?? '', fetcher: input.fetcher }).exchangeCode(input.code);
  if (!exchange.ok) {
    return { ...refuse(exchange.kind === 'blocked' ? 'staging_blocked' : exchange.kind === 'network' ? 'meta_unreachable' : 'code_rejected', resume?.id ?? null), phoneNumberId };
  }
  const exchangedAt = clock();
  const token = exchange.token;
  let graph = createConnectionGraph({ config, token, phoneNumberId: phoneNumberId ?? '', fetcher: input.fetcher });

  const debug = evaluateTokenDebug(await graph.debugToken(), config.appId, input.now ?? new Date());
  if (debug.result.status !== 'ok' || !debug.facts) return refuse(transient(debug.result.code) ?? 'permissions_missing', resume?.id ?? null);
  if (evaluateScopes(debug.facts, wabaId)) return refuse('permissions_missing', resume?.id ?? null);

  const list = await graph.get(`${wabaId}/phone_numbers`, { fields: 'id', limit: '100' });
  if (!list.ok) return refuse(failureOutcome(list), resume?.id ?? null);
  const ids = (Array.isArray(list.body.data) ? list.body.data : []).map((x) => String(asObject(x).id ?? '')).filter(Boolean);
  // A WABA override moves EVERY number of the account: none of them may be Gallery's or another business's.
  if (ids.some((id) => PROTECTED_PHONES.includes(id))) {
    await alert(input, null, 'protected_number');
    return refuse('protected_number');
  }
  if ((await phonesHeldElsewhere(tenantId, clientId, ids)).length) return refuse('account_taken');
  if (!phoneNumberId) {
    const found = await numberOnTheApp(graph, ids);
    if (!found) return refuse(ids.length ? 'number_ambiguous' : 'number_not_in_account', resume?.id ?? null);
    phoneNumberId = found;
    const r = (await numberRefusal(found)) ?? resumeRefusal(found);
    if (r) return r;
    graph = createConnectionGraph({ config, token, phoneNumberId, fetcher: input.fetcher });
  }
  if (!ids.includes(phoneNumberId)) return refuse('number_not_in_account', resume?.id ?? null);
  const number = phoneNumberId;
  const writes = createSignupGraph({ config, phoneNumberId: number, token, fetcher: input.fetcher });
  const resumed = resume;

  // Reads in parallel: a coexistence number is live, every second here is part of the gap.
  const [phone, biz, before] = await Promise.all([
    graph.get(number, { fields: 'id,display_phone_number,verified_name,platform_type,status,code_verification_status' }),
    graph.get(number, { fields: 'is_on_biz_app' }),
    graph.get(`${wabaId}/subscribed_apps`),
  ]);
  if (!phone.ok) return refuse(failureOutcome(phone), resumed?.id ?? null);
  const onBizApp = biz.ok && biz.body.is_on_biz_app === true;
  // The owner chose «número nuevo» but the number lives in the app: refused, nothing written.
  if (onBizApp && !chosenCoexistence) return refuse('coexistence', resumed?.id ?? null);
  const coexistence = onBizApp && chosenCoexistence;
  const label = str(phone.body.verified_name)?.slice(0, 160) ?? 'WhatsApp del negocio';
  let registeredOnMeta = str(phone.body.platform_type) === 'CLOUD_API';
  if (!before.ok) return refuse(failureOutcome(before), resumed?.id ?? null);
  const sub = readSubscription(before.body, config.appId);
  if (sub.override && sub.override !== callback) {
    await alert(input, resumed?.id ?? null, 'account_routed_elsewhere');
    return refuse('account_routed_elsewhere', resumed?.id ?? null);
  }

  if (coexistence) {
    // Condition 2: Meta's window said «Business app». Condition 3: on Meta's cloud (Meta may need a moment).
    if (!input.popupBusinessApp) return refuse('coexistence_event_missing', resumed?.id ?? null);
    for (let i = 1; i < CHECK_TRIES && !registeredOnMeta; i++) {
      await sleep(CHECK_WAIT_MS);
      const again = await graph.get(number, { fields: 'platform_type' });
      registeredOnMeta = again.ok && str(again.body.platform_type) === 'CLOUD_API';
    }
    if (!registeredOnMeta) return refuse('coexistence_not_ready', resumed?.id ?? null);
    // Condition 4: no other app on the account, no other registered number that is not this business's.
    if (sub.others > 0) return refuse('other_platform', resumed?.id ?? null);
    for (const id of ids.filter((x) => x !== number).slice(0, OTHER_NUMBERS_MAX)) {
      const other = await graph.get(id, { fields: 'platform_type' });
      if (!other.ok) return refuse(failureOutcome(other), resumed?.id ?? null);
      if (str(other.body.platform_type) === 'CLOUD_API' && (await phoneNumberHolder(tenantId, clientId, id)).holder !== 'this') {
        return refuse('other_platform', resumed?.id ?? null);
      }
    }
    if (ids.length - 1 > OTHER_NUMBERS_MAX) return refuse('other_platform', resumed?.id ?? null);
  } else {
    // Registered by MAI on an earlier try (or routed by MAI, then interrupted mid-registration).
    const registeredByUs = !!resumed && (resumed.signup_registered_at !== null || resumed.webhook_route === 'waba_override');
    if (registeredOnMeta && !registeredByUs) {
      const row = await withTransaction((db) => recordRefusedSignup(db, {
        tenantId, clientId, actorUserId, existingId: resumed?.id ?? null, wabaId, phoneNumberId: number, appId: config.appId, label,
        issue: 'El número ya estaba registrado en la nube de Meta (otra plataforma o una conexión anterior). MAI no lo registra encima: revisar con el dueño.',
      }));
      if (row) await log(input, row.id, false, 'signup_number_registered', 'El número ya estaba registrado; MAI no escribió nada en Meta.');
      await alert(input, row?.id ?? null, 'number_registered');
      return refuse('number_registered', row?.id ?? null);
    }
    const verification = str(phone.body.code_verification_status);
    if (!registeredOnMeta && verification !== null && verification !== 'VERIFIED') return refuse('number_not_verified', resumed?.id ?? null);
  }

  // ── B. reserve the connection row (resume = the same row) ────────────────────────────────────
  const sealed = encryptVersioned(token);
  const reserved = await withTransaction(async (db) => {
    const client = await db.query('SELECT id FROM clients WHERE tenant_id=$1 AND id=$2 AND is_default=false FOR UPDATE', [tenantId, clientId]);
    if (!client.rows.length) return 'gone' as const;
    const h = await phoneNumberHolder(tenantId, clientId, number, db, true);
    if (h.holder === 'other') return 'number_taken' as const;
    if (h.holder === 'this' && h.row.id !== resumed?.id) return 'has_connection' as const;
    return reserveSignupAccount(db, {
      tenantId, clientId, actorUserId, existingId: resumed?.id ?? null, wabaId, phoneNumberId: number, appId: config.appId,
      tokenSealed: sealed, tokenHint: token.slice(-4), tokenKeyVersion: ciphertextKeyVersion(sealed) ?? currentKeyVersion(),
      pinSealed: coexistence ? null : encryptVersioned(String(randomInt(0, 1_000_000)).padStart(6, '0')), label,
      connectionType: coexistence ? 'coexistence' : 'api_only',
    });
  });
  if (reserved === 'gone') return refuse('failed');
  if (reserved === 'number_taken' || reserved === 'has_connection') return refuse(reserved);
  if (!reserved) return refuse('other_pending', resumed?.id ?? null);
  const row = reserved;
  await log(input, row.id, true, 'signup_started', resumed ? 'Se retomó el alta sobre la misma conexión.' : coexistence
    ? 'Meta confirmó el número de la app WhatsApp Business; empieza el alta en coexistencia.' : 'Meta confirmó el número elegido; empieza el alta.',
    coexistence ? { connectionType: 'coexistence' } : {});

  // ── C + D. subscribe with the route, then read it back ───────────────────────────────────────
  let routed = false;
  const scoped = { ...input, phoneNumberId: number };
  try {
    const combined = await subscribeWithRoute(graph, writes, wabaId, callback, config, sub.subscribed, coexistence);
    await log(input, row.id, combined.ok, 'signup_subscribe_combined', combined.ok
      ? 'Meta aceptó suscribir la app con la ruta a MAI en una sola llamada.'
      : coexistence ? 'Meta rechazó la suscripción con la ruta a MAI; en coexistencia no hay suscripción simple de respaldo.'
        : 'Meta rechazó la llamada combinada; se usó la suscripción simple y la ruta después.',
    { graph: graphCode(combined) });
    if (coexistence && !combined.ok) {
      return await undoRoute(scoped, graph, writes, row, config, 'route_rejected', 'Meta rechazó suscribir la app con la ruta a MAI (coexistencia).');
    }
    for (let i = 0; i < ROUTE_TRIES && !routed; i++) {
      if (i > 0) await sleep(ROUTE_WAIT_MS);
      routed = confirmed(await readRoute(graph, config.appId, wabaId, number, callback, env));
    }
    if (!routed) return await undoRoute(scoped, graph, writes, row, config, 'route_unconfirmed', 'Meta no confirmó que los mensajes de la cuenta lleguen a MAI.');
    await withTransaction((db) => recordSignupRoute(db, row));
    const routedAt = clock();
    // The gap (coexistence: a live number with no route): popup FINISH → server → code exchanged → route confirmed.
    const gap = {
      finishToCompleteMs: input.finishToCompleteMs ?? null,
      completeToExchangeMs: Math.round(exchangedAt - startedAt),
      exchangeToRouteMs: Math.round(routedAt - exchangedAt),
      completeToRouteMs: Math.round(routedAt - startedAt),
    };
    await log(input, row.id, true, 'signup_route_confirmed', 'Meta confirmó que los mensajes de la cuenta llegan a la entrada de MAI.', coexistence ? { gap } : {});

    // ── E. register the number: the last write. Never for coexistence (live on the phone). ─────
    if (!registeredOnMeta && !coexistence) {
      let pin: string;
      try { pin = decrypt(row.registration_pin_encrypted ?? ''); } catch { pin = ''; }
      const reg = /^\d{6}$/.test(pin) ? await writes.registerNumber(number, pin) : null;
      if (!reg?.ok) {
        const again = await graph.get(number, { fields: 'platform_type' });
        if (!(again.ok && str(again.body.platform_type) === 'CLOUD_API')) {
          await withTransaction((db) => markSignupAttention(db, row, 'Meta no registró el número. La cuenta ya llega a MAI; falta registrar el número (reintentar el alta).'));
          await log(input, row.id, false, 'signup_register_failed', 'Meta no registró el número; la ruta a MAI quedó confirmada.', { graph: graphCode(reg) });
          await alert(input, row.id, 'register_failed');
          return refuse('register_failed', row.id);
        }
      }
    }
    await withTransaction((db) => markSignupRegistered(db, row));
    const after = await readRoute(graph, config.appId, wabaId, number, callback, env);
    if (after.readable && !confirmed(after)) {
      return await undoRoute(scoped, graph, writes, row, config, 'route_unconfirmed', 'La ruta a MAI cambió justo después de registrar el número.');
    }
    await log(input, row.id, true, 'signup_registered', coexistence
      ? 'El número sigue en la app WhatsApp Business del celular y sus mensajes llegan a MAI (sin registro: coexistencia).'
      : 'El número quedó registrado y sus mensajes llegan a MAI.');
  } catch (e) {
    // An unexpected failure mid-way: never leave an unconfirmed route behind.
    try {
      if (!routed) await undoRoute(scoped, graph, writes, row, config, 'failed', 'El alta se interrumpió antes de confirmar la ruta.');
      else await withTransaction((db) => markSignupAttention(db, row, 'El alta se interrumpió después de confirmar la ruta a MAI (reintentar el alta).'));
    } catch { /* alerted below */ }
    await alert(input, row.id, 'failed');
    throw e;
  }

  // ── F. the 2.4 checks 1–5, then the one save ─────────────────────────────────────────────────
  const connectionType = coexistence ? 'coexistence' as const : 'api_only' as const;
  const runChecks = () => runChecksOneToFive({ graph, appId: config.appId, wabaId, phoneNumberId: number, subscribe: false, now: input.now, connectionType });
  let checks = await runChecks();
  for (let i = 1; i < CHECK_TRIES && !checks.passed && notYetActive(checks.results); i++) {
    await sleep(CHECK_WAIT_MS);
    checks = await runChecks();
  }
  const runId = randomUUID();
  if (!checks.passed) {
    const failed = checks.results.find((r) => r.status === 'fail');
    await withTransaction(async (db) => {
      await logRun(db, row, runId, checks.results, actorUserId);
      await markSignupAttention(db, row, failed?.reason ?? 'Una comprobación final no pasó.');
    });
    await alert(input, row.id, 'checks_failed', { check: failed?.step ?? null, code: failed?.code ?? null });
    return refuse('checks_failed', row.id);
  }
  const saved = await withTransaction(async (db) => {
    const s = await saveWhatsappConnection({ tenantId, clientId, actorUserId, origin: 'embedded_signup', appId: config.appId, wabaId, phoneNumberId: number, token, facts: checks.facts, connectionType }, db);
    if (s && s !== 'number_taken') await logRun(db, s, runId, checks.results, actorUserId);
    return s;
  });
  if (!saved || saved === 'number_taken') {
    await alert(input, row.id, 'checks_failed', { save: saved ?? 'gone' });
    return refuse('failed', row.id);
  }
  if (coexistence) {
    // Contacts + history: once, within Meta's 24 h. Best effort here; the Worker sweeps what is left.
    try {
      const states = await requestCoexistenceSync({ tenantId, clientId, accountId: saved.id, phoneNumberId: number, graph });
      await log(input, saved.id, true, 'coexistence_sync_requested', 'Se pidió a Meta la lista de contactos y el historial del celular (una sola vez).', states);
    } catch {
      await log(input, saved.id, false, 'coexistence_sync_deferred', 'No se pudo pedir la sincronización ahora; el Worker la pide dentro de las 24 h.');
    }
  }
  return { ok: true, outcome: 'checked', accountId: saved.id, connectionType };
}

/** The account's number that is on the WhatsApp Business app, when Meta's window did not name it:
 *  the only number, or the only one Meta shows on the app. Never a guess between several. */
async function numberOnTheApp(graph: ConnectionGraph, ids: string[]): Promise<string | null> {
  if (ids.length === 1) return ids[0];
  if (!ids.length || ids.length > OTHER_NUMBERS_MAX) return null;
  const onApp: string[] = [];
  for (const id of ids) {
    const r = await graph.get(id, { fields: 'is_on_biz_app' });
    if (r.ok && r.body.is_on_biz_app === true) onApp.push(id);
  }
  return onApp.length === 1 ? onApp[0] : null;
}

/** C: the subscription WITH the override. Meta documents «subscribe the app first»; on error 100
 *  for a not-yet-subscribed app, subscribe plainly (no parameters, graph.ts) and route right after. */
async function subscribeWithRoute(graph: ConnectionGraph, writes: SignupGraph, wabaId: string, callback: string, config: MetaBaseConfiguration, alreadySubscribed: boolean, coexistence: boolean): Promise<GraphResult> {
  const first = await writes.subscribeWithRoute(wabaId, callback, config.webhookVerifyToken);
  // Coexistence: NO plain fallback. A plain subscription without the route would send the live
  // number's messages to the app's general webhook (Gallery's n8n) until the route is set.
  if (first.ok || coexistence || alreadySubscribed || first.kind !== 'graph' || first.code !== 100) return first;
  const plain = await graph.post(`${wabaId}/subscribed_apps`);
  if (plain.ok) await writes.subscribeWithRoute(wabaId, callback, config.webhookVerifyToken);
  return first;
}

/** D (not confirmed): unsubscribe the app from THIS new account, read it back, «requiere atención»,
 *  alert. The token is dropped only when Meta shows the app gone (nothing left for the watcher). */
async function undoRoute(input: FinishSignupInput, graph: ConnectionGraph, writes: SignupGraph, row: ConnectionRow, config: MetaBaseConfiguration, outcome: string, reason: string): Promise<SignupFinishResult> {
  const del = await writes.unsubscribe(input.wabaId);
  const check = await graph.get(`${input.wabaId}/subscribed_apps`);
  const gone = check.ok && !readSubscription(check.body, config.appId).subscribed;
  await withTransaction((db) => recordSignupUnrouted(db, row,
    `${reason} ${gone ? 'MAI desuscribió su app de la cuenta del cliente.' : 'MAI intentó desuscribir su app y Meta no lo confirmó: revisar en Meta.'}`, !gone));
  await log(input, row.id, false, gone ? 'signup_route_undone' : 'signup_route_undo_unconfirmed', reason, { unsubscribed: gone, graph: graphCode(del) });
  await alert(input, row.id, outcome, { unsubscribed: gone });
  return refuse(outcome === 'failed' || outcome === 'route_rejected' ? outcome : 'route_unconfirmed', row.id);
}

function notYetActive(results: { status: string; code: string }[]): boolean {
  const f = results.find((r) => r.status === 'fail');
  return !!f && (f.code === 'number_not_connected' || f.code === 'number_not_cloud_api');
}

function transient(code: string): string | null {
  if (code === 'staging_blocked') return 'staging_blocked';
  if (code === 'meta_unreachable' || code === 'rate_limited') return 'meta_unreachable';
  return null;
}

function failureOutcome(r: GraphResult): string {
  if (r.ok) return 'failed';
  if (r.kind === 'blocked') return 'staging_blocked';
  if (r.kind === 'network') return 'meta_unreachable';
  return 'permissions_missing';
}

const graphCode = (r: GraphResult | null): string | number | null => (!r ? 'not_sent' : r.ok ? 'ok' : r.kind === 'graph' ? r.code ?? r.status : r.kind);

async function log(input: FinishSignupInput, accountId: string, ok: boolean, code: string, reason: string, detail: Record<string, unknown> = {}): Promise<void> {
  await insertConnectionLog({
    tenantId: input.tenantId, clientId: input.clientId, accountId, runId: input.sessionId, source: 'signup', step: null, ok, code, reason, detail, actorUserId: input.actorUserId,
  });
}

async function alert(input: FinishSignupInput, accountId: string | null, outcome: string, detail: Record<string, unknown> = {}): Promise<void> {
  await raiseAlertSafely({
    kind: 'signup_attention', tenantId: input.tenantId, clientId: input.clientId, subjectRef: accountId ?? input.wabaId,
    detail: { outcome, ...detail },
  });
}
