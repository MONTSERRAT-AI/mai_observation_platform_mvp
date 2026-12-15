import type { PoolClient } from 'pg';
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
 * else — production, a missing variable, a typo, local dev — counts as 'production' for the engine
 * guard, so a misconfigured server can only ever be stricter. (src/egress.ts decides the opposite
 * way on purpose: there, unknown means «block outbound traffic».)
 */
export function assistantEnvironment(env: Env = process.env): 'production' | 'staging' {
  const mai = (env.MAI_ENV ?? '').trim().toLowerCase();
  const railway = (env.RAILWAY_ENVIRONMENT_NAME ?? '').trim().toLowerCase();
  return mai === 'staging' && railway !== 'production' ? 'staging' : 'production';
}

/** Comma-separated client ids allowed to use the engine in staging (MAI's test client). */
export const ENGINE_TEST_CLIENTS_VAR = 'MAI_ENGINE_TEST_CLIENT_IDS';

export type EngineAvailability =
  | { available: true; code: 'staging_test_client'; detail: string }
  | { available: false; code: 'engine_not_built' | 'not_test_client'; detail: string };

/**
 * Is there an engine that can answer this client's messages? Until piece 3.4 there is none:
 *  - production: never (no variable can change that — the answer is in the code);
 *  - staging: only for the client ids listed in MAI_ENGINE_TEST_CLIENT_IDS (MAI's test client). Its
 *    messages arrive by the native entry, not through n8n, so no real customer can go unanswered.
 * Piece 3.4 replaces the production branch with the engine's real health.
 */
export function engineAvailability(clientId: string, env: Env = process.env): EngineAvailability {
  if (assistantEnvironment(env) === 'production') {
    return { available: false, code: 'engine_not_built', detail: 'El motor de MAI todavía no existe en producción (llega en la pieza 3.4). Mientras tanto, solo n8n puede responder.' };
  }
  const allowed = (env[ENGINE_TEST_CLIENTS_VAR] ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (!allowed.includes(clientId.toLowerCase())) {
    return { available: false, code: 'not_test_client', detail: 'En staging, MAI solo puede responder por el cliente de prueba de MAI.' };
  }
  return { available: true, code: 'staging_test_client', detail: 'Cliente de prueba de MAI en staging.' };
}

/**
 * saas-3.4a — the ONLY clients whose turns an engine process may take (src/engine/runtime.ts passes
 * this list to every claim and sweep). The same rule as engineAvailability, as a list: production →
 * none (so the Engine service in production takes no turn at all, whatever the table says); staging
 * → MAI_ENGINE_TEST_CLIENT_IDS, lower-cased, uuid-shaped only.
 */
export function engineClientIds(env: Env = process.env): string[] {
  if (assistantEnvironment(env) === 'production') return [];
  return uuidList(env[ENGINE_TEST_CLIENTS_VAR]);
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
 * so a client listed here can never get a live turn — in production that is the only engine work.
 */
export function engineShadowClientIds(env: Env = process.env): string[] {
  return uuidList(env[ENGINE_SHADOW_CLIENTS_VAR]);
}

export type ShadowAvailability =
  | { available: true; code: 'shadow_client' | 'staging_test_client'; detail: string }
  | { available: false; code: 'not_shadow_client'; detail: string };

/**
 * May this client be on «sombra»? Listed in MAI_ENGINE_SHADOW_CLIENT_IDS (any environment), or — in
 * staging only — MAI's test client (MAI_ENGINE_TEST_CLIENT_IDS). «MAI responde» keeps its own,
 * stricter rule (engineAvailability: never in production).
 */
export function shadowAvailability(clientId: string, env: Env = process.env): ShadowAvailability {
  const id = clientId.toLowerCase();
  if (engineShadowClientIds(env).includes(id)) {
    return { available: true, code: 'shadow_client', detail: 'El cliente está en la lista de sombra: MAI redacta sin enviar.' };
  }
  if (engineClientIds(env).includes(id)) {
    return { available: true, code: 'staging_test_client', detail: 'Cliente de prueba de MAI en staging.' };
  }
  return {
    available: false, code: 'not_shadow_client',
    detail: `La sombra solo se permite para los clientes de ${ENGINE_SHADOW_CLIENTS_VAR}${assistantEnvironment(env) === 'staging' ? ' o el cliente de prueba de MAI' : ''}.`,
  };
}
