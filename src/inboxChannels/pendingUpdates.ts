import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { encrypt, decrypt } from '../crypto.js';
import { insertConnectionLog } from '../db/repositories/whatsappConnections.js';
import { registerMessageUpdateIn } from '../messaging/register.js';
import { metaObject as obj } from './coexistenceWebhook.js';

/**
 * saas-ES coexistence follow-up (operator, 2026-12-20): an edit or a deletion made on WhatsApp whose
 * original message MAI does not have (yet) is NEVER dropped in silence and NEVER becomes a new message.
 *  - It waits in inbox_channel_pending_updates (encrypted: an edit carries the new text) and is applied
 *    onto its original the moment that message is imported (history or echo) — see applyHeldUpdates.
 *  - When it still has no original — an echo after its retries, a live customer edit, or a history edit
 *    once the history is complete — a notice is left in the connection's history, once per update.
 * Applying always goes through registerMessageUpdateIn (src/messaging/register.ts): the original text is
 * kept and the change goes to metadata.whatsapp_update, which the Inbox shows («Editado» /
 * «Mensaje eliminado»).
 */

export interface UpdateFacts {
  updateId: string; originalMessageId: string; action: 'edit' | 'revoke';
  text: string | null; contentType: string | null; occurredAt: Date;
}
export type UpdateSender = 'user' | 'human_agent';
export type HeldOrigin = 'history' | 'app_echo' | 'live';

interface Account { id: string; tenant_id: string; client_id: string }

const nativeNamespace = (account: Account) => `inbox-channel:${account.id}`;

/** An edit/revoke message in Meta's shape (webhook, echo or history), or null when it is malformed. */
export function updateFacts(message: Record<string, unknown>, occurredAt: Date): UpdateFacts | null {
  const action = message.type === 'edit' || message.type === 'revoke' ? message.type : null;
  if (!action || typeof message.id !== 'string' || !message.id || message.id.length > 240) return null;
  const update = obj(message[action]);
  const original = update.original_message_id;
  if (typeof original !== 'string' || !original || original.length > 240) return null;
  const replacement = obj(update.message);
  const contentType = action === 'edit' && typeof replacement.type === 'string' ? replacement.type.slice(0, 30) : null;
  const body = contentType ? obj(replacement[contentType]) : {};
  const text = action === 'revoke' ? null
    : typeof body.body === 'string' ? body.body.slice(0, 16_000)
    : typeof body.caption === 'string' ? body.caption.slice(0, 16_000) : null;
  return { updateId: message.id, originalMessageId: original, action, text, contentType, occurredAt };
}

/** Onto the original in the connection's own threads. False = the original is not there. */
export async function applyUpdate(db: PoolClient, account: Account, address: string, f: UpdateFacts, sender: UpdateSender): Promise<boolean> {
  const r = await registerMessageUpdateIn(db, {
    tenantId: account.tenant_id, threadNamespace: nativeNamespace(account), conversationRef: address,
    originalMessageId: f.originalMessageId, updateId: f.updateId, action: f.action, text: f.text,
    contentType: f.contentType, occurredAt: f.occurredAt, originalSender: sender,
  });
  return r.status !== 'original_not_found';
}

/** Keep an update until its original arrives. Idempotent by the update's own id. */
export async function holdUpdate(db: PoolClient, account: Account, address: string, f: UpdateFacts, sender: UpdateSender, origin: HeldOrigin): Promise<void> {
  await db.query(
    `INSERT INTO inbox_channel_pending_updates(account_id,tenant_id,client_id,conversation_ref,original_message_id,update_id,original_sender,action,origin,payload_encrypted,occurred_at)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT(account_id,update_id) DO NOTHING`,
    [account.id, account.tenant_id, account.client_id, address.slice(0, 200), f.originalMessageId, f.updateId, sender, f.action, origin,
      f.action === 'edit' ? encrypt(JSON.stringify({ text: f.text, contentType: f.contentType })) : null, f.occurredAt],
  );
}

/** A message was just imported: apply the updates waiting for it, oldest first, then forget them. */
export async function applyHeldUpdates(db: PoolClient, account: Account, address: string, messageId: string, sender: UpdateSender): Promise<number> {
  const held = (await db.query<{ update_id: string; action: 'edit' | 'revoke'; payload_encrypted: string | null; occurred_at: Date }>(
    `DELETE FROM inbox_channel_pending_updates WHERE account_id=$1 AND original_message_id=$2 AND conversation_ref=$3 AND original_sender=$4
      RETURNING update_id, action, payload_encrypted, occurred_at`,
    [account.id, messageId, address, sender])).rows.sort((a, b) => a.occurred_at.getTime() - b.occurred_at.getTime());
  for (const h of held) {
    const p = h.payload_encrypted ? obj(JSON.parse(decrypt(h.payload_encrypted))) : {};
    await applyUpdate(db, account, address, {
      updateId: h.update_id, originalMessageId: messageId, action: h.action, occurredAt: h.occurred_at,
      text: typeof p.text === 'string' ? p.text : null, contentType: typeof p.contentType === 'string' ? p.contentType : null,
    }, sender);
  }
  return held.length;
}

const NOTICE_TEXT: Record<HeldOrigin, (n: number) => string> = {
  app_echo: (n) => `${n === 1 ? 'Una edición o un borrado hecho' : `${n} ediciones o borrados hechos`} desde WhatsApp Business ${n === 1 ? 'apunta' : 'apuntan'} a un mensaje que MAI no tiene (por ejemplo, uno enviado antes de conectar o que Meta no reenvió). Quedó guardado y se aplica si ese mensaje llega.`,
  live: (n) => `${n === 1 ? 'Un cliente editó o borró un mensaje' : `${n} ediciones o borrados de clientes apuntan a mensajes`} que MAI no tiene (por ejemplo, uno enviado antes de conectar). Quedó guardado y se aplica si ese mensaje llega con el historial.`,
  history: (n) => `${n === 1 ? 'Una edición o un borrado del historial importado apunta' : `${n} ediciones o borrados del historial importado apuntan`} a mensajes que no llegaron con el historial (por ejemplo, más antiguos que lo que Meta comparte). No se crearon mensajes nuevos.`,
};

/**
 * Leave ONE notice in the connection's history for the updates of this origin still waiting and not
 * yet noticed (no customer text: counts and Meta ids only). Returns how many it covered.
 */
export async function noticeHeldUpdates(db: PoolClient, account: Account, origin: HeldOrigin): Promise<number> {
  const rows = (await db.query<{ update_id: string; action: string }>(
    `UPDATE inbox_channel_pending_updates SET noticed_at=now() WHERE account_id=$1 AND origin=$2 AND noticed_at IS NULL RETURNING update_id, action`,
    [account.id, origin])).rows;
  if (!rows.length) return 0;
  await insertConnectionLog({
    tenantId: account.tenant_id, clientId: account.client_id, accountId: account.id, runId: randomUUID(),
    source: 'whatsapp_app', step: null, ok: null, code: 'update_without_original', reason: NOTICE_TEXT[origin](rows.length),
    detail: { origin, count: rows.length, edits: rows.filter((r) => r.action === 'edit').length, deletions: rows.filter((r) => r.action === 'revoke').length,
      updateIds: rows.slice(0, 20).map((r) => r.update_id) },
    actorUserId: null,
  }, db);
  return rows.length;
}
