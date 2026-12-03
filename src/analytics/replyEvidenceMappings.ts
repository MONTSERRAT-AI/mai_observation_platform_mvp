import type { PoolClient } from 'pg';
import { pool } from '../db/client.js';
import { upsertConversationMapping } from '../db/repositories/fieldMappings.js';
import { bindPsqlPlaceholders } from '../db/repositories/valueDashboard.js';
import { botReplyCoverageSql } from '../db/repositories/valueDashboardSql.js';

/**
 * data-3 — the optional conversation roles the value dashboard's bot-reply contrast reads
 * (v3.2): where each workflow's executions carry the id of the reply they SENT, and the
 * conversation id to use when conversation_id is empty. They are ordinary field_mappings rows
 * (the settings screen edits the same rows); this module previews the coverage they produce,
 * read-only, and writes them through the same upsert the screen uses.
 */
export type ReplyEvidenceRole = 'reply_record_id' | 'reply_channel_id' | 'conversation_id_fallback';
export const REPLY_EVIDENCE_ROLES: readonly ReplyEvidenceRole[] = ['reply_record_id', 'reply_channel_id', 'conversation_id_fallback'];

export interface ProposedMapping {
  role: ReplyEvidenceRole;
  nodeName: string;
  jsonPath: string;
}

export interface CoverageRow {
  n8n_workflow_id: string;
  respuestas_enviadas: number;
  respuestas_registradas: number;
  p_respuesta_bot: number | null;
}

export interface ReplyEvidencePreview {
  clientId: string;
  current: Array<{ role: string; node_name: string | null; json_path: string }>;
  coverageNow: CoverageRow | null;
  coverageWithProposed: CoverageRow | null;
}

// The stored mappings, with the proposed ones replacing the same roles of ONE workflow.
const PROPOSED_FM = `SELECT n8n_workflow_id, role, node_name, json_path FROM field_mappings
   WHERE tenant_id = :'tenant' AND mapping_kind = 'conversation'
     AND NOT (n8n_workflow_id = :'workflow'
              AND role IN (SELECT p.role FROM jsonb_to_recordset(:'proposed'::jsonb) AS p(role text, node text, path text)))
  UNION ALL
  SELECT :'workflow', p.role, p.node, p.path FROM jsonb_to_recordset(:'proposed'::jsonb) AS p(role text, node text, path text)`;

async function coverage(c: PoolClient, sql: string, params: Record<string, unknown>, workflowId: string): Promise<CoverageRow | null> {
  const { text, names } = bindPsqlPlaceholders(sql);
  const rows = (await c.query(text, names.map((n) => params[n]))).rows as Array<Record<string, unknown>>;
  const r = rows.find((x) => x.n8n_workflow_id === workflowId);
  if (!r) return null;
  return {
    n8n_workflow_id: String(r.n8n_workflow_id),
    respuestas_enviadas: Number(r.respuestas_enviadas),
    respuestas_registradas: Number(r.respuestas_registradas),
    p_respuesta_bot: r.p_respuesta_bot === null ? null : Number(r.p_respuesta_bot),
  };
}

/** The ONE client that owns this workflow id in the tenant (the dashboard skips ambiguous ids). */
async function ownerClient(c: PoolClient, tenantId: string, workflowId: string): Promise<string> {
  const r = await c.query<{ ids: string[] }>(
    `SELECT array_agg(DISTINCT client_id) FILTER (WHERE client_id IS NOT NULL) AS ids, count(*) FILTER (WHERE client_id IS NULL) AS unassigned
       FROM workflows WHERE tenant_id = $1 AND n8n_workflow_id = $2`,
    [tenantId, workflowId],
  );
  const ids = r.rows[0]?.ids ?? [];
  if (ids.length !== 1) throw new Error(`workflow ${workflowId}: expected exactly one owning client, found ${ids.length}`);
  return ids[0];
}

function validate(proposed: ProposedMapping[]): void {
  const seen = new Set<string>();
  for (const p of proposed) {
    if (!REPLY_EVIDENCE_ROLES.includes(p.role)) throw new Error(`unknown role ${p.role}`);
    if (seen.has(p.role)) throw new Error(`role ${p.role} given twice`);
    seen.add(p.role);
    if (!p.nodeName.trim() || !p.jsonPath.trim()) throw new Error(`role ${p.role}: node name and path are required`);
  }
}

/** READ-ONLY: runs inside a READ ONLY transaction that is rolled back. */
export async function previewReplyEvidence(o: {
  tenantId: string; workflowId: string; from: string; to: string; proposed: ProposedMapping[];
}): Promise<ReplyEvidencePreview> {
  validate(o.proposed);
  const c = await pool.connect();
  try {
    await c.query('BEGIN READ ONLY');
    const clientId = await ownerClient(c, o.tenantId, o.workflowId);
    const current = (await c.query<{ role: string; node_name: string | null; json_path: string }>(
      `SELECT role, node_name, json_path FROM field_mappings
        WHERE tenant_id = $1 AND n8n_workflow_id = $2 AND mapping_kind = 'conversation' ORDER BY role`,
      [o.tenantId, o.workflowId],
    )).rows;
    const base = { tenant: o.tenantId, client: clientId, from: o.from, to: o.to };
    const coverageNow = await coverage(c, botReplyCoverageSql(), base, o.workflowId);
    const proposedJson = JSON.stringify(o.proposed.map((p) => ({ role: p.role, node: p.nodeName, path: p.jsonPath })));
    const coverageWithProposed = await coverage(c, botReplyCoverageSql(PROPOSED_FM), { ...base, workflow: o.workflowId, proposed: proposedJson }, o.workflowId);
    return { clientId, current, coverageNow, coverageWithProposed };
  } finally {
    await c.query('ROLLBACK').catch(() => undefined);
    c.release();
  }
}

/** WRITE: upserts the proposed roles (replace-on-role), the same writer the settings screen uses. */
export async function applyReplyEvidence(o: { tenantId: string; workflowId: string; proposed: ProposedMapping[] }): Promise<number> {
  validate(o.proposed);
  for (const p of o.proposed) {
    await upsertConversationMapping({
      tenantId: o.tenantId,
      n8nWorkflowId: o.workflowId,
      role: p.role,
      nodeName: p.nodeName,
      jsonPath: p.jsonPath,
      label: p.jsonPath.split('.').filter(Boolean).join(' '),
      dataType: 'string',
    });
  }
  return o.proposed.length;
}
