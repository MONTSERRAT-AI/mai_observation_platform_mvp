import { query } from '../client.js';
import type { AiCostPeriod, AiCoverageRow, AiUsageRow } from './llmUsage.js';

/**
 * saas-5a — the ENGINE's AI spend for «Costos de IA», next to n8n's: one row per business × model ×
 * local day from the turn log's model calls (agent_turn_steps kind 'model_call'), priced with the
 * cost stored AT CALL TIME (the tariff snapshot), never today's catalog — the same figure the turn
 * page shows. Shown as a pseudo-workflow «Asistente de MAI» per business.
 *
 * Shadow drafts are real OpenAI spend: they count as their own row («Asistente de MAI · sombra») when
 * `includeShadow` (the agency's views); the owner's per-business view shows live turns only
 * (operator, saas-5a stop A, 2026-12-16). Replay turns never count. A day bucket is the local day of
 * the call. Snapshot rows stay out of the invoice's token split (cost_snapshot), like the pilot's.
 */
export const ENGINE_WORKFLOW_PREFIX = 'mai-engine';

export function engineWorkflowId(kind: 'live' | 'shadow', clientId: string): string {
  return `${kind === 'shadow' ? `${ENGINE_WORKFLOW_PREFIX}-shadow` : ENGINE_WORKFLOW_PREFIX}:${clientId}`;
}

export const ENGINE_WORKFLOW_NAME = { live: 'Asistente de MAI', shadow: 'Asistente de MAI · sombra' } as const;

export async function listEngineAiUsageRows(p: AiCostPeriod): Promise<AiUsageRow[]> {
  const r = await query<AiUsageRow>(
    `SELECT t.client_id, c.name AS client_name, c.chart_color,
            CASE WHEN t.kind = 'shadow' THEN '${ENGINE_WORKFLOW_PREFIX}-shadow:' ELSE '${ENGINE_WORKFLOW_PREFIX}:' END || t.client_id::text AS n8n_workflow_id,
            CASE WHEN t.kind = 'shadow' THEN '${ENGINE_WORKFLOW_NAME.shadow}' ELSE '${ENGINE_WORKFLOW_NAME.live}' END AS workflow_name,
            s.model, 'provider' AS usage_source,
            to_char((s.started_at AT TIME ZONE $4)::date, 'YYYY-MM-DD') AS day,
            count(DISTINCT s.turn_id)::int AS executions,
            count(*)::int AS calls,
            COALESCE(sum(s.tokens_in), 0)::float8 AS input_tokens,
            COALESCE(sum(s.tokens_out), 0)::float8 AS output_tokens,
            COALESCE(sum(s.cost_usd), 0)::float8 AS snapshot_cost_usd, true AS cost_snapshot,
            bool_or(s.cost_usd IS NULL) AS snapshot_partial,
            count(*) FILTER (WHERE s.tokens_in IS NULL OR s.tokens_out IS NULL)::int AS unknown_token_calls
       FROM agent_turn_steps s
       JOIN agent_turns t ON t.id = s.turn_id AND t.tenant_id = s.tenant_id AND t.client_id = s.client_id
       JOIN clients c ON c.id = t.client_id AND c.tenant_id = t.tenant_id
      WHERE s.tenant_id = $1 AND s.kind = 'model_call' AND s.started_at >= $2 AND s.started_at < $3
        AND ($5::uuid IS NULL OR s.client_id = $5)
        AND (t.kind = 'live' OR (t.kind = 'shadow' AND $6::boolean))
      GROUP BY t.client_id, c.name, c.chart_color, t.kind, s.model, 8`,
    [p.tenantId, p.from, p.to, p.timeZone, p.clientId ?? null, p.includeShadow === true],
  );
  return r.rows;
}

/** Every engine turn with a model call is fully «read» (the log is written by MAI itself). */
export async function listEngineAiCoverage(p: AiCostPeriod): Promise<AiCoverageRow[]> {
  const r = await query<AiCoverageRow>(
    `SELECT CASE WHEN t.kind = 'shadow' THEN '${ENGINE_WORKFLOW_PREFIX}-shadow:' ELSE '${ENGINE_WORKFLOW_PREFIX}:' END || t.client_id::text AS n8n_workflow_id,
            count(DISTINCT t.id)::int AS total, count(DISTINCT t.id)::int AS scanned, 0 AS without_data
       FROM agent_turns t
      WHERE t.tenant_id = $1 AND ($4::uuid IS NULL OR t.client_id = $4)
        AND (t.kind = 'live' OR (t.kind = 'shadow' AND $5::boolean))
        AND EXISTS (SELECT 1 FROM agent_turn_steps s WHERE s.turn_id = t.id AND s.tenant_id = t.tenant_id AND s.kind = 'model_call'
                     AND s.started_at >= $2 AND s.started_at < $3)
      GROUP BY t.client_id, t.kind`,
    [p.tenantId, p.from, p.to, p.clientId ?? null, p.includeShadow === true],
  );
  return r.rows;
}
