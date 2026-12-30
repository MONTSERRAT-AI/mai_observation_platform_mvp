import type { ConnectionGraph, GraphResult } from '../connections/graph.js';

/**
 * saas-ES PR 3a: coexistence (a WhatsApp Business app number connected to MAI). This module covers
 * the two things outside the webhook receiver:
 *  - whether the app's general webhook subscription carries the three coexistence fields;
 *  - the one-time contacts and history sync request.
 * Docs: docs/saas/saas-es-coexistencia.md §1.2–§1.3.
 *
 * The app's general callback URL is NEVER read as a requirement and never changed. It is Gallery's
 * n8n, and it stays that way. The three fields follow the account-level override that the signup sets,
 * so the events reach MAI's entry. Meta's override page lists them among the fields that follow it,
 * and `account_update` is not one of them. That is why `account_update` is not required here:
 * disconnection is detected by the connection health checks instead.
 */

/** The app-level webhook fields coexistence needs; Santiago adds them on the operator's signal. */
export const COEXISTENCE_APP_FIELDS = ['history', 'smb_app_state_sync', 'smb_message_echoes'] as const;

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

/** Pure: GET /{app}/subscriptions → which coexistence fields the active WhatsApp subscription lacks.
 *  The callback URL is deliberately not looked at. */
export function coexistenceFieldsMissing(body: Record<string, unknown>): string[] {
  const sub = (Array.isArray(body.data) ? body.data : []).map(obj).find((s) => s.object === 'whatsapp_business_account');
  if (!sub || sub.active !== true) return [...COEXISTENCE_APP_FIELDS];
  const fields = new Set((Array.isArray(sub.fields) ? sub.fields : []).map((f) => (typeof f === 'string' ? f : String(obj(f).name ?? ''))));
  return COEXISTENCE_APP_FIELDS.filter((f) => !fields.has(f));
}

/** Meta's answers to a sync request (error-codes page and the coexistence page, checked 2026-12-16). */
const ALREADY_REQUESTED = 2593107; // the sync API was already called the allowed number of times
const WINDOW_ENDED = 2593108; // more than 24 hours after the signup
const GENERIC_UNKNOWN = 135000; // Meta's generic error; counted as done, unconfirmed (operator decision 3)

export type SyncState = 'requested' | 'unconfirmed' | 'expired' | 'error' | 'unknown';

/** Pure: one sync request's Graph result → the state it leaves, and the code the team sees. */
export function syncOutcome(r: GraphResult): { state: SyncState; code: number | null; requestId: string | null } {
  if (r.ok) {
    const id = typeof r.body.request_id === 'string' && r.body.request_id ? r.body.request_id.slice(0, 240) : null;
    // A 200 without a request id is not a confirmation: Meta may or may not have accepted it.
    return id ? { state: 'requested', code: null, requestId: id } : { state: 'unknown', code: null, requestId: null };
  }
  if (r.kind !== 'graph') return { state: 'unknown', code: null, requestId: null };
  if (r.code === ALREADY_REQUESTED) return { state: 'requested', code: r.code, requestId: null };
  if (r.code === GENERIC_UNKNOWN) return { state: 'unconfirmed', code: r.code, requestId: null };
  if (r.code === WINDOW_ENDED) return { state: 'expired', code: r.code, requestId: null };
  return { state: 'error', code: r.code ?? r.status, requestId: null };
}

/** For the MAI team only (the coexistence row's `issue`); never shown to the owner as is. */
const TEAM_ISSUE: Record<Exclude<SyncState, 'requested'>, string> = {
  unconfirmed: 'Meta respondió 135000 (error genérico) a una solicitud de sincronización. Se toma como hecha sin confirmar; no se repite.',
  expired: 'La ventana de 24 horas para pedir la sincronización terminó (Meta 2593108). Para importar, el negocio debe desconectarse y repetir el alta.',
  error: 'Meta rechazó una solicitud de sincronización. No se repite (Meta la permite una sola vez); revisar el código guardado.',
  unknown: 'No se pudo confirmar una solicitud de sincronización (sin respuesta clara de Meta). No se repite: Meta puede haberla aceptado.',
};

const SYNC_TYPES = [['smb_app_state_sync', 'contacts'], ['history', 'history']] as const;
const DAY_MS = 86_400_000;

export interface CoexistenceSyncInput {
  tenantId: string;
  clientId: string;
  accountId: string;
  phoneNumberId: string;
  graph: Pick<ConnectionGraph, 'post'>;
}

/**
 * Meta allows each sync request ONCE, within 24 hours of the signup. Rules:
 *  - each request is claimed atomically (concurrent callers send it at most once);
 *  - contacts and history are independent: one failing never blocks the other;
 *  - a request is never repeated: an unclear answer becomes 'unknown', never a second call;
 *  - past the window, nothing is sent and both become 'expired'.
 * Returns the state of each request after this call.
 */
export async function requestCoexistenceSync(input: CoexistenceSyncInput): Promise<{ contacts: string; history: string }> {
  const { query } = await import('../db/client.js');
  const key = [input.accountId, input.tenantId, input.clientId];
  await query(`INSERT INTO inbox_channel_coexistence(account_id,tenant_id,client_id) VALUES($1,$2,$3) ON CONFLICT(account_id) DO NOTHING`, key);
  await query(
    `UPDATE inbox_channel_coexistence SET
       contacts_state = CASE WHEN contacts_state = 'not_requested' THEN 'expired' ELSE contacts_state END,
       history_state = CASE WHEN history_state = 'not_requested' THEN 'expired' ELSE history_state END,
       issue = $4, updated_at = now()
     WHERE account_id=$1 AND tenant_id=$2 AND client_id=$3 AND authorized_at <= now() - make_interval(secs => $5)
       AND (contacts_state = 'not_requested' OR history_state = 'not_requested')`,
    [...key, TEAM_ISSUE.expired, DAY_MS / 1000],
  );
  for (const [type, column] of SYNC_TYPES) {
    const claimed = await query(
      `UPDATE inbox_channel_coexistence SET ${column}_state = 'requesting', ${column}_requested_at = now(), updated_at = now()
        WHERE account_id=$1 AND tenant_id=$2 AND client_id=$3 AND ${column}_state = 'not_requested'
          AND authorized_at > now() - make_interval(secs => $4)
        RETURNING account_id`,
      [...key, DAY_MS / 1000],
    );
    if (!claimed.rowCount) continue;
    let r: GraphResult;
    try {
      r = await input.graph.post(`${input.phoneNumberId}/smb_app_data`, { messaging_product: 'whatsapp', sync_type: type });
    } catch {
      r = { ok: false, kind: 'network' };
    }
    const out = syncOutcome(r);
    await query(
      `UPDATE inbox_channel_coexistence SET
         ${column}_state = CASE WHEN ${column}_state = 'requesting' THEN $2 ELSE ${column}_state END,
         ${column}_request_id = COALESCE($3, ${column}_request_id), ${column}_error_code = $4,
         issue = COALESCE($5, issue), updated_at = now()
       WHERE account_id = $1`,
      [input.accountId, out.state, out.requestId, out.code, out.state === 'requested' ? null : TEAM_ISSUE[out.state]],
    );
  }
  const now = (await query<{ contacts_state: string; history_state: string }>(
    `SELECT contacts_state, history_state FROM inbox_channel_coexistence WHERE account_id = $1`, [input.accountId],
  )).rows[0];
  return { contacts: now?.contacts_state ?? 'not_requested', history: now?.history_state ?? 'not_requested' };
}
