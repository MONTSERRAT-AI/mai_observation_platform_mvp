import { randomBytes } from 'node:crypto';
import { query } from '../db/client.js';
import { decrypt, encryptVersioned } from '../crypto.js';
import { readMetaSignupConfiguration } from '../inboxChannels/meta.js';
import { SIGNUP_EXTRAS_V4 } from './signupMessage.js';
import type { ConnectionError } from './whatsapp.js';

/**
 * saas-ES (PR 1) — «Conectar WhatsApp» with Embedded Signup v4: the server half of the owner's button.
 *
 *  - `signupLaunch`: what the browser needs to open Meta's window (app id, signup configuration id,
 *    Graph version, v4 extras). All public values; null unless META_CHANNELS_ENABLED=true and the
 *    signup configuration is complete (readMetaSignupConfiguration) — off by default.
 *  - `beginWhatsappSignup`: a session for ONE attempt, bound to the actor, the tenant and the client,
 *    15 minutes. The state is sealed with the server key (AES-256-GCM), so it cannot be forged or
 *    moved to another business. A business that already has a WhatsApp connection (2.4 manual, an
 *    earlier signup, the old Inbox wizard, or today's WA-1 template connection — Gallery) gets no
 *    session: one connection per business, and Gallery keeps today's connection (decision 2).
 *  - `completeWhatsappSignup`: PR 1 only VALIDATES (shape + state) and answers «todavía no
 *    disponible». It never calls Meta, never exchanges the code and stores nothing. The archived
 *    completion (69acdd6^) subscribed the app WITHOUT routing the number to MAI, which would hand a
 *    new number to the app's general webhook (Gallery's n8n). PR 2 finishes the signup in the
 *    safe order of docs/saas/saas-es-plan.md and makes the session single-use.
 *  - `cancelWhatsappSignup`: the popup was closed or Meta reported an error. Nothing to undo.
 *
 * Nothing here logs, calls fetch, or touches webhooks, subscriptions or n8n.
 */

export const SIGNUP_SESSION_MS = 15 * 60_000;
const STATE_MAX = 1024;
const ID_RE = /^\d{1,80}$/;

export interface SignupLaunch {
  appId: string;
  configId: string;
  graphVersion: string;
  extras: typeof SIGNUP_EXTRAS_V4;
}

const err = (code: string, error: string): ConnectionError => ({ ok: false, code, error });

/** Owner-facing words (no token / WABA / API). */
export const SIGNUP_COPY = {
  notAvailable: 'La conexión automática todavía no está disponible. No se cambió nada en tu WhatsApp.',
  hasConnection: 'Este negocio ya tiene un WhatsApp conectado a MAI. Si quieres cambiarlo, escríbele al equipo de MAI.',
  expired: 'Pasó demasiado tiempo desde que abriste la ventana de Meta. Vuelve a pulsar «Conectar WhatsApp».',
  invalid: 'No recibimos bien la respuesta de Meta. No se cambió nada; vuelve a intentarlo.',
  finishPending: 'Meta confirmó tu número. Terminar la conexión desde aquí llega muy pronto; no se cambió nada en tu WhatsApp.',
} as const;

export function signupLaunch(env: NodeJS.ProcessEnv = process.env): SignupLaunch | null {
  const c = readMetaSignupConfiguration(env);
  return c ? { appId: c.appId, configId: c.configId, graphVersion: c.graphVersion, extras: SIGNUP_EXTRAS_V4 } : null;
}

