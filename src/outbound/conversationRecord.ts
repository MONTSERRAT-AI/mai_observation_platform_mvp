import { query, withTransaction } from '../db/client.js';
import { getOrCreateConversation, insertMessage } from '../db/repositories/handoff.js';
import { associateChannelConversation } from '../db/repositories/inboxChannels.js';
import { isClientModuleEnabled } from '../db/repositories/clientModules.js';
import { linkConversationToContactIfUnlinked } from '../db/repositories/contacts.js';
import { isQuarantinedRef, isSentinelIdentifier } from '../identity/sentinel.js';
import { logger } from '../logger.js';
import { publicId } from './constants.js';
import { renderTemplateText } from './whatsapp.js';
import { ownerJoin, ownerClientIdOf } from '../conversations/owner.js';

/**
 * rem-2 — A SENT WHATSAPP TEMPLATE BECOMES PART OF THE CONVERSATION.
 *
 * When a delivery whose trigger carries a `whatsapp_template` succeeds AND the receiver answered
 * with an `external_id` (the WhatsApp message id, "wamid…"), MAI writes what the customer received —
 * the approved body with its {{n}} filled in exactly as sent — as an outbound message in that
 * contact's WhatsApp conversation. So the Inbox shows it, and the bot (whose history is MAI's
 * /api/handoff/v1/context) knows about it when the customer answers.
 *
 *   sender   'bot' + status 'sent' — the only outbound kinds the bot's history accepts (its n8n
 *            validator throws on any other sender). The Inbox shows the author from metadata.
 *   author   «Recordatorio automático» (metadata.author_label, kind 'automated_message').
 *   key      external_message_id = the wamid → (conversation, wamid) is UNIQUE, so a retry, a
 *            receiver answering "duplicate", or the same wamid ingested later never writes twice.
 *   never    a test send; a delivery without a wamid; a contact without an Inbox conversation and no
 *            workflow to open one under; a client without the Inbox module.
 *
 * WHICH CONVERSATION (conversations are keyed by workflow + conversation_ref = the customer's wa_id,
 * or their BSUID when there is no phone — exactly the `to`/`recipient` MAI addressed):
 *   1. a conversation of this client keyed on that address (or already linked to the contact) —
 *      the one keyed on the address first, then the contact's, then the most recent;
 *   2. none → open it under the client's most active workflow (the live bot) on that address, and
 *      link it to the contact if it is unlinked. No workflow with conversations → not recorded.
 *
 * saas-4A-4 — SENT BY MAI THROUGH THE CONNECTION (`via`): the conversation is the connection's thread
 * (its thread_namespace — Gallery's workflow namespace — or its own `inbox-channel:<id>`) on that
 * address, opened there when missing (never under «the most active workflow»), and linked to the
 * connection, so the customer's answer and the Inbox reply stay on the same thread.
 *
 * FAIL-SAFE: called after the delivery's outcome is committed; any error is logged and swallowed —
 * recording the message must never change a delivery's status or trigger a resend.
 */

export const AUTOMATED_AUTHOR_LABEL = 'Recordatorio automático';

/** What the customer received, as text: header (if any) + the body with the sent params. PURE. */
export function renderSentTemplate(template: unknown, message: unknown): string | null {
  if (!template || typeof template !== 'object' || !message || typeof message !== 'object') return null;
  const t = template as Record<string, unknown>;
  if (typeof t.body_text !== 'string' || t.body_text.trim() === '') return null;
  const tpl = (message as Record<string, unknown>).template as Record<string, unknown> | undefined;
  const components = Array.isArray(tpl?.components) ? (tpl!.components as Record<string, unknown>[]) : [];
  // The SENT parameters, in order; a NAMED one (WA-1) also carries its parameter_name.
  const sent = (type: string) => {
    const c = components.find((x) => x && x.type === type);
    const ps = Array.isArray(c?.parameters) ? (c!.parameters as Record<string, unknown>[]) : [];
    return {
      names: ps.map((p) => ({ name: p && typeof p.parameter_name === 'string' ? p.parameter_name : undefined })),
      texts: ps.map((p) => (p && typeof p.text === 'string' ? p.text : '')),
    };
  };
  const body = sent('body');
  const rendered = renderTemplateText(t.body_text, body.names, body.texts).trim();
  const head = sent('header');
  const header = typeof t.header_text === 'string' ? renderTemplateText(t.header_text, head.names, head.texts).trim() : '';
  return header ? `${header}\n${rendered}` : rendered;
}

/** The address the Cloud API message went to (`to` digits or `recipient` BSUID), or null. PURE. */
export function sentAddress(message: unknown): string | null {
  if (!message || typeof message !== 'object') return null;
  const m = message as Record<string, unknown>;
  const v = typeof m.to === 'string' && m.to.trim() ? m.to : typeof m.recipient === 'string' ? m.recipient : '';
  const s = v.trim();
  return s && !isSentinelIdentifier(s) && !isQuarantinedRef(s) ? s : null;
}

export interface SentDelivery {
  id: string;
  tenant_id: string;
  client_id: string;
  trigger_id: string | null;
  is_test: boolean;
  payload: Record<string, unknown> | null;
  entity_type: string | null;
  entity_id: string | null;
}

export type RecordResult =
  | { recorded: true; messageId: string; deduped: boolean; conversationId: string }
  | { recorded: false; reason: string };

/** Record a succeeded WhatsApp-template delivery in the contact's conversation. Never throws. */
export interface SentVia {
  accountId: string;
  namespace: string;
}

