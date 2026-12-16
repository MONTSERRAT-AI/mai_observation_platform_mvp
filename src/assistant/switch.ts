import type { PoolClient } from 'pg';
import { pool, query, withTransaction } from '../db/client.js';
import type { ConnectionRow } from '../db/repositories/whatsappConnections.js';
import { connectionStatus } from '../connections/whatsapp.js';
import {
  ASSISTANT_MODES, assistantEnvironment, engineAvailability, getAssistantSettings, isAssistantMode, shadowAvailability, type AssistantMode,
} from './mode.js';
import {
  ASSISTANT_MODE_LABEL, ASSISTANT_MODE_SUMMARY, assistantModeConsequence, NO_N8N_MODE_LABEL, NO_N8N_MODE_SUMMARY, noN8nModeConsequence,
  type AnsweredBy, type AssistantAuditEntry, type AssistantSwitchView, type PrerequisiteCheck,
} from './types.js';
import { countWorkflowsForClient } from '../db/repositories/clients.js';

/**
 * saas-2.6 — THE way to change who answers a client's WhatsApp. Server-side guard rails (the UI only
 * mirrors them):
 *   - back to 'n8n': always allowed, no prerequisite (rollback must never be blocked);
 *   - 'shadow' (saas-S): the client must be on the shadow list (src/assistant/mode.ts
 *     shadowAvailability — production: MAI_ENGINE_SHADOW_CLIENT_IDS only). No connection needed:
 *     shadow never sends;
 *   - 'mai': needs a connection «lista para enviar» or «conectada» AND the engine available for the
 *     client (src/assistant/mode.ts: production → MAI_ENGINE_LIVE_CLIENT_IDS; staging → MAI's test client).
 * Every attempt that would change the mode is audited — applied or refused, with each check's result.
 * Setting the mode it already has changes nothing and writes nothing.
 */

type Env = NodeJS.ProcessEnv | Record<string, string | undefined>;
type Runner = Pick<PoolClient, 'query'>;

const MAX_REASON = 500;

/** The manual (2.4) connections of the client — the same set the connection page lists. */
async function clientConnections(db: Runner, tenantId: string, clientId: string): Promise<Pick<ConnectionRow, 'state' | 'send_verified_at'>[]> {
  return (await db.query<Pick<ConnectionRow, 'state' | 'send_verified_at'>>(
    `SELECT state, send_verified_at FROM inbox_channel_accounts
      WHERE tenant_id=$1 AND client_id=$2 AND kind='whatsapp' AND transport='meta' AND origin IS NOT NULL`,
    [tenantId, clientId])).rows;
}

export async function evaluatePrerequisites(
  tenantId: string, clientId: string, to: AssistantMode, env: Env = process.env, db: Runner = pool,
): Promise<PrerequisiteCheck[]> {
  if (to === 'n8n') return [];
  if (to === 'shadow') {
    // saas-S: shadow never sends, so it needs no WhatsApp connection (Gallery's messages arrive by
    // n8n); it needs the client on the shadow list (production: MAI_ENGINE_SHADOW_CLIENT_IDS only).
    const shadow = shadowAvailability(clientId, env);
    return [{ key: 'engine_shadow', ok: shadow.available, detail: shadow.detail }];
  }
  const statuses = (await clientConnections(db, tenantId, clientId)).map(connectionStatus);
  const ready = statuses.some((s) => s === 'ready_to_send' || s === 'connected');
  const engine = engineAvailability(clientId, env);
  return [
    {
      key: 'connection_ready', ok: ready,
      detail: ready
        ? 'La conexión del cliente está lista para enviar.'
        : statuses.length ? 'La conexión del cliente no está «Lista para enviar» ni «Conectada».' : 'El cliente no tiene una conexión de WhatsApp en MAI.',
    },
    { key: 'engine', ok: engine.available, detail: engine.detail },
  ];
}

export type ChangeAssistantModeInput = {
  tenantId: string;
  clientId: string;
  actorUserId: string;
  to: unknown;
  reason: unknown;
};

