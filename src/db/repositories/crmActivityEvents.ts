import type { PoolClient } from 'pg';

/**
 * Append-only writer for crm_activity_events — the CRM-NATIVE fact store (C-3).
 *
 * THIS IS NOT A DUAL-WRITE TIMELINE LOG. It records ONLY facts that have no other
 * home: stage_changed, tag_added/removed, contact_merged, consent_changed. note_ rows
 * are AUDIT-ONLY (who/when a note changed) — getContactTimeline reads notes from their
 * OWN table, and reads conversations + appointments from theirs, so NOTHING here
 * duplicates a fact that lives elsewhere. Never write an appointment/message/conversation
 * event here. (§5 retired Dueño + Tareas: owner_changed / task_* are no longer written or
 * read; pre-existing rows stay as harmless orphans — the DB event-type CHECK still lists them.)
 *
 * Every CRM mutation records its event IN THE SAME TRANSACTION as the entity write,
 * so the audit can't drift. `detail` is a small JSON object (DB CHECK
 * jsonb_typeof='object') carrying only the ids/labels the timeline needs.
 */
export type CrmEventType =
  | 'note_created'
  | 'note_updated'
  | 'note_deleted'
  | 'tag_added'
  | 'tag_removed'
  | 'stage_changed'
  | 'contact_merged'
  | 'consent_changed'
  // AT-1: lead origin assigned, and an inbound ad/post touch recorded.
  | 'origin_set'
  | 'attribution_touch'
  // JP-3: the customer's visible WhatsApp username changed (display/contact-point only, never a key).
  | 'whatsapp_username_changed';

export type ActorKind = 'user' | 'automation';

export interface RecordCrmActivityInput {
  tenantId: string;
  clientId: string;
  contactId: string;
  eventType: CrmEventType;
  actorUserId: string | null;
  /** Who drove the change (C-5). 'automation' → the timeline attributes it to the
   *  machine rather than "System"; defaults 'user' for the existing session paths. */
  actorKind?: ActorKind;
  detail?: Record<string, unknown>;
}

/** Insert one activity event on the transaction client. Caller owns the tx. */
export async function recordCrmActivity(client: PoolClient, input: RecordCrmActivityInput): Promise<void> {
  await client.query(
    `INSERT INTO crm_activity_events (tenant_id, client_id, contact_id, event_type, actor_user_id, actor_kind, detail)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
    [input.tenantId, input.clientId, input.contactId, input.eventType, input.actorUserId, input.actorKind ?? 'user', JSON.stringify(input.detail ?? {})],
  );
}
