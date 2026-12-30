import { randomUUID } from 'node:crypto';
import { withTransaction } from '../db/client.js';
import { getAssistantMode } from '../assistant/mode.js';
import { describeThreadNamespace, getClientConnection, insertConnectionLog } from '../db/repositories/whatsappConnections.js';
import type { StaffConnectionDTO } from './types.js';
import { toStaffDTO, type ConnectionError } from './whatsapp.js';

/**
 * saas-C2 — the MAI-staff operations on a stored WhatsApp connection, used by the switch procedures
 * (docs/saas/produccion/3-conexion-de-gallery.md, 4-cambio-de-gallery.md). Each one:
 *  - is staff only (the route uses the staff gate of whatsappConnectionAccess);
 *  - locks the connection row, checks its own rules and changes one thing;
 *  - writes ONE entry in the connection's history (inbox_channel_connection_log) with who, before
 *    and after — the same history the checks and test sends write. Never a token.
 *
 * C2-2: DEACTIVATE a connection without deleting it (the way back of procedure 3). State
 * 'disconnected' + disconnected_at; the token, the ids, the namespace and the history stay. Every
 * reader already treats 'disconnected' as off: the native entry stops taking its messages, the
 * engine and the Inbox stop sending through it, the template catalog, the entry watcher and the
 * health checks skip it, and the switch cannot go to «mai» with it. Rules:
 *  - a reason is required (it goes to the history);
 *  - refused while the client is on «mai» (the engine answers through it — switch to n8n first) and
 *    while the number's entry is moved to MAI (messages would reach a connection that is off and
 *    nobody would see them — return the entry first). Both under the switch's own lock, so a
 *    concurrent «mai» switch cannot slip in between;
 *  - REACTIVATING is running the checks again with the stored token («Reactivar» = the check
 *    route): only a passing run brings it back (src/connections/whatsapp.ts records 'reactivated').
 *
 * C2-1: the n8n THREAD NAMESPACE. A connection whose number already has
 * conversations in an n8n workflow (Gallery's bot, `QgFYQ30VWaup56zH`) must keep writing into those
 * threads once its messages arrive by the native entry (src/inboxChannels/ingress.ts reads
 * `thread_namespace`), or every customer would get a new thread. Rules:
 *  - the value is the id of one of THIS client's n8n workflows (it must exist in MAI's workflows);
 *  - one connection per namespace per client (the Inbox never guesses which number answers);
 *  - it cannot change while the number's entry is moved to MAI (webhook_route ≠ 'app'): messages
 *    would start landing in other threads mid-conversation. Return the entry first.
 */

const ns = (code: string, error: string): ConnectionError => ({ ok: false, code, error });
/** n8n workflow ids: letters and digits (n8n uses 16). Never MAI's own `inbox-channel:` namespace. */
const WORKFLOW_ID_RE = /^[A-Za-z0-9]{6,64}$/;

export interface SetThreadNamespaceInput {
  tenantId: string;
  clientId: string;
  actorUserId: string;
  accountId: string;
  /** The n8n workflow id, or null / '' to go back to the connection's own threads. */
  workflowId: unknown;
}
export type SetThreadNamespaceResult = { ok: true; changed: boolean; connection: StaffConnectionDTO } | ConnectionError;

