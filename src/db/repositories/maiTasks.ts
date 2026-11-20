import { query } from '../client.js';
import { listConversationsForClient } from './handoff.js';

export type MaiTaskKind = 'conversation' | 'send_problem' | 'appointment';
export interface MaiTask {
  id: string;
  kind: MaiTaskKind;
  title: string;
  detail: string;
  href: string;
  snoozedUntil: string | null;
  /** An uncertain send can have reached the recipient. Opening MAI never retries it. */
  sendState?: 'failed' | 'unknown';
}
export interface MaiFeed {
  conversations: MaiTask[];
  sendProblems: MaiTask[];
  appointments: MaiTask[];
  total: number;
  /** Deliberately independent from total: the Inbox badge counts only conversations. */
  pendingConversations: number;
  asOf: string;
}
export interface MaiTaskScope {
  tenantId: string;
  clientId: string;
  userId: string;
  /** Supplied only after checking scheduling + agenda.view on this client. */
  agenda: false | { siteId: string | null; staffId: string | null };
}

// Match getConversationForClient/countPendingForClient, including authenticated
// native accounts. A contact's name/channel never grants ownership of a thread.
const CONVERSATION_OWNER = `
  SELECT canonical.client_id FROM (
    SELECT w.client_id FROM workflows w
     WHERE w.tenant_id = c.tenant_id AND w.n8n_workflow_id = c.n8n_workflow_id
     ORDER BY w.last_synced_at DESC NULLS LAST LIMIT 1
  ) canonical WHERE canonical.client_id = $2
  UNION ALL
  SELECT cc.client_id FROM inbox_channel_conversations cc
    JOIN inbox_channel_accounts a ON a.id = cc.account_id AND a.tenant_id = cc.tenant_id AND a.client_id = cc.client_id
   WHERE cc.conversation_id = c.id AND cc.tenant_id = c.tenant_id AND cc.client_id = $2
     AND c.n8n_workflow_id = 'inbox-channel:' || a.id::text
     AND NOT EXISTS (SELECT 1 FROM workflows w WHERE w.tenant_id = c.tenant_id AND w.n8n_workflow_id = c.n8n_workflow_id)`;

const TODAY_APPOINTMENT = `a.status = 'scheduled' AND a.start_at > $4::timestamptz
  AND (a.start_at AT TIME ZONE s.timezone)::date = ($4::timestamptz AT TIME ZONE s.timezone)::date
  AND ($5::uuid IS NULL OR a.site_id = $5) AND ($6::uuid IS NULL OR a.staff_id = $6)`;

