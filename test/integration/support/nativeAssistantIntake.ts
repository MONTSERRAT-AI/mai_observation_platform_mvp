import { randomUUID } from 'node:crypto';
import { withTransaction } from '../../../src/db/client.js';
import { enqueueNativeAssistantMessage, markNativeConversationPending, nativeAssistantCanStart } from '../../../src/db/repositories/nativeAssistant.js';
import { ingestMetaEvent } from '../../../src/inboxChannels/ingress.js';
import type { MetaInboundMessage } from '../../../src/inboxChannels/webhook.js';

/**
 * TEST-ONLY. saas-2.5 retired the native-assistant prototype's intake from the live entry (design
 * saas-1 §2: its n8n leg is retired; the entry never starts a bot reply). The prototype's own
 * machinery (claims, model-call reservations, ledgers, sends, receipts) stays until phase 7 deletes
 * it, so its tests reproduce here exactly what the entry used to do AFTER registering a message:
 * a recent text from an allowed recipient enqueues a job; anything else leaves a `bot` conversation
 * pending for a person.
 */
export async function prototypeIntake(accountId: string, externalMessageId: string): Promise<void> {
  await withTransaction(async (db) => {
    const m = (await db.query<{ id: string; tenant_id: string; client_id: string; conversation_id: string; content_type: string; text: string | null; occurred_at: Date; recipient_address: string }>(
      `SELECT m.id, m.tenant_id, cc.client_id, m.conversation_id, m.content_type, m.text, m.occurred_at, cc.recipient_address
         FROM handoff_messages m JOIN inbox_channel_conversations cc ON cc.conversation_id = m.conversation_id AND cc.account_id = $1
        WHERE m.external_message_id = $2`, [accountId, externalMessageId])).rows[0];
    if (!m) return;
    if ((await db.query('SELECT 1 FROM native_assistant_jobs WHERE inbound_message_id = $1', [m.id])).rowCount) return; // a redelivery
    const recent = m.occurred_at.getTime() >= Date.now() - 15 * 60_000;
    const start = m.content_type === 'text' && recent && (await nativeAssistantCanStart(db, accountId, m.recipient_address));
    if (!start) { await markNativeConversationPending(db, m.tenant_id, m.conversation_id, 'assistant_unavailable'); return; }
    await enqueueNativeAssistantMessage(db, {
      tenantId: m.tenant_id, clientId: m.client_id, channelAccountId: accountId, conversationId: m.conversation_id,
      inboundMessageId: m.id, occurredAt: m.occurred_at, contentType: m.content_type, text: m.text ?? '',
    });
  });
}

/** A live text event in the new parser's shape, from a phone sender. */
export function syntheticInbound(a: { phone: string; waba: string }, opts: { text?: string; type?: string; from?: string; externalId?: string; occurredAt?: Date } = {}): MetaInboundMessage {
  const from = opts.from ?? '573000000001';
  return {
    kind: 'message', phoneNumberId: a.phone, wabaId: a.waba, externalId: opts.externalId ?? 'wamid.synthetic-' + randomUUID(),
    sender: { conversationRef: from, identities: [{ kind: 'phone', value: from }], name: 'Synthetic person', username: null },
    type: opts.type ?? 'text', text: opts.text ?? '¿Cuánto cuesta el corte?', occurredAt: opts.occurredAt ?? new Date(Date.now() - 1000),
    referral: null, details: {}, contextMessageId: null,
  };
}

/** What the entry + the retired intake did together for one event. */
export async function deliverToPrototype(a: { id: string; phone: string; waba: string }, event: MetaInboundMessage): Promise<string> {
  const outcome = await ingestMetaEvent(event);
  await prototypeIntake(a.id, event.externalId);
  return outcome;
}
