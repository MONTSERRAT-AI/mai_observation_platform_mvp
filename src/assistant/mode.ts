import type { PoolClient } from 'pg';
import { isStagingEnv } from '../egress.js';
import { query } from '../db/client.js';

/**
 * saas-2.6 — WHO ANSWERS a client's WhatsApp (design saas-1 §15). One switch per client:
 *   - 'n8n'    today's behavior and the default (a client without a settings row is on n8n);
 *   - 'shadow' n8n answers, MAI drafts without sending (saas-S; allowed per shadowAvailability);
 *   - 'mai'    the engine answers (piece 3.4); while messages still arrive through n8n, n8n becomes
 *              a silent relay (src/assistant/bridge.ts).
 *
 * `getAssistantMode` is THE reader of the stored value. Today only the n8n bridge reads it. Piece 4A
 * makes the human replies (web/lib/sendActions.ts, piece 4.2) and the reminders
 * (src/outbound/dispatch.ts, piece 4.3) read it here too; they are deliberately unchanged now.
 *
 * Changing it: src/assistant/switch.ts only (guard rails + audit).
 */

export const ASSISTANT_MODES = ['n8n', 'shadow', 'mai'] as const;
export type AssistantMode = (typeof ASSISTANT_MODES)[number];
export const DEFAULT_ASSISTANT_MODE: AssistantMode = 'n8n';

export function isAssistantMode(v: unknown): v is AssistantMode {
  return typeof v === 'string' && (ASSISTANT_MODES as readonly string[]).includes(v);
}

type Runner = Pick<PoolClient, 'query'>;

export interface AssistantSettingsRow {
  tenant_id: string;
  client_id: string;
  mode: AssistantMode;
  updated_by: string | null;
  updated_at: Date;
}

export async function getAssistantSettings(tenantId: string, clientId: string, db?: Runner, lock = false): Promise<AssistantSettingsRow | null> {
  const sql = `SELECT tenant_id, client_id, mode, updated_by, updated_at FROM client_assistant_settings
                WHERE tenant_id = $1 AND client_id = $2${lock ? ' FOR UPDATE' : ''}`;
  const r = db ? await db.query<AssistantSettingsRow>(sql, [tenantId, clientId]) : await query<AssistantSettingsRow>(sql, [tenantId, clientId]);
  return r.rows[0] ?? null;
}

/** The stored switch of a client. No row → 'n8n'. Tenant-scoped: another tenant's client → 'n8n'. */
export async function getAssistantMode(tenantId: string, clientId: string, db?: Runner): Promise<AssistantMode> {
  return (await getAssistantSettings(tenantId, clientId, db))?.mode ?? DEFAULT_ASSISTANT_MODE;
}

// ── where this server runs, for the engine guard ────────────────────────────────────────────────

type Env = NodeJS.ProcessEnv | Record<string, string | undefined>;

/**
 * 'staging' only when MAI_ENV says exactly «staging» and Railway does not say «production». Anything
 * else is labelled production for the audit. Live work additionally requires productionEngine().
 */
export function assistantEnvironment(env: Env = process.env): 'production' | 'staging' {
  const mai = (env.MAI_ENV ?? '').trim().toLowerCase();
  const railway = (env.RAILWAY_ENVIRONMENT_NAME ?? '').trim().toLowerCase();
  return mai === 'staging' && railway !== 'production' ? 'staging' : 'production';
}

/** Comma-separated client ids allowed to use the engine in staging (MAI's test client). */
export const ENGINE_TEST_CLIENTS_VAR = 'MAI_ENGINE_TEST_CLIENT_IDS';

/** A missing, misspelled or contradictory environment must not unlock real businesses. */
function productionEngine(env: Env): boolean {
  return env.RAILWAY_ENVIRONMENT_NAME?.trim().toLowerCase() === 'production' && !isStagingEnv(env);
}

export type EngineAvailability =
  | { available: true; code: 'staging_test_client' | 'live_client'; detail: string }
  | { available: false; code: 'not_live_client' | 'not_test_client'; detail: string };

/** Eligibility only. The per-business switch and its WhatsApp checks still control activation. */
export function engineAvailability(clientId: string, env: Env = process.env): EngineAvailability {
  if (assistantEnvironment(env) === 'production') {
    if (productionEngine(env) && UUID_RE.test(clientId.toLowerCase())) {
      return { available: true, code: 'live_client', detail: 'El motor está disponible para este negocio en producción.' };
    }
    return { available: false, code: 'not_live_client', detail: 'No se pudo verificar el entorno de producción o el negocio.' };
  }
  if (!engineTestClientIds(env).includes(clientId.toLowerCase())) {
    return { available: false, code: 'not_test_client', detail: 'En staging, MAI solo puede responder por el cliente de prueba.' };
  }
  return { available: true, code: 'staging_test_client', detail: 'Cliente de prueba de MAI en staging.' };
}

