import { withTransaction } from '../db/client.js';
import { getAssistantMode } from '../assistant/mode.js';
import { resolveNamespaceOwner } from '../conversations/owner.js';
import { insertOutboundAudit, setDestinationStatus } from '../db/repositories/outbound.js';
import { setWebhookEnabledInTransaction } from '../db/repositories/webhooks.js';
import { listSendableWhatsappAccounts } from '../db/repositories/inboxChannels.js';
import { cloudHost } from '../n8n/cloudHost.js';
import { INTERNAL_REMINDER } from '../outbound/reminderRoute.js';

type Result = { ok: false; error: string } | { ok: true; destinations: number; webhooks: number };
const fail = (error: string): Result => ({ ok: false, error });

// The caller authorizes the operator. No vendor API, credential change, deletion,
// namespace rewrite or automatic cutover at deploy time.
export async function retireN8nCloud(tenantId: string, actorUserId: string, id: string): Promise<Result> {
  return withTransaction(async db => {
    const connections = await db.query<{ id: string; n8n_base_url: string }>(
      'SELECT id,n8n_base_url FROM n8n_connections WHERE tenant_id=$1 ORDER BY id FOR UPDATE', [tenantId],
    );
    const selected = connections.rows.find(r => r.id === id);
    if (!selected) return fail('No se encontró la conexión.');
    const host = cloudHost(selected.n8n_base_url);
    if (!host || connections.rows.some(r => r.id !== id && cloudHost(r.n8n_base_url) === host)) {
      return fail('Se necesita una instancia de n8n Cloud exclusiva, sin conexiones duplicadas.');
    }

    const destinations = (await db.query<{ id: string; client_id: string; url: string; status: string }>(
      `SELECT id,client_id,url,status FROM outbound_destinations
        WHERE tenant_id=$1 AND deleted_at IS NULL ORDER BY id FOR UPDATE`, [tenantId],
    )).rows.filter(r => cloudHost(r.url) === host);
    const hooks = (await db.query<{ n8n_workflow_id: string; url: string }>(
      'SELECT n8n_workflow_id,url FROM handoff_webhooks WHERE tenant_id=$1 AND enabled ORDER BY id FOR UPDATE', [tenantId],
    )).rows.filter(r => cloudHost(r.url) === host);

    const ids = destinations.map(r => r.id);
    const busy = await db.query(
      `SELECT 1 FROM outbound_deliveries WHERE tenant_id=$1 AND destination_id=ANY($2::uuid[])
         AND status IN ('pending','sending') LIMIT 1`, [tenantId, ids],
    );
    if (busy.rowCount) return fail('Hay entregas pendientes o en curso. Revisa la cola antes de retirar la conexión.');
    const active = await db.query<{ client_id: string; direct: boolean }>(
      `SELECT t.client_id, ${INTERNAL_REMINDER} AS direct FROM outbound_triggers t
        WHERE t.tenant_id=$1 AND t.destination_id=ANY($2::uuid[]) AND t.enabled AND t.deleted_at IS NULL
        ORDER BY t.id FOR UPDATE OF t`, [tenantId, ids],
    );
    if (active.rows.some(t => !t.direct)) return fail('Hay automatizaciones activas que todavía necesitan este destino.');
    const clients = new Set(active.rows.map(t => t.client_id));
    for (const hook of hooks) {
      const owner = await resolveNamespaceOwner(tenantId, hook.n8n_workflow_id, db);
      if (!owner.clientId || owner.ambiguous) return fail('No se pudo identificar el negocio de una salida del Inbox.');
      const accounts = await listSendableWhatsappAccounts(tenantId, owner.clientId, db);
      if (accounts.filter(a => a.thread_namespace === hook.n8n_workflow_id).length !== 1) {
        return fail('Comprueba la conexión de WhatsApp y el enlace de los hilos del Inbox antes de retirar n8n.');
      }
      clients.add(owner.clientId);
    }
    for (const clientId of clients) {
      const accounts = await listSendableWhatsappAccounts(tenantId, clientId, db);
      if ((await getAssistantMode(tenantId, clientId, db)) !== 'mai' ||
          (accounts.length !== 1 && accounts.filter(a => a.thread_namespace).length !== 1)) {
        return fail('Cada negocio afectado debe estar en MAI con una conexión de WhatsApp verificada e inequívoca.');
      }
    }

    // All checks precede the first mutation. Any failed write rolls back all three switches.
    let paused = 0;
    for (const d of destinations) {
      if (d.status === 'paused') continue;
      if (!await setDestinationStatus(db, tenantId, d.client_id, d.id, 'paused')) throw new Error('Destination changed');
      await insertOutboundAudit(db, { tenantId, clientId: d.client_id, actorUserId, action: 'destination.paused',
        targetType: 'destination', targetId: d.id, before: { status: d.status }, after: { status: 'paused' } });
      paused++;
    }
    for (const hook of hooks) {
      if (!await setWebhookEnabledInTransaction(db, tenantId, hook.n8n_workflow_id, false, { userId: actorUserId })) {
        throw new Error('Webhook changed');
      }
    }
    await db.query('UPDATE n8n_connections SET is_active=false, updated_at=now() WHERE tenant_id=$1 AND id=$2 AND is_active', [tenantId, id]);
    return { ok: true, destinations: paused, webhooks: hooks.length };
  });
}