/** Reads actual pending state; snoozes only decorate it and never filter/count it. */
export async function loadMaiTasks(scope: MaiTaskScope, now = new Date()): Promise<MaiFeed> {
  const { tenantId, clientId, userId } = scope;
  const [conversations, problems, appointments, snoozes] = await Promise.all([
    listConversationsForClient(tenantId, clientId),
    query<{ id: string; conversation_id: string; name: string | null; status: 'failed' | 'sending'; failure_code: string | null }>(
      `SELECT hm.id, c.id AS conversation_id, ct.name, hm.status, hm.failure_code
         FROM handoff_messages hm
         JOIN conversations c ON c.id = hm.conversation_id AND c.tenant_id = hm.tenant_id
         JOIN LATERAL (${CONVERSATION_OWNER}) cw ON true
         LEFT JOIN contacts ct ON ct.id = c.contact_id AND ct.tenant_id = $1 AND ct.client_id = $2
        WHERE hm.tenant_id = $1 AND hm.sender = 'human_agent'
          AND (hm.status = 'failed' OR (hm.status = 'sending' AND hm.created_at <= $3::timestamptz - interval '20 seconds'))
        ORDER BY hm.created_at, hm.id`,
      [tenantId, clientId, now],
    ),
    scope.agenda ? query<{ id: string; site_id: string; start_at: Date; timezone: string; name: string | null; service_name_snapshot: string; day: string }>(
      `SELECT a.id, a.site_id, a.start_at, s.timezone,
              COALESCE(ct.name, a.guest_name) AS name, a.service_name_snapshot,
              to_char(a.start_at AT TIME ZONE s.timezone, 'YYYY-MM-DD') AS day
         FROM appointments a
         JOIN sites s ON s.id = a.site_id AND s.tenant_id = a.tenant_id AND s.client_id = a.client_id
         LEFT JOIN contacts ct ON ct.id = a.contact_id AND ct.tenant_id = a.tenant_id AND ct.client_id = a.client_id
        WHERE a.tenant_id = $1 AND a.client_id = $2 AND $3::text IS NOT NULL AND ${TODAY_APPOINTMENT}
        ORDER BY a.start_at, a.id`,
      [tenantId, clientId, userId, now, scope.agenda.siteId, scope.agenda.staffId],
    ) : Promise.resolve({ rows: [] }),
    query<{ task_kind: 'conversation' | 'appointment'; task_id: string; snoozed_until: Date }>(
      `SELECT task_kind, task_id, snoozed_until FROM mai_task_snoozes
        WHERE tenant_id = $1 AND client_id = $2 AND user_id = $3 AND snoozed_until > $4`,
      [tenantId, clientId, userId, now],
    ),
  ]);
  const snoozeByTask = new Map(snoozes.rows.map((r) => [`${r.task_kind}:${r.task_id}`, r.snoozed_until.toISOString()]));
  const snoozedUntil = (kind: MaiTaskKind, id: string) => snoozeByTask.get(`${kind}:${id}`) ?? null;
  const inboxPath = `/clients/${encodeURIComponent(clientId)}/inbox`;
  const pending: MaiTask[] = conversations.filter((c) => c.mode === 'pending').map((c) => ({
    id: c.id, kind: 'conversation', title: c.contact_name ?? c.conversation_ref,
    detail: 'Necesita una persona', href: `${inboxPath}?c=${encodeURIComponent(c.id)}&tab=pending`,
    snoozedUntil: snoozedUntil('conversation', c.id),
  }));
  const uncertain = (m: { status: string; failure_code: string | null }) => m.status === 'sending'
    || m.failure_code === 'META_DELIVERY_UNKNOWN' || m.failure_code === 'TEMPLATE_DELIVERY_UNKNOWN' || m.failure_code === 'DELIVERY_FAILED';
  const sendProblems: MaiTask[] = problems.rows.map((m) => ({
    id: m.id, kind: 'send_problem', title: m.name ?? 'Conversación',
    detail: uncertain(m) ? 'Puede haber llegado. Revísalo antes de volver a escribir para no duplicarlo.' : 'No se reenvía solo. Revisa el mensaje en la conversación.',
    sendState: uncertain(m) ? 'unknown' : 'failed',
    href: `${inboxPath}?c=${encodeURIComponent(m.conversation_id)}&message=${encodeURIComponent(m.id)}`,
    snoozedUntil: null,
  }));
  const upcoming: MaiTask[] = appointments.rows.map((a) => ({
    id: a.id, kind: 'appointment', title: a.name ?? 'Cliente',
    detail: `${new Intl.DateTimeFormat('es-CO', { timeZone: a.timezone, hour: '2-digit', minute: '2-digit' }).format(a.start_at)} · ${a.service_name_snapshot}`,
    href: `/clients/${encodeURIComponent(clientId)}/scheduling/agenda?${new URLSearchParams({ site: a.site_id, date: a.day, appt: a.id })}`,
    snoozedUntil: snoozedUntil('appointment', a.id),
  }));
  return {
    conversations: pending, sendProblems, appointments: upcoming,
    total: pending.length + sendProblems.length + upcoming.length,
    pendingConversations: pending.length, asOf: now.toISOString(),
  };
}

/** A scoped preference write, rechecking that the task still exists and is pending.
 * No task state, message status, assignment or appointment is ever changed here. */
export async function snoozeMaiTask(
  scope: MaiTaskScope, kind: 'conversation' | 'appointment', taskId: string, now = new Date(),
): Promise<boolean> {
  if (kind !== 'conversation' && kind !== 'appointment') return false;
  if (kind === 'appointment' && !scope.agenda) return false;
  const pending = kind === 'conversation'
    ? `EXISTS (SELECT 1 FROM conversations c JOIN LATERAL (${CONVERSATION_OWNER}) cw ON true
                WHERE c.tenant_id = $1 AND c.id = $7 AND c.mode = 'pending')`
    : `EXISTS (SELECT 1 FROM appointments a
                JOIN sites s ON s.id = a.site_id AND s.tenant_id = a.tenant_id AND s.client_id = a.client_id
               WHERE a.tenant_id = $1 AND a.client_id = $2 AND a.id = $7 AND ${TODAY_APPOINTMENT})`;
  const r = await query(
    `INSERT INTO mai_task_snoozes (tenant_id, client_id, user_id, task_kind, task_id, snoozed_until)
     SELECT $1, $2, $3, $8, $7, $4::timestamptz + interval '1 hour'
      WHERE $5::uuid IS NOT DISTINCT FROM $5::uuid AND $6::uuid IS NOT DISTINCT FROM $6::uuid AND ${pending}
     ON CONFLICT (tenant_id, client_id, user_id, task_kind, task_id)
     DO UPDATE SET snoozed_until = EXCLUDED.snoozed_until, updated_at = now()
     RETURNING task_id`,
    [scope.tenantId, scope.clientId, scope.userId, now, scope.agenda ? scope.agenda.siteId : null, scope.agenda ? scope.agenda.staffId : null, taskId, kind],
  );
  return r.rows.length === 1;
}
