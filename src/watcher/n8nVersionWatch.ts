import { query } from '../db/client.js';
import { logger } from '../logger.js';
import { raiseAlertSafely } from '../alerts/store.js';

/**
 * saas-3.4-0 (optional piece 6) — THE N8N DRIFT WATCH.
 *
 * Gallery's bot changed twice in n8n after phase 0 (2026-12-06 and 2026-12-07) and nothing in MAI
 * noticed; one of the changes added a send path with no mode check, which the bridge design did not
 * know about. This watch makes such a change visible the same cycle it happens.
 *
 * It rides on the workflow sync that already runs every ingestion cycle (GET /workflows, read-only):
 * no extra call to n8n, nothing written to n8n. For each workflow it keeps only the opaque id of the
 * version n8n is RUNNING (runningVersion) — never the definition.
 *
 *  - first observation → recorded, no alert;
 *  - same version → nothing;
 *  - another version, for an ACTIVE workflow that ANSWERS CONVERSATIONS (it is some conversation's
 *    thread namespace, i.e. a bot) → `bot_workflow_changed` (warning), one open alert per workflow;
 *    a further change updates it (count + detail). A person closes it after reviewing the change;
 *  - another version of any other workflow (handoff, reminders, inactive ones) → recorded only.
 *
 * Never throws: a failure is logged and the sync carries on.
 */

export interface N8nVersionFacts {
  versionId: string | null;
  activeVersionId: string | null;
}

/** The version n8n runs: the published one when n8n has publishing, else the saved one. */
export function runningVersion(wf: N8nVersionFacts): string | null {
  return wf.activeVersionId ?? wf.versionId ?? null;
}

export interface VersionWatchResult {
  /** Workflows whose stored version was set or changed this cycle (first sightings included). */
  recorded: number;
  /** Of those, the ones that already had a different version. */
  changed: number;
  /** Alerts raised (changed bots). */
  alerted: number;
}

const short = (v: string | null): string | null => (v ? v.slice(0, 8) : null);

/** Is this n8n workflow id the thread namespace of any conversation (i.e. a bot that answers)?
 *  Not an ownership question — the owner is never read here (src/conversations/owner.ts). */
async function answersConversations(tenantId: string, n8nWorkflowId: string): Promise<boolean> {
  const r = await query<{ yes: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM conversations WHERE tenant_id = $1 AND n8n_workflow_id = $2) AS yes`, [tenantId, n8nWorkflowId]);
  return r.rows[0]?.yes === true;
}

export async function recordWorkflowVersions(
  tenantId: string,
  connectionId: string,
  items: Array<{ n8nWorkflowId: string; version: string | null }>,
): Promise<VersionWatchResult> {
  const known = items.filter((i) => typeof i.version === 'string' && i.version.length > 0 && i.version.length <= 128);
  if (known.length === 0) return { recorded: 0, changed: 0, alerted: 0 };
  try {
    const r = await query<{ id: string; client_id: string; n8n_workflow_id: string; active: boolean | null; prev: string | null; ver: string }>(
      `WITH v AS (SELECT * FROM unnest($3::text[], $4::text[]) AS v(wf, ver)),
            old AS (
              SELECT w.id, w.n8n_version_id AS prev
                FROM workflows w JOIN v ON v.wf = w.n8n_workflow_id
               WHERE w.tenant_id = $1 AND w.n8n_connection_id = $2 AND w.n8n_version_id IS DISTINCT FROM v.ver
                 FOR UPDATE OF w)
       UPDATE workflows w
          SET n8n_version_id = v.ver, n8n_version_seen_at = now()
         FROM old, v
        WHERE w.id = old.id AND v.wf = w.n8n_workflow_id
       RETURNING w.id, w.client_id, w.n8n_workflow_id, w.active, old.prev, w.n8n_version_id AS ver`,
      [tenantId, connectionId, known.map((i) => i.n8nWorkflowId), known.map((i) => i.version)],
    );
    let changed = 0;
    let alerted = 0;
    for (const row of r.rows) {
      if (row.prev === null) continue;
      changed += 1;
      if (!row.active || !(await answersConversations(tenantId, row.n8n_workflow_id))) continue;
      const raised = await raiseAlertSafely({
        kind: 'bot_workflow_changed',
        tenantId,
        clientId: row.client_id,
        subjectRef: row.id,
        detail: { n8n_workflow_id: row.n8n_workflow_id, from_version: short(row.prev), to_version: short(row.ver) },
      });
      if (raised) alerted += 1;
    }
    if (changed > 0) {
      logger.warn({ event: 'n8n_workflow_version_changed', tenantId, connectionId, changed, alerted }, 'n8n is running another version of a workflow');
    }
    return { recorded: r.rows.length, changed, alerted };
  } catch (err) {
    logger.warn({ event: 'n8n_version_watch_failed', tenantId, connectionId, err: String(err) }, 'n8n drift watch failed (sync unaffected)');
    return { recorded: 0, changed: 0, alerted: 0 };
  }
}
