import { createHash, randomBytes } from 'node:crypto';
import { decrypt, encryptVersioned } from '../crypto.js';
import { readMetaSignupConfiguration } from '../inboxChannels/meta.js';
import { extrasFor, type SignupPathChoice } from './signupMessage.js';
import { cancelSignupSession, consumeSignupSession, insertSignupSession, recordSignupSessionLog, signupEligibility, type SignupSessionLog } from '../db/repositories/whatsappSignup.js';
import { getClientConnection } from '../db/repositories/whatsappConnections.js';
import { finishWhatsappSignup } from './signupFinish.js';
import type { OwnerConnectionDTO } from './types.js';
import { toOwnerDTO, type ConnectionError } from './whatsapp.js';
import { noteStagingBlocked } from './signupStagingNote.js';

/**
 * saas-ES — «Conectar WhatsApp» with Embedded Signup v4: the server half of the owner's button.
 *
 *  - `signupLaunch`: what the browser needs to open Meta's window (app id, signup configuration id,
 *    Graph version, v4 extras). All public values; null unless META_CHANNELS_ENABLED=true and the
 *    signup configuration is complete (readMetaSignupConfiguration) — off by default.
 *  - `beginWhatsappSignup`: one press = one session ROW (whatsapp_signup_sessions), bound to the actor,
 *    the tenant and the client, 15 minutes. The browser gets a state sealed with the server key
 *    (AES-256-GCM) naming that row and a random nonce (only its SHA-256 is stored), so it cannot be
 *    forged, replayed or moved to another business. Offered only when the business has no WhatsApp
 *    connection, or has an unfinished signup to RESUME (same account + number; operator, 2026-12-11).
 *    Gallery keeps today's connection (decision 2): a WA-1 connection blocks the signup.
 *  - `completeWhatsappSignup`: validates, consumes the session ONCE (at most one running signup per
 *    business), then finishes the signup in the safe order of src/connections/signupFinish.ts.
 *  - `cancelWhatsappSignup`: the popup was closed or Meta reported an error. Nothing to undo on Meta.
 *
 * saas-ES PR 3b — two paths, chosen by the owner and stored on the session row at `begin`:
 * `new_number` (today's flow) and `coexistence` («Conectar el WhatsApp Business que ya uso», Meta's
 * `featureType: 'whatsapp_business_app_onboarding'`). The server finishes with the stored path, never
 * with what the popup claims; a mismatch with what Meta reports is refused (signupFinish.ts). Meta's
 * session logging (event, step, error code, session id) and the popup→server gap are kept on the row.
 *
 * Nothing here logs, calls fetch, or touches webhooks or n8n.
 */

export const SIGNUP_SESSION_MS = 15 * 60_000;
const STATE_MAX = 1024;
const ID_RE = /^\d{1,80}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface SignupLaunch {
  appId: string;
  configId: string;
  graphVersion: string;
  extras: ReturnType<typeof extrasFor>;
}

const err = (code: string, error: string): ConnectionError => ({ ok: false, code, error });
const sha256 = (v: string) => createHash('sha256').update(v).digest('hex');

/** Owner-facing words (no token / WABA / API). */
export const SIGNUP_COPY = {
  notAvailable: 'La conexión automática todavía no está disponible. No se cambió nada en tu WhatsApp.',
  hasConnection: 'Este negocio ya tiene un WhatsApp conectado a MAI. Si quieres cambiarlo, escríbele al equipo de MAI.',
  expired: 'Pasó demasiado tiempo desde que abriste la ventana de Meta. Vuelve a pulsar «Conectar WhatsApp».',
  used: 'Esta ventana de Meta ya se usó. Vuelve a pulsar «Conectar WhatsApp».',
  inProgress: 'Ya hay una conexión en curso para este negocio. Espera un minuto y recarga la página.',
  invalid: 'No recibimos bien la respuesta de Meta. No se cambió nada; vuelve a intentarlo.',
} as const;

export function signupLaunch(env: NodeJS.ProcessEnv = process.env, path: SignupPathChoice = 'new_number'): SignupLaunch | null {
  const c = readMetaSignupConfiguration(env);
  return c ? { appId: c.appId, configId: c.configId, graphVersion: c.graphVersion, extras: extrasFor(path) } : null;
}