/** True when the business already has a WhatsApp connection of any kind, so no signup is offered. */
export async function hasWhatsappConnection(tenantId: string, clientId: string): Promise<boolean> {
  const r = await query<{ taken: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM inbox_channel_accounts
        WHERE tenant_id=$1 AND client_id=$2 AND kind='whatsapp' AND NOT (origin IS NOT NULL AND state='disconnected')
     ) OR EXISTS (
       SELECT 1 FROM whatsapp_meta_connections WHERE tenant_id=$1 AND client_id=$2
     ) AS taken`, [tenantId, clientId]);
  return r.rows[0]?.taken === true;
}

// ── the session state ────────────────────────────────────────────────────────────────────────────

interface StatePayload { v: 1; t: string; c: string; u: string; exp: number; n: string }
export interface SignupParty { tenantId: string; clientId: string; actorUserId: string }

export function sealSignupState(p: SignupParty, now: Date = new Date()): { state: string; expiresAt: Date } {
  const expiresAt = new Date(now.getTime() + SIGNUP_SESSION_MS);
  const payload: StatePayload = { v: 1, t: p.tenantId, c: p.clientId, u: p.actorUserId, exp: expiresAt.getTime(), n: randomBytes(16).toString('base64url') };
  return { state: encryptVersioned(JSON.stringify(payload)), expiresAt };
}

/** 'ok' only for a state this server sealed, for this actor + tenant + client, not expired. */
export function openSignupState(state: unknown, p: SignupParty, now: Date = new Date()): 'ok' | 'expired' | 'invalid' {
  if (typeof state !== 'string' || !state || state.length > STATE_MAX) return 'invalid';
  let payload: Partial<StatePayload>;
  try { payload = JSON.parse(decrypt(state)) as Partial<StatePayload>; } catch { return 'invalid'; }
  if (payload?.v !== 1 || payload.t !== p.tenantId || payload.c !== p.clientId || payload.u !== p.actorUserId || typeof payload.exp !== 'number') return 'invalid';
  return payload.exp <= now.getTime() ? 'expired' : 'ok';
}

// ── begin / complete / cancel ────────────────────────────────────────────────────────────────────

export type BeginSignupResult = { ok: true; state: string; expiresAt: string; launch: SignupLaunch } | ConnectionError;

export async function beginWhatsappSignup(input: SignupParty & { now?: Date }, env: NodeJS.ProcessEnv = process.env): Promise<BeginSignupResult> {
  const launch = signupLaunch(env);
  if (!launch) return err('signup_not_enabled', SIGNUP_COPY.notAvailable);
  if (await hasWhatsappConnection(input.tenantId, input.clientId)) return err('has_connection', SIGNUP_COPY.hasConnection);
  const { state, expiresAt } = sealSignupState(input, input.now);
  return { ok: true, state, expiresAt: expiresAt.toISOString(), launch };
}

export interface CompleteSignupInput extends SignupParty {
  state: unknown; code: unknown; wabaId: unknown; phoneNumberId: unknown; now?: Date;
}

/** PR 1: validates and stops. No call to Meta, nothing stored (see the module comment). */
export async function completeWhatsappSignup(input: CompleteSignupInput, env: NodeJS.ProcessEnv = process.env): Promise<ConnectionError> {
  if (!signupLaunch(env)) return err('signup_not_enabled', SIGNUP_COPY.notAvailable);
  const s = openSignupState(input.state, input, input.now);
  if (s === 'expired') return err('session_expired', SIGNUP_COPY.expired);
  if (s !== 'ok') return err('invalid_input', SIGNUP_COPY.invalid);
  if (typeof input.code !== 'string' || input.code.length < 1 || input.code.length > 4096 ||
    typeof input.wabaId !== 'string' || !ID_RE.test(input.wabaId) ||
    typeof input.phoneNumberId !== 'string' || !ID_RE.test(input.phoneNumberId) || input.wabaId === input.phoneNumberId) {
    return err('invalid_input', SIGNUP_COPY.invalid);
  }
  return err('finish_not_available', SIGNUP_COPY.finishPending);
}

export async function cancelWhatsappSignup(input: SignupParty & { state: unknown; now?: Date }): Promise<{ ok: true } | ConnectionError> {
  // An expired session is still a fine cancel: nothing was started on Meta's side by MAI.
  return openSignupState(input.state, input, input.now) === 'invalid' ? err('invalid_input', SIGNUP_COPY.invalid) : { ok: true };
}