export function engineTestClientIds(env: Env = process.env): string[] {
  return assistantEnvironment(env) === 'staging' ? uuidList(env[ENGINE_TEST_CLIENTS_VAR]) : [];
}

/** One predicate for the switch, the bridge and live turns. Never use another tenant's connection. */
const META_ACCOUNT = "a.kind='whatsapp' AND a.transport='meta' AND a.origin IS NOT NULL";
const READY = "(a.state='connected' OR (a.state='verification_pending' AND a.send_verified_at IS NOT NULL))";

export async function whatsappReadiness(tenantId: string, clientId: string, db?: Runner) {
  const sql = `SELECT count(*) > 0 AS configured, COALESCE(bool_or(${READY}), false) AS ready
                 FROM inbox_channel_accounts a
                WHERE a.tenant_id=$1 AND a.client_id=$2 AND ${META_ACCOUNT}`;
  type Status = { configured: boolean; ready: boolean };
  const args = [tenantId, clientId];
  return (db ? await db.query<Status>(sql, args) : await query<Status>(sql, args)).rows[0];
}

/** Also protect stored modes if a production connection becomes unavailable. */
export async function liveEngineAvailable(tenantId: string, clientId: string, env: Env = process.env, db?: Runner): Promise<boolean> {
  if (!engineAvailability(clientId, env).available) return false;
  return assistantEnvironment(env) === 'staging' || (await whatsappReadiness(tenantId, clientId, db)).ready;
}

/**
 * Refresh on each pass. Include unfinished live work after rollback so the queue can close it
 * through the existing switch/ownership checks instead of leaving a stale job for reactivation.
 * Staging never discovers clients from a copy of the production database.
 */
export async function engineClientIds(env: Env = process.env): Promise<string[]> {
  if (!productionEngine(env)) return engineTestClientIds(env);
  const r = await query<{ client_id: string }>(
    `SELECT s.client_id FROM client_assistant_settings s
      JOIN clients c ON c.tenant_id=s.tenant_id AND c.id=s.client_id AND NOT c.is_default
      WHERE s.mode='mai' AND EXISTS (
        SELECT 1 FROM inbox_channel_accounts a
         WHERE a.tenant_id=s.tenant_id AND a.client_id=s.client_id AND ${META_ACCOUNT} AND ${READY})
      UNION
      SELECT t.client_id FROM agent_turns t
       WHERE t.kind='live' AND t.status IN ('waiting','running','sending')`);
  return r.rows.map((row) => row.client_id);
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
function uuidList(raw: string | undefined): string[] {
  return (raw ?? '').split(',').map((s) => s.trim().toLowerCase()).filter((s) => UUID_RE.test(s));
}

// ── shadow (saas-S) ─────────────────────────────────────────────────────────────────────────────

/**
 * saas-S — comma-separated client ids allowed on «sombra», in production AND staging. Shadow never
 * sends and never writes (src/engine/runtime.ts, src/engine/tools.ts): n8n keeps answering.
 */
export const ENGINE_SHADOW_CLIENTS_VAR = 'MAI_ENGINE_SHADOW_CLIENT_IDS';

/**
 * The clients whose SHADOW turns an engine process may take, on top of engineClientIds() (which may
 * take every kind). The claim restricts these to kind 'shadow' + output 'draft' (src/engine/queue.ts),
 * so a client listed here can never get a live turn from this list.
 */
export function engineShadowClientIds(env: Env = process.env): string[] {
  return uuidList(env[ENGINE_SHADOW_CLIENTS_VAR]);
}

export type ShadowAvailability =
  | { available: true; code: 'shadow_client' | 'staging_test_client'; detail: string }
  | { available: false; code: 'not_shadow_client'; detail: string };

/**
 * May this client be on «sombra»? Listed in MAI_ENGINE_SHADOW_CLIENT_IDS (any environment), or — in
 * staging only — MAI's test client (MAI_ENGINE_TEST_CLIENT_IDS). Independent of live eligibility.
 */
export function shadowAvailability(clientId: string, env: Env = process.env): ShadowAvailability {
  const id = clientId.toLowerCase();
  if (engineShadowClientIds(env).includes(id)) {
    return { available: true, code: 'shadow_client', detail: 'El cliente está en la lista de sombra: MAI redacta sin enviar.' };
  }
  if (engineTestClientIds(env).includes(id)) {
    return { available: true, code: 'staging_test_client', detail: 'Cliente de prueba de MAI en staging.' };
  }
  return {
    available: false, code: 'not_shadow_client',
    detail: `La sombra solo se permite para los clientes de ${ENGINE_SHADOW_CLIENTS_VAR}${assistantEnvironment(env) === 'staging' ? ' o el cliente de prueba de MAI' : ''}.`,
  };
}