export const parseSignupPath = (v: unknown): SignupPathChoice | null => (v === 'coexistence' || v === 'new_number' ? v : null);

/** The popup's session-logging fields, as the browser sent them; cleaned again before storing. */
export function parseSignupLog(v: unknown): SignupSessionLog | undefined {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
  const o = v as Record<string, unknown>;
  const str = (x: unknown) => (typeof x === 'string' ? x : null);
  const ms = typeof o.finishToCompleteMs === 'number' && Number.isFinite(o.finishToCompleteMs) ? Math.round(o.finishToCompleteMs) : null;
  return { event: str(o.event), step: str(o.step), errorCode: str(o.errorCode), metaSessionId: str(o.metaSessionId), finishToCompleteMs: ms };
}

/** What the owner's page offers: nothing, a first signup, or finishing an interrupted one. */
export async function signupOffer(tenantId: string, clientId: string, env: NodeJS.ProcessEnv = process.env): Promise<{ launch: SignupLaunch; resume: boolean } | null> {
  const launch = signupLaunch(env);
  if (!launch) return null;
  const e = await signupEligibility(tenantId, clientId);
  return e.kind === 'blocked' ? null : { launch, resume: e.kind === 'resume' };
}

// ── the session state ────────────────────────────────────────────────────────────────────────────

/** `p`: the owner's path (saas-ES 3b), sealed with the rest; absent on older states = new number. */
interface StatePayload { v: 2; t: string; c: string; u: string; s: string; exp: number; n: string; p?: 'c' }
export interface SignupParty { tenantId: string; clientId: string; actorUserId: string }

export function sealSignupState(p: SignupParty & { sessionId: string; nonce: string; expiresAt: Date; path?: SignupPathChoice }): string {
  const payload: StatePayload = {
    v: 2, t: p.tenantId, c: p.clientId, u: p.actorUserId, s: p.sessionId, exp: p.expiresAt.getTime(), n: p.nonce, ...(p.path === 'coexistence' ? { p: 'c' as const } : {}),
  };
  return encryptVersioned(JSON.stringify(payload));
}

/** The session named by a state this server sealed, for this actor + tenant + client, not expired. */
export function openSignupState(state: unknown, p: SignupParty, now: Date = new Date()):
  { kind: 'ok'; sessionId: string; nonceHash: string; path: SignupPathChoice } | { kind: 'expired'; sessionId: string; nonceHash: string; path: SignupPathChoice } | { kind: 'invalid' } {
  if (typeof state !== 'string' || !state || state.length > STATE_MAX) return { kind: 'invalid' };
  let payload: Partial<StatePayload>;
  try { payload = JSON.parse(decrypt(state)) as Partial<StatePayload>; } catch { return { kind: 'invalid' }; }
  if (payload?.v !== 2 || payload.t !== p.tenantId || payload.c !== p.clientId || payload.u !== p.actorUserId || typeof payload.exp !== 'number' ||
    typeof payload.s !== 'string' || !UUID_RE.test(payload.s) || typeof payload.n !== 'string' || payload.n.length < 16) return { kind: 'invalid' };
  const session = { sessionId: payload.s, nonceHash: sha256(payload.n), path: payload.p === 'c' ? 'coexistence' as const : 'new_number' as const };
  return payload.exp <= now.getTime() ? { kind: 'expired', ...session } : { kind: 'ok', ...session };
}

// ── begin / complete / cancel ────────────────────────────────────────────────────────────────────

export type BeginSignupResult = { ok: true; state: string; expiresAt: string; launch: SignupLaunch } | ConnectionError;

export async function beginWhatsappSignup(input: SignupParty & { now?: Date; path?: SignupPathChoice }, env: NodeJS.ProcessEnv = process.env): Promise<BeginSignupResult> {
  const path = input.path ?? 'new_number';
  const launch = signupLaunch(env, path);
  if (!launch) return err('signup_not_enabled', SIGNUP_COPY.notAvailable);
  if ((await signupEligibility(input.tenantId, input.clientId)).kind === 'blocked') return err('has_connection', SIGNUP_COPY.hasConnection);
  const expiresAt = new Date((input.now ?? new Date()).getTime() + SIGNUP_SESSION_MS);
  const nonce = randomBytes(24).toString('base64url');
  const sessionId = await insertSignupSession({ tenantId: input.tenantId, clientId: input.clientId, actorUserId: input.actorUserId, nonceHash: sha256(nonce), expiresAt, path });
  return { ok: true, state: sealSignupState({ ...input, sessionId, nonce, expiresAt, path }), expiresAt: expiresAt.toISOString(), launch };
}

