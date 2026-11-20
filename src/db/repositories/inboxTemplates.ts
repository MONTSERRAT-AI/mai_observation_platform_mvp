import { randomUUID } from 'node:crypto';
import { query, withTransaction } from '../client.js';
import type { OfficialTemplate } from '../../inboxTemplates/model.js';
import type { TemplateSendOutcome } from '../../inboxTemplates/meta.js';

export interface TemplateScope { tenantId: string; clientId: string; accountId: string }
export interface TemplateCatalogSnapshot { templates: OfficialTemplate[]; verifiedAt: string | null; error: string | null }
export async function getOfficialCatalog(scope: TemplateScope): Promise<TemplateCatalogSnapshot> {
  const [catalog, templates] = await Promise.all([
    query<{ verified_at: Date | null; last_error: string | null }>('SELECT verified_at,last_error FROM inbox_template_catalogs WHERE tenant_id=$1 AND client_id=$2 AND account_id=$3', [scope.tenantId, scope.clientId, scope.accountId]),
    query<{ snapshot: OfficialTemplate }>('SELECT snapshot FROM inbox_official_templates WHERE tenant_id=$1 AND client_id=$2 AND account_id=$3 ORDER BY name,language', [scope.tenantId, scope.clientId, scope.accountId]),
  ]);
  return { templates: templates.rows.map(row => row.snapshot), verifiedAt: catalog.rows[0]?.verified_at?.toISOString() ?? null, error: catalog.rows[0]?.last_error ?? null };
}
/** All pages must have succeeded before replacing the last verified snapshot. */
export async function replaceOfficialCatalog(scope: TemplateScope, templates: OfficialTemplate[], verifiedAt: string): Promise<void> {
  await withTransaction(async tx => {
    // Serialize replacements/errors for this account without holding a transaction during HTTP.
    await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`templates:${scope.accountId}`]);
    const account = await tx.query('SELECT id FROM inbox_channel_accounts WHERE tenant_id=$1 AND client_id=$2 AND id=$3', [scope.tenantId, scope.clientId, scope.accountId]);
    if (!account.rowCount) throw new Error('Cuenta no disponible.');
    const old = await tx.query<{ verified_at: Date | null }>('SELECT verified_at FROM inbox_template_catalogs WHERE tenant_id=$1 AND client_id=$2 AND account_id=$3', [scope.tenantId, scope.clientId, scope.accountId]);
    if (old.rows[0]?.verified_at && old.rows[0].verified_at.getTime() > new Date(verifiedAt).getTime()) return;
    await tx.query('DELETE FROM inbox_official_templates WHERE tenant_id=$1 AND client_id=$2 AND account_id=$3', [scope.tenantId, scope.clientId, scope.accountId]);
    for (const t of templates) await tx.query(`INSERT INTO inbox_official_templates(account_id,tenant_id,client_id,meta_id,name,language,category,status,snapshot,verified_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, [scope.accountId, scope.tenantId, scope.clientId, t.id, t.name, t.language, t.category, t.status, t, verifiedAt]);
    await tx.query(`INSERT INTO inbox_template_catalogs(account_id,tenant_id,client_id,verified_at,last_error) VALUES($1,$2,$3,$4,NULL)
      ON CONFLICT(account_id) DO UPDATE SET verified_at=excluded.verified_at,last_error=NULL,updated_at=now()`, [scope.accountId, scope.tenantId, scope.clientId, verifiedAt]);
  });
}
export async function recordOfficialCatalogError(scope: TemplateScope, error: string): Promise<void> {
  await query(`INSERT INTO inbox_template_catalogs(account_id,tenant_id,client_id,last_error)
    SELECT id,tenant_id,client_id,$4 FROM inbox_channel_accounts WHERE tenant_id=$1 AND client_id=$2 AND id=$3
    ON CONFLICT(account_id) DO UPDATE SET last_error=excluded.last_error,updated_at=now()`, [scope.tenantId, scope.clientId, scope.accountId, error]);
}

export interface TemplateAttempt { id: string; messageId: string; outcome: 'sent' | 'rejected' | 'unknown'; fingerprint: string }
export async function getTemplateAttempt(scope: TemplateScope, conversationId: string, requestKey: string): Promise<TemplateAttempt | null> {
  const r = await query<{ id: string; message_id: string; outcome: TemplateAttempt['outcome']; fingerprint: string }>(`SELECT a.id,a.message_id,a.fingerprint,
    CASE WHEN m.metadata->>'meta_delivery_status' IN ('sent','delivered','read') THEN 'sent'
         WHEN m.metadata->>'meta_delivery_status'='failed' THEN 'rejected' ELSE a.outcome END AS outcome
    FROM inbox_template_attempts a JOIN handoff_messages m ON m.id=a.message_id AND m.tenant_id=a.tenant_id
    WHERE a.tenant_id=$1 AND a.client_id=$2 AND a.account_id=$3 AND a.conversation_id=$4 AND a.request_key=$5`, [scope.tenantId, scope.clientId, scope.accountId, conversationId, requestKey]);
  const a = r.rows[0]; return a ? { id: a.id, messageId: a.message_id, outcome: a.outcome, fingerprint: a.fingerprint } : null;
}
/** One request key has ONE owner. Unknown is durable before network, including process crashes. */
export async function claimTemplateAttempt(input: TemplateScope & { conversationId: string; requestKey: string; fingerprint: string; agentUserId: string; template: OfficialTemplate; text: string }): Promise<{ claimed: boolean; attempt: TemplateAttempt }> {
  return withTransaction(async tx => {
    const ready = await tx.query(`SELECT c.id FROM conversations c
      JOIN inbox_channel_conversations link ON link.conversation_id=c.id AND link.account_id=$3
      JOIN inbox_channel_accounts a ON a.id=link.account_id AND a.tenant_id=$1 AND a.client_id=$2
      WHERE c.tenant_id=$1 AND c.id=$4 AND c.mode='human' AND a.state='connected'
      FOR UPDATE OF c FOR SHARE OF a`, [input.tenantId, input.clientId, input.accountId, input.conversationId]);
    if (!ready.rowCount) throw new Error('La conversación o la cuenta cambió. Revisa su estado antes de enviar.');
    const messageId = randomUUID();
    const inserted = await tx.query<{ id: string }>(`INSERT INTO inbox_template_attempts(tenant_id,client_id,account_id,conversation_id,request_key,fingerprint,message_id)
      VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(tenant_id,client_id,conversation_id,request_key) DO NOTHING RETURNING id`,
    [input.tenantId, input.clientId, input.accountId, input.conversationId, input.requestKey, input.fingerprint, messageId]);
    if (!inserted.rows[0]) {
      const existing = await tx.query<{ id: string; message_id: string; outcome: TemplateAttempt['outcome']; fingerprint: string }>(`SELECT id,message_id,outcome,fingerprint FROM inbox_template_attempts WHERE tenant_id=$1 AND client_id=$2 AND conversation_id=$3 AND request_key=$4`, [input.tenantId, input.clientId, input.conversationId, input.requestKey]);
      const row = existing.rows[0]; if (!row || row.fingerprint !== input.fingerprint) throw new Error('Este intento ya se usó con otros datos.');
      return { claimed: false, attempt: { id: row.id, messageId: row.message_id, outcome: row.outcome, fingerprint: row.fingerprint } };
    }
    const metadata = { official_template: { id: input.template.id, name: input.template.name, language: input.template.language, accountId: input.accountId }, delivery_outcome: 'unknown' };
    await tx.query(`INSERT INTO handoff_messages(id,tenant_id,conversation_id,sender,agent_user_id,text,content_type,status,failure_code,failure_detail,occurred_at,metadata)
      VALUES($1,$2,$3,'human_agent',$4,$5,'text','failed','TEMPLATE_DELIVERY_UNKNOWN','No se confirmó el envío. Revisa el hilo antes de enviar otra vez.',now(),$6)`, [messageId, input.tenantId, input.conversationId, input.agentUserId, input.text, metadata]);
    // Deliberately never advance last_user_message_at: a template doesn't open the service window.
    await tx.query('UPDATE conversations SET last_message_at=GREATEST(last_message_at,now()),updated_at=now() WHERE tenant_id=$1 AND id=$2', [input.tenantId, input.conversationId]);
    return { claimed: true, attempt: { id: inserted.rows[0].id, messageId, outcome: 'unknown', fingerprint: input.fingerprint } };
  });
}
export async function finishTemplateAttempt(scope: TemplateScope, attempt: TemplateAttempt, outcome: TemplateSendOutcome): Promise<void> {
  await withTransaction(async tx => {
    const row = await tx.query(`UPDATE inbox_template_attempts SET outcome=$5,finished_at=now() WHERE tenant_id=$1 AND client_id=$2 AND account_id=$3 AND id=$4 AND finished_at IS NULL RETURNING message_id`, [scope.tenantId, scope.clientId, scope.accountId, attempt.id, outcome.kind]);
    if (!row.rowCount) return;
    await tx.query(`UPDATE handoff_messages SET status=$3,external_message_id=$4,failure_code=$5,failure_detail=$6,
      metadata=jsonb_set(COALESCE(metadata,'{}'::jsonb),'{delivery_outcome}',to_jsonb($7::text))
      WHERE tenant_id=$1 AND id=$2 AND metadata->>'meta_delivery_status' IS NULL`,
    [scope.tenantId, attempt.messageId, outcome.kind === 'sent' ? 'sent' : 'failed', outcome.kind === 'sent' ? outcome.externalMessageId : null, outcome.kind === 'sent' ? null : outcome.kind === 'unknown' ? 'TEMPLATE_DELIVERY_UNKNOWN' : 'TEMPLATE_REJECTED', outcome.kind === 'sent' ? null : outcome.error, outcome.kind]);
  });
}
