import { query } from '../db/client.js';
import { listSendableWhatsappAccounts, type SendableAccount } from '../db/repositories/inboxChannels.js';
import { getAssistantMode } from '../assistant/mode.js';
import { getChannelCredentials } from '../inboxChannels/credentials.js';
import { appSecretProof, readMetaBaseConfiguration } from '../inboxChannels/meta.js';
import { engineRecipientAllowed, fetchForWhatsappConnection, isEgressBlockedError, STAGING_BLOCKED_MESSAGE } from '../egress.js';
import { utcToZonedParts } from '../scheduling/timezone.js';
import { logger } from '../logger.js';
import { paceWhatsappSend } from '../connections/sendPace.js';

/**
 * saas-4A-4 — A REMINDER SENT BY MAI STRAIGHT TO META (no n8n in between).
 *
 * THE ROUTE (resolveReminderTransport): the client's switch decides, nothing else.
 *   «mai» + exactly one WhatsApp connection that may send (or one of several carrying the workflow
 *   thread namespace) + this process has the Meta configuration → 'meta'; anything else → 'webhook',
 *   the destination's n8n webhook as today (a Worker without the Meta variables keeps reminders
 *   flowing through n8n instead of failing them).
 *   Back to n8n = everything as before, without touching the trigger.
 *
 * WHAT IS SENT: the very `data.whatsapp.message` n8n receives (buildWhatsappMessage, same template,
 * params, buttons, `to`/`recipient`), with n8n's one transformation applied first — every text
 * parameter written as ISO 8601 becomes «3:30 p.m.» (humanizeMessageTimes; n8n node «Dedupe» of the
 * reminder workflow). MAI sends appointment times with the site's offset, so the wall time is used as
 * is; a UTC (`Z`) value is converted to the SITE's timezone (n8n subtracts 5 h: identical in Bogotá).
 *
 * WHAT AN ANSWER MEANS (classifyReminderResponse), n8n's «Map result» with one deliberate change:
 *   2xx with messages[0].id                       → sent (the wamid)
 *   HTTP 5xx / 429, or code 130429/131000/131016/131048 → retry (MAI's usual schedule)
 *   no answer / cut connection / 2xx without an id → UNCONFIRMED: never retried (Meta may already have
 *     delivered it; one reminder too few beats two) — n8n would retry these
 *   anything else (a Meta refusal)                → failed, with Meta's code
 *
 * STAGING (src/egress.ts): through the WhatsApp-connection door only — the connection's phone id must
 * be in STAGING_META_PHONE_ALLOW — and only to a recipient in STAGING_ENGINE_RECIPIENT_ALLOW (test
 * phones). A refusal there is a definite «not sent», decided before any call.
 */

export const REMINDER_SEND_TIMEOUT_MS = 15_000;
export const TRANSIENT_META_CODES: readonly number[] = [130429, 131000, 131016, 131048];

// ── the time text (n8n parity) ────────────────────────────────────────────────