export type ChangeAssistantModeResult =
  | { ok: true; changed: false; mode: AssistantMode }
  | { ok: true; changed: true; mode: AssistantMode; from: AssistantMode; auditId: string; checks: PrerequisiteCheck[] }
  | { ok: false; code: 'invalid_mode' | 'reason_required' | 'reason_too_long' | 'not_found'; error: string }
  | { ok: false; code: 'refused'; refusal: PrerequisiteCheck['key']; error: string; mode: AssistantMode; auditId: string; checks: PrerequisiteCheck[] };

export async function changeAssistantMode(input: ChangeAssistantModeInput, env: Env = process.env): Promise<ChangeAssistantModeResult> {
  const { tenantId, clientId, actorUserId } = input;
  if (!isAssistantMode(input.to)) return { ok: false, code: 'invalid_mode', error: 'Modo no válido.' };
  const to = input.to;
  const reason = typeof input.reason === 'string' && input.reason.trim() ? input.reason.trim() : null;
  if (reason && reason.length > MAX_REASON) return { ok: false, code: 'reason_too_long', error: `El motivo tiene más de ${MAX_REASON} caracteres.` };
  if (!reason && to !== 'n8n') return { ok: false, code: 'reason_required', error: 'Escribe por qué haces el cambio.' };
  const environment = assistantEnvironment(env);

  return withTransaction(async (db) => {
    // One change at a time per client (also when the settings row does not exist yet).
    await db.query(`SELECT pg_advisory_xact_lock(hashtextextended('client_assistant_settings:' || $1, 0))`, [clientId]);
    const client = await db.query<{ id: string }>(
      `SELECT id FROM clients WHERE id=$1 AND tenant_id=$2 AND NOT is_default`, [clientId, tenantId]);
    if (!client.rows[0]) return { ok: false, code: 'not_found', error: 'Cliente no encontrado.' } as const;

    const from = (await getAssistantSettings(tenantId, clientId, db, true))?.mode ?? 'n8n';
    if (from === to) return { ok: true, changed: false, mode: from } as const;

    const checks = await evaluatePrerequisites(tenantId, clientId, to, env, db);
    const failed = checks.find((c) => !c.ok);
    const actor = await db.query<{ name: string | null }>(
      `SELECT COALESCE(NULLIF(btrim(name), ''), email) AS name FROM "user" WHERE id=$1`, [actorUserId]);
    const audit = await db.query<{ id: string }>(
      `INSERT INTO client_assistant_settings_audit
         (tenant_id, client_id, actor_user_id, actor_name, environment, from_mode, to_mode, outcome, reason, refusal_code, checks)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb) RETURNING id`,
      [tenantId, clientId, actor.rows[0] ? actorUserId : null, actor.rows[0]?.name?.slice(0, 200) ?? null, environment,
        from, to, failed ? 'refused' : 'applied', reason, failed?.key ?? null, JSON.stringify(checks)]);
    const auditId = audit.rows[0].id;
    if (failed) {
      return { ok: false, code: 'refused', refusal: failed.key, error: failed.detail, mode: from, auditId, checks } as const;
    }
    await db.query(
      `INSERT INTO client_assistant_settings (tenant_id, client_id, mode, updated_by, updated_at)
       VALUES ($1,$2,$3,$4,now())
       ON CONFLICT (client_id) DO UPDATE SET mode = EXCLUDED.mode, updated_by = EXCLUDED.updated_by, updated_at = now()
        WHERE client_assistant_settings.tenant_id = EXCLUDED.tenant_id`,
      [tenantId, clientId, to, actor.rows[0] ? actorUserId : null]);
    return { ok: true, changed: true, mode: to, from, auditId, checks } as const;
  });
}

interface AuditRow {
  id: string; created_at: Date; actor_name: string | null; from_mode: AssistantMode; to_mode: AssistantMode;
  outcome: 'applied' | 'refused'; reason: string | null; refusal_code: string | null; checks: PrerequisiteCheck[];
  environment: 'production' | 'staging';
}