export async function setThreadNamespace(input: SetThreadNamespaceInput): Promise<SetThreadNamespaceResult> {
  const raw = input.workflowId;
  if (raw !== null && raw !== undefined && typeof raw !== 'string') return ns('invalid_input', 'El id del workflow no es válido.');
  const next = typeof raw === 'string' && raw.trim() ? raw.trim() : null;
  if (next !== null && !WORKFLOW_ID_RE.test(next)) {
    return ns('invalid_input', 'Pega solo el id del workflow de n8n: letras y números, como aparece en su dirección en n8n.');
  }

  const done = await withTransaction(async (db) => {
    const row = await getClientConnection(input.tenantId, input.clientId, input.accountId, db, true);
    if (!row) return ns('not_found', 'No se encontró esta conexión.');
    const before = row.thread_namespace;
    if (before === next) return { ok: true as const, changed: false };
    if (row.webhook_route !== 'app') {
      return ns('entry_moved', 'La entrada de este número está en MAI. Devuélvela a n8n antes de cambiar los hilos: si no, los mensajes empezarían a caer en otras conversaciones.');
    }
    let conversations = 0;
    let workflowName: string | null = null;
    if (next !== null) {
      const d = await describeThreadNamespace(input.tenantId, input.clientId, next, db);
      if (!d.isClientWorkflow) return ns('not_client_workflow', 'Ese id no es de ningún workflow de n8n de este negocio en MAI. Revisa que esté bien copiado y que el workflow esté sincronizado.');
      const taken = await db.query(
        `SELECT 1 FROM inbox_channel_accounts WHERE tenant_id=$1 AND client_id=$2 AND thread_namespace=$3 AND id<>$4 LIMIT 1`,
        [input.tenantId, input.clientId, next, row.id]);
      if (taken.rows.length) return ns('namespace_taken', 'Otro número de este negocio ya usa los hilos de ese workflow. Cada workflow puede seguir en un solo número.');
      conversations = d.conversations;
      workflowName = d.workflowName;
    }
    await db.query(`UPDATE inbox_channel_accounts SET thread_namespace=$4, updated_at=now() WHERE tenant_id=$1 AND client_id=$2 AND id=$3`,
      [input.tenantId, input.clientId, row.id, next]);
    const reason = next === null
      ? `Se quitaron los hilos de n8n (${before}). Los mensajes que entren por MAI abrirán conversaciones propias del número.`
      : `Los mensajes que entren por MAI seguirán en los hilos del workflow ${workflowName ? `«${workflowName}» ` : ''}(${next}), con ${conversations} ${conversations === 1 ? 'conversación' : 'conversaciones'}.${before ? ` Antes: ${before}.` : ''}`;
    await insertConnectionLog({
      tenantId: input.tenantId, clientId: input.clientId, accountId: row.id, runId: randomUUID(), source: 'namespace', step: null, ok: true,
      code: next === null ? 'namespace_cleared' : 'namespace_set', reason,
      detail: { from: before, to: next, conversations }, actorUserId: input.actorUserId,
    }, db);
    return { ok: true as const, changed: true };
  });
  if (!done.ok) return done;
  const fresh = await getClientConnection(input.tenantId, input.clientId, input.accountId);
  if (!fresh) return ns('not_found', 'No se encontró esta conexión.');
  return { ok: true, changed: done.changed, connection: await toStaffDTO(fresh) };
}

// ── C2-2: deactivate without deleting ────────────────────────────────────────────────────────────

const MAX_REASON = 300;

export interface DeactivateConnectionInput {
  tenantId: string;
  clientId: string;
  actorUserId: string;
  accountId: string;
  reason: unknown;
}
export type DeactivateConnectionResult = { ok: true; changed: boolean; connection: StaffConnectionDTO } | ConnectionError;

export async function deactivateConnection(input: DeactivateConnectionInput): Promise<DeactivateConnectionResult> {
  const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
  if (!reason) return ns('reason_required', 'Escribe por qué se desactiva. Queda en el historial.');
  if (reason.length > MAX_REASON) return ns('reason_too_long', `El motivo tiene más de ${MAX_REASON} caracteres.`);

  const done = await withTransaction(async (db) => {
    // The assistant switch's lock (src/assistant/switch.ts): no «mai» switch can run in between.
    await db.query(`SELECT pg_advisory_xact_lock(hashtextextended('client_assistant_settings:' || $1, 0))`, [input.clientId]);
    const row = await getClientConnection(input.tenantId, input.clientId, input.accountId, db, true);
    if (!row) return ns('not_found', 'No se encontró esta conexión.');
    if (row.state === 'disconnected') return { ok: true as const, changed: false };
    if ((await getAssistantMode(input.tenantId, input.clientId, db)) === 'mai') {
      return ns('assistant_on_mai', 'MAI está respondiendo por este negocio. Pasa el interruptor a n8n antes de desactivar la conexión.');
    }
    if (row.webhook_route !== 'app') {
      return ns('entry_moved', 'La entrada de este número está en MAI. Devuélvela a n8n antes de desactivar: si no, los mensajes llegarían a una conexión apagada y nadie los vería.');
    }
    await db.query(`UPDATE inbox_channel_accounts SET state='disconnected', disconnected_at=now(), updated_at=now()
      WHERE tenant_id=$1 AND client_id=$2 AND id=$3`, [input.tenantId, input.clientId, row.id]);
    await insertConnectionLog({
      tenantId: input.tenantId, clientId: input.clientId, accountId: row.id, runId: randomUUID(), source: 'activation', step: null,
      ok: false, code: 'deactivated', reason: `Desactivada por el equipo de MAI. Motivo: ${reason}`,
      detail: { from: row.state, reason }, actorUserId: input.actorUserId,
    }, db);
    return { ok: true as const, changed: true };
  });
  if (!done.ok) return done;
  const fresh = await getClientConnection(input.tenantId, input.clientId, input.accountId);
  if (!fresh) return ns('not_found', 'No se encontró esta conexión.');
  return { ok: true, changed: done.changed, connection: await toStaffDTO(fresh) };
}