/** n8n's exact pattern: date, T, hh:mm, optional :ss(.fff), then Z or ±hh:mm. */
const ISO = /^\d{4}-\d{2}-\d{2}T(\d{2}):(\d{2})(?::\d{2}(?:\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

/** «3:30 p.m.» for an ISO 8601 text, the value unchanged otherwise. PURE. */
export function readableTime(value: unknown, timeZone: string): unknown {
  if (typeof value !== 'string') return value;
  const m = value.match(ISO);
  if (!m) return value;
  let h = Number(m[1]);
  let min = m[2];
  if (m[3] === 'Z') {
    const parsed = new Date(value);
    if (Number.isNaN(parsed.getTime())) return value;
    const p = utcToZonedParts(parsed, timeZone);
    h = p.hour;
    min = String(p.minute).padStart(2, '0');
  }
  const suffix = h < 12 ? 'a.m.' : 'p.m.';
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}:${min} ${suffix}`;
}

/** A copy of the Cloud API message with every text parameter of every component made readable. PURE. */
export function humanizeMessageTimes<T extends Record<string, unknown>>(message: T, timeZone: string): T {
  const copy = JSON.parse(JSON.stringify(message)) as T;
  const template = (copy as Record<string, unknown>).template as Record<string, unknown> | undefined;
  const components = template && Array.isArray(template.components) ? (template.components as Record<string, unknown>[]) : [];
  for (const c of components) {
    if (!c || !Array.isArray(c.parameters)) continue;
    for (const p of c.parameters as Record<string, unknown>[]) {
      if (p && p.type === 'text') p.text = readableTime(p.text, timeZone);
    }
  }
  return copy;
}

// ── the route ─────────────────────────────────────────────────────────────────

export type ReminderTransport =
  | { kind: 'meta'; account: SendableAccount }
  | { kind: 'webhook'; reason: 'n8n_answers' | 'mai_without_connection' | 'mai_ambiguous_connection' | 'meta_not_configured' };

export async function resolveReminderTransport(tenantId: string, clientId: string): Promise<ReminderTransport> {
  if ((await getAssistantMode(tenantId, clientId)) !== 'mai') return { kind: 'webhook', reason: 'n8n_answers' };
  // The base Meta configuration (app id/secret, verify token, Graph version), like the engine's sender:
  // the Worker sends on an existing connection and needs nothing from Embedded Signup.
  if (!readMetaBaseConfiguration()) {
    logger.warn({ clientId }, 'reminders: client on «mai» but this process has no Meta configuration; sent through the webhook');
    return { kind: 'webhook', reason: 'meta_not_configured' };
  }
  const accounts = await listSendableWhatsappAccounts(tenantId, clientId);
  if (accounts.length === 1) return { kind: 'meta', account: accounts[0] };
  const threaded = accounts.filter((a) => a.thread_namespace);
  if (threaded.length === 1) return { kind: 'meta', account: threaded[0] };
  if (accounts.length > 1) logger.warn({ clientId, accounts: accounts.length }, 'reminders: several WhatsApp connections and none is the thread one; sent through the webhook');
  return { kind: 'webhook', reason: accounts.length ? 'mai_ambiguous_connection' : 'mai_without_connection' };
}

/** The timezone a delivery's times are read in: its appointment's site, else the client's first site. */
export async function deliveryTimeZone(d: { tenant_id: string; client_id: string; entity_type: string | null; entity_id: string | null }): Promise<string> {
  const r = await query<{ tz: string | null }>(
    `SELECT COALESCE(
        (SELECT s.timezone FROM appointments a JOIN sites s ON s.id = a.site_id AND s.tenant_id = a.tenant_id
          WHERE a.tenant_id = $1 AND a.client_id = $2 AND $3::text = 'appointment' AND a.id = $4::uuid),
        (SELECT s.timezone FROM sites s WHERE s.tenant_id = $1 AND s.client_id = $2 ORDER BY s.created_at LIMIT 1)) AS tz`,
    [d.tenant_id, d.client_id, d.entity_type, d.entity_type === 'appointment' ? d.entity_id : null],
  );
  return r.rows[0]?.tz || 'America/Bogota';
}

// ── the call ──────────────────────────────────────────────────────────────────

export type DirectOutcome =
  | { kind: 'sent'; statusCode: number; externalId: string; excerpt: string | null }
  | { kind: 'retry'; statusCode: number | null; error: string; excerpt: string | null }
  | { kind: 'failed'; statusCode: number | null; error: string; excerpt: string | null }
  | { kind: 'unconfirmed'; statusCode: number | null; error: string; excerpt: string | null };

export const UNCONFIRMED_NO_ANSWER = 'Sin confirmar: Meta no respondió a tiempo o se cortó la conexión. Puede que el recordatorio haya llegado; no se reenvía solo.';
export const UNCONFIRMED_NO_ID = 'Sin confirmar: Meta respondió sin id de mensaje. Puede que el recordatorio haya llegado; no se reenvía solo.';
export const UNCONFIRMED_INTERRUPTED = 'Sin confirmar: el envío directo se interrumpió. Puede que el recordatorio haya llegado; no se reenvía solo.';
const EXCERPT_MAX = 500;

/** What one Graph answer means for a reminder. PURE. */
export function classifyReminderResponse(status: number, bodyText: string): DirectOutcome {
  const excerpt = bodyText ? bodyText.slice(0, EXCERPT_MAX) : null;
  let body: unknown = null;
  try {
    body = bodyText ? JSON.parse(bodyText) : null;
  } catch {
    body = null;
  }
  const b = body && typeof body === 'object' ? (body as Record<string, unknown>) : null;
  const list = b && Array.isArray(b.messages) ? (b.messages as unknown[]) : [];
  const first = list[0] && typeof list[0] === 'object' ? (list[0] as Record<string, unknown>) : null;
  const wamid = first && typeof first.id === 'string' && first.id.length > 0 && first.id.length <= 240 ? first.id : null;
  if (status >= 200 && status < 300) {
    return wamid ? { kind: 'sent', statusCode: status, externalId: wamid, excerpt } : { kind: 'unconfirmed', statusCode: status, error: UNCONFIRMED_NO_ID, excerpt };
  }
  const err = b && b.error && typeof b.error === 'object' ? (b.error as Record<string, unknown>) : null;
  const code = err && err.code !== undefined && err.code !== null ? Number(err.code) : null;
  const what = code !== null && Number.isFinite(code) ? ` (HTTP ${status} · código ${code})` : ` (HTTP ${status})`;
  if (status >= 500 || status === 429 || (code !== null && TRANSIENT_META_CODES.includes(code))) {
    return { kind: 'retry', statusCode: status, error: `Meta no pudo enviarlo ahora; se reintentará${what}.`, excerpt };
  }
  return { kind: 'failed', statusCode: status, error: `Meta rechazó el recordatorio${what}.`, excerpt };
}

/** The recipient of a Cloud API message (`to` or `recipient`), as written. PURE. */
export function messageRecipient(message: Record<string, unknown>): string | null {
  const v = typeof message.to === 'string' && message.to.trim() ? message.to : typeof message.recipient === 'string' ? message.recipient : '';
  return v.trim() || null;
}

/**
 * ONE Graph POST of `message` from `account`. Never throws; never retries (the caller's schedule
 * does, for a `retry` outcome only). `fetcher` is a test seam used only after the egress decision.
 */
export async function sendReminderToMeta(
  input: { tenantId: string; clientId: string; account: SendableAccount; message: Record<string, unknown> },
  opts: { fetcher?: typeof fetch; env?: NodeJS.ProcessEnv } = {},
): Promise<DirectOutcome> {
  const env = opts.env ?? process.env;
  const fail = (error: string): DirectOutcome => ({ kind: 'failed', statusCode: null, error, excerpt: null });
  const [credentials, config] = [await getChannelCredentials(input.tenantId, input.clientId, input.account.id, () => readMetaBaseConfiguration(env)), readMetaBaseConfiguration(env)];
  if (!credentials || !config) return fail('La conexión de WhatsApp ya no está lista para enviar. No se envió.');
  const recipient = messageRecipient(input.message);
  if (!recipient) return fail('El recordatorio no tiene destinatario. No se envió.');
  // Staging: test phones only — decided before any call.
  if (!engineRecipientAllowed(recipient, env)) return fail(STAGING_BLOCKED_MESSAGE);
  const url = new URL(`https://graph.facebook.com/${credentials.graphVersion}/${credentials.phoneNumberId}/messages`);
  url.searchParams.set('appsecret_proof', appSecretProof(config.appSecret, credentials.accessToken));
  await paceWhatsappSend(credentials.phoneNumberId); // saas-ES 3d: under 20 messages per second per number
  let response: Response;
  try {
    response = await fetchForWhatsappConnection(
      url,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${credentials.accessToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(input.message),
        redirect: 'error',
        signal: AbortSignal.timeout(REMINDER_SEND_TIMEOUT_MS),
      },
      credentials.phoneNumberId,
      opts.fetcher,
      env,
    );
  } catch (err) {
    if (isEgressBlockedError(err)) return fail(STAGING_BLOCKED_MESSAGE);
    return { kind: 'unconfirmed', statusCode: null, error: UNCONFIRMED_NO_ANSWER, excerpt: null };
  }
  let text = '';
  try {
    text = await response.text();
  } catch {
    // A body we could not read: for a 2xx that is «no id» (unconfirmed), otherwise the status decides.
  }
  return classifyReminderResponse(response.status, text);
}