export interface CompleteSignupInput extends SignupParty {
  state: unknown; code: unknown; wabaId: unknown; phoneNumberId: unknown; now?: Date; fetcher?: typeof fetch; sleep?: (ms: number) => Promise<void>;
  /** Meta's session logging + the popup→server gap (saas-ES 3b). Optional; never decides anything. */
  log?: SignupSessionLog;
}
export type CompleteSignupResult = { ok: true; connection: OwnerConnectionDTO } | (ConnectionError & { accountId?: string | null });

export async function completeWhatsappSignup(input: CompleteSignupInput, env: NodeJS.ProcessEnv = process.env): Promise<CompleteSignupResult> {
  if (!signupLaunch(env)) return err('signup_not_enabled', SIGNUP_COPY.notAvailable);
  const s = openSignupState(input.state, input, input.now);
  if (s.kind === 'expired') return err('session_expired', SIGNUP_COPY.expired);
  if (s.kind !== 'ok') return err('invalid_input', SIGNUP_COPY.invalid);
  // The Business-app finish event may carry only the account (Meta's own example): the number is
  // then read from the account. A missing number is accepted ONLY on a coexistence session.
  const phoneGiven = input.phoneNumberId !== null && input.phoneNumberId !== undefined && input.phoneNumberId !== '';
  if (typeof input.code !== 'string' || input.code.length < 1 || input.code.length > 4096 ||
    typeof input.wabaId !== 'string' || !ID_RE.test(input.wabaId) ||
    (phoneGiven && (typeof input.phoneNumberId !== 'string' || !ID_RE.test(input.phoneNumberId) || input.wabaId === input.phoneNumberId))) {
    return err('invalid_input', SIGNUP_COPY.invalid);
  }
  const path = s.path;
  if (!phoneGiven && path !== 'coexistence') return err('invalid_input', SIGNUP_COPY.invalid);
  const phoneNumberId = phoneGiven ? (input.phoneNumberId as string) : null;
  const consumed = await consumeSignupSession({ sessionId: s.sessionId, nonceHash: s.nonceHash, tenantId: input.tenantId, clientId: input.clientId, actorUserId: input.actorUserId });
  if (consumed === 'expired') return err('session_expired', SIGNUP_COPY.expired);
  if (consumed === 'in_progress') return err('in_progress', SIGNUP_COPY.inProgress);
  if (consumed !== 'ok') return err('session_used', SIGNUP_COPY.used);
  await recordSignupSessionLog(s.sessionId, input.log).catch(() => undefined);

  const r = await finishWhatsappSignup({
    tenantId: input.tenantId, clientId: input.clientId, actorUserId: input.actorUserId, sessionId: s.sessionId,
    code: input.code, wabaId: input.wabaId, phoneNumberId, path, popupBusinessApp: input.log?.event === 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING',
    finishToCompleteMs: input.log?.finishToCompleteMs ?? null, fetcher: input.fetcher, sleep: input.sleep, now: input.now,
  }, env);
  if (!r.ok) {
    if (r.outcome === 'staging_blocked') noteStagingBlocked(input.clientId, input.wabaId, r.phoneNumberId ?? phoneNumberId ?? '');
    return { ok: false, code: r.outcome, error: r.error, accountId: r.accountId };
  }
  const row = await getClientConnection(input.tenantId, input.clientId, r.accountId);
  return row ? { ok: true, connection: toOwnerDTO(row) } : err('failed', SIGNUP_COPY.invalid);
}

export async function cancelWhatsappSignup(input: SignupParty & { state: unknown; now?: Date; log?: SignupSessionLog }): Promise<{ ok: true } | ConnectionError> {
  // An expired session is still a fine cancel: nothing was started on Meta's side by MAI.
  const s = openSignupState(input.state, input, input.now);
  if (s.kind === 'invalid') return err('invalid_input', SIGNUP_COPY.invalid);
  await cancelSignupSession({ sessionId: s.sessionId, nonceHash: s.nonceHash, tenantId: input.tenantId, clientId: input.clientId, actorUserId: input.actorUserId, log: input.log });
  return { ok: true };
}
