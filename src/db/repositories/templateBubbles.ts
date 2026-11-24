import { query } from '../client.js';
import type { TemplateRow } from './whatsappMeta.js';

/**
 * wa-2 — READ-ONLY lookups that let the Inbox draw a sent template as a WhatsApp bubble.
 *
 * Every query is a SELECT scoped by (tenant_id, client_id) and batched per thread (one query per
 * source, never per message). Nothing here writes, and nothing changes what was stored: the Inbox
 * only learns the template's header / footer / button labels to lay out the text it already has.
 *
 *   sentTemplateRefs       the rem-2 reminder's delivery → the template name + language AS SENT
 *                          (the payload is purged after 30 days → null name; the trigger is used then)
 *   triggerTemplates       a trigger's saved whatsapp_template (deleted triggers included — the
 *                          message WAS sent with it)
 *   metaTemplatesByName    the WA-1 cached catalog rows for those template names
 *   officialSnapshots      the #88 Inbox catalog snapshots by Meta template id
 */

export interface SentTemplateRef {
  id: string;
  trigger_id: string | null;
  name: string | null;
  language: string | null;
}

export async function sentTemplateRefs(tenantId: string, clientId: string, deliveryIds: readonly string[]): Promise<SentTemplateRef[]> {
  if (deliveryIds.length === 0) return [];
  const r = await query<SentTemplateRef>(
    `SELECT id, trigger_id,
            payload #>> '{data,whatsapp,message,template,name}' AS name,
            payload #>> '{data,whatsapp,message,template,language,code}' AS language
       FROM outbound_deliveries
      WHERE tenant_id = $1 AND client_id = $2 AND id = ANY($3::uuid[])`,
    [tenantId, clientId, [...deliveryIds]],
  );
  return r.rows;
}

export async function triggerTemplates(tenantId: string, clientId: string, triggerIds: readonly string[]): Promise<{ id: string; whatsapp_template: unknown }[]> {
  if (triggerIds.length === 0) return [];
  const r = await query<{ id: string; whatsapp_template: unknown }>(
    `SELECT id, whatsapp_template FROM outbound_triggers WHERE tenant_id = $1 AND client_id = $2 AND id = ANY($3::uuid[])`,
    [tenantId, clientId, [...triggerIds]],
  );
  return r.rows;
}

export async function metaTemplatesByName(tenantId: string, clientId: string, names: readonly string[]): Promise<TemplateRow[]> {
  if (names.length === 0) return [];
  const r = await query<TemplateRow>(
    `SELECT meta_id, name, language, status, category, parameter_format, components, structure_hash, fetched_at
       FROM whatsapp_meta_templates
      WHERE tenant_id = $1 AND client_id = $2 AND name = ANY($3::text[])`,
    [tenantId, clientId, [...names]],
  );
  return r.rows;
}

export async function officialSnapshots(tenantId: string, clientId: string, metaIds: readonly string[]): Promise<{ account_id: string; meta_id: string; snapshot: unknown }[]> {
  if (metaIds.length === 0) return [];
  const r = await query<{ account_id: string; meta_id: string; snapshot: unknown }>(
    `SELECT account_id, meta_id, snapshot FROM inbox_official_templates WHERE tenant_id = $1 AND client_id = $2 AND meta_id = ANY($3::text[])`,
    [tenantId, clientId, [...metaIds]],
  );
  return r.rows;
}