export async function listAssistantModeAudit(tenantId: string, clientId: string, limit = 20): Promise<AssistantAuditEntry[]> {
  const r = await query<AuditRow>(
    `SELECT id, created_at, actor_name, from_mode, to_mode, outcome, reason, refusal_code, checks, environment
       FROM client_assistant_settings_audit WHERE tenant_id=$1 AND client_id=$2
      ORDER BY created_at DESC, id DESC LIMIT $3`, [tenantId, clientId, limit]);
  return r.rows.map((a) => ({
    id: a.id, at: new Date(a.created_at).toISOString(), actorName: a.actor_name, from: a.from_mode, to: a.to_mode,
    outcome: a.outcome, reason: a.reason, refusalCode: a.refusal_code, checks: Array.isArray(a.checks) ? a.checks : [],
    environment: a.environment,
  }));
}

/** The staff card: current mode, last applied change, each option with its live prerequisites, history. */
/**
 * saas-ES — who answers this business's customers right now, for the Dueño's page. The same rules as
 * the staff card and the bridge: «mai» answers only while the engine is available for the client
 * (otherwise n8n answers again); n8n answers only when the business has an n8n workflow (saas-C1:
 * without one, the default mode has no bot behind it). Anything else: the team, from the Inbox.
 */
export async function whoAnswers(tenantId: string, clientId: string, env: Env = process.env): Promise<AnsweredBy> {
  const [settings, workflowCount] = await Promise.all([getAssistantSettings(tenantId, clientId), countWorkflowsForClient(tenantId, clientId)]);
  if (settings?.mode === 'mai' && engineAvailability(clientId, env).available) return 'bot';
  return workflowCount > 0 ? 'bot' : 'team';
}

export async function buildAssistantSwitchView(tenantId: string, clientId: string, clientName: string, env: Env = process.env): Promise<AssistantSwitchView> {
  const [settings, audit, lastApplied, workflowCount] = await Promise.all([
    getAssistantSettings(tenantId, clientId),
    listAssistantModeAudit(tenantId, clientId),
    query<{ created_at: Date; actor_name: string | null }>(
      `SELECT created_at, actor_name FROM client_assistant_settings_audit
        WHERE tenant_id=$1 AND client_id=$2 AND outcome='applied' ORDER BY created_at DESC, id DESC LIMIT 1`, [tenantId, clientId]),
    countWorkflowsForClient(tenantId, clientId),
  ]);
  const mode = settings?.mode ?? 'n8n';
  // saas-C1: without workflows, the default mode has no n8n bot behind it — say so.
  const usesN8n = workflowCount > 0;
  const labelOf = (m: AssistantMode) => (m === 'n8n' && !usesN8n ? NO_N8N_MODE_LABEL : ASSISTANT_MODE_LABEL[m]);
  const summaryOf = (m: AssistantMode) => (m === 'n8n' && !usesN8n ? NO_N8N_MODE_SUMMARY : ASSISTANT_MODE_SUMMARY[m]);
  const options = await Promise.all(ASSISTANT_MODES.map(async (m) => {
    const checks = await evaluatePrerequisites(tenantId, clientId, m, env);
    return {
      mode: m, label: labelOf(m), summary: summaryOf(m), checks,
      allowed: checks.every((c) => c.ok),
      consequence: m === 'n8n' && !usesN8n ? noN8nModeConsequence(clientName) : assistantModeConsequence(m, clientName),
    };
  }));
  const last = lastApplied.rows[0];
  return {
    usesN8n,
    mode, label: labelOf(mode), summary: summaryOf(mode),
    changedAt: settings ? new Date(last?.created_at ?? settings.updated_at).toISOString() : null,
    changedBy: settings ? last?.actor_name ?? null : null,
    environment: assistantEnvironment(env),
    options, audit,
  };
}