export async function recordSentWhatsapp(d: SentDelivery, externalId: string | null, via?: SentVia): Promise<RecordResult> {
  try {
    return await record(d, externalId, via);
  } catch (err) {
    logger.warn({ err: String(err), deliveryId: d.id, clientId: d.client_id }, 'rem-2: recording the sent WhatsApp message failed; delivery unaffected');
    return { recorded: false, reason: 'error' };
  }
}

async function record(d: SentDelivery, externalId: string | null, via?: SentVia): Promise<RecordResult> {
  if (d.is_test) return { recorded: false, reason: 'test' };
  const wamid = (externalId ?? '').trim();
  if (!wamid) return { recorded: false, reason: 'no_external_id' };
  if (!d.trigger_id || !d.payload) return { recorded: false, reason: 'no_payload' };
  const data = d.payload.data as Record<string, unknown> | undefined;
  const whatsapp = data?.whatsapp as Record<string, unknown> | undefined;
  if (!whatsapp?.message) return { recorded: false, reason: 'no_whatsapp' };

  // Deleted triggers included: the message WAS sent, so it belongs in the conversation.
  const trig = await query<{ whatsapp_template: unknown }>(
    `SELECT whatsapp_template FROM outbound_triggers WHERE tenant_id = $1 AND client_id = $2 AND id = $3`,
    [d.tenant_id, d.client_id, d.trigger_id],
  );
  const text = renderSentTemplate(trig.rows[0]?.whatsapp_template, whatsapp.message);
  if (!text) return { recorded: false, reason: 'no_template' };
  const address = sentAddress(whatsapp.message);
  if (!address) return { recorded: false, reason: 'no_address' };

  if (!(await isClientModuleEnabled(d.tenant_id, d.client_id, 'inbox'))) return { recorded: false, reason: 'inbox_off' };

  // The appointment (scheduled deliveries carry it; event deliveries via their event) → its contact.
  const appt = await query<{ contact_id: string | null }>(
    `SELECT a.contact_id
       FROM appointments a
      WHERE a.tenant_id = $1 AND a.client_id = $2
        AND a.id = COALESCE(
              CASE WHEN $3::text = 'appointment' THEN $4::uuid END,
              (SELECT e.entity_id::uuid FROM outbound_deliveries dd
                 JOIN outbound_events e ON e.id = dd.event_id AND e.tenant_id = dd.tenant_id
                WHERE dd.id = $5 AND e.entity_type = 'appointment'))`,
    [d.tenant_id, d.client_id, d.entity_type, d.entity_type === 'appointment' ? d.entity_id : null, d.id],
  );
  const contactId = appt.rows[0]?.contact_id ?? null;
  if (!contactId) return { recorded: false, reason: 'no_contact' };

  if (via) {
    const conv = await getOrCreateConversation(d.tenant_id, via.namespace, address);
    await linkConversationToContactIfUnlinked(d.tenant_id, conv.id, contactId);
    try {
      await withTransaction((c) => associateChannelConversation(c, { tenantId: d.tenant_id, clientId: d.client_id, accountId: via.accountId, conversationId: conv.id, recipientAddress: address }));
    } catch (err) {
      logger.warn({ err: String(err), deliveryId: d.id }, 'saas-4A-4: linking the reminder thread to the connection failed; message still recorded');
    }
    return insert(d, conv.id, text, wamid);
  }

  const existing = await query<{ id: string; contact_id: string | null }>(
    `SELECT c.id, c.contact_id
       FROM conversations c
      WHERE c.tenant_id = $1 AND (c.conversation_ref = $3 OR c.contact_id = $4)
        AND ${ownerClientIdOf('c')} = $2
      ORDER BY (c.conversation_ref = $3 AND (c.contact_id IS NULL OR c.contact_id = $4)) DESC,
               (c.contact_id = $4) DESC, c.last_message_at DESC NULLS LAST, c.created_at DESC
      LIMIT 1`,
    [d.tenant_id, d.client_id, address, contactId],
  );
  let conversationId = existing.rows[0]?.id ?? null;
  if (!conversationId) {
    const wf = await query<{ n8n_workflow_id: string }>(
      `SELECT c.n8n_workflow_id
         FROM conversations c
         ${ownerJoin('c')}
        WHERE c.tenant_id = $1 AND own.via = 'workflow' AND own.client_id = $2
        GROUP BY c.n8n_workflow_id
        ORDER BY max(c.last_message_at) DESC NULLS LAST, count(*) DESC
        LIMIT 1`,
      [d.tenant_id, d.client_id],
    );
    const workflowRef = wf.rows[0]?.n8n_workflow_id;
    if (!workflowRef) return { recorded: false, reason: 'no_workflow' };
    const conv = await getOrCreateConversation(d.tenant_id, workflowRef, address);
    await linkConversationToContactIfUnlinked(d.tenant_id, conv.id, contactId);
    conversationId = conv.id;
  }

  return insert(d, conversationId, text, wamid);
}

async function insert(d: SentDelivery, conversationId: string, text: string, wamid: string): Promise<RecordResult> {
  const { message, deduped } = await insertMessage({
    tenantId: d.tenant_id,
    conversationId,
    sender: 'bot',
    text,
    contentType: 'text',
    externalMessageId: wamid,
    status: 'sent',
    occurredAt: new Date(),
    metadata: {
      kind: 'automated_message',
      author_label: AUTOMATED_AUTHOR_LABEL,
      delivery_id: publicId('dlv', d.id),
      trigger_id: publicId('trg', d.trigger_id!),
    },
  });
  return { recorded: true, messageId: message.id, deduped, conversationId };
}
