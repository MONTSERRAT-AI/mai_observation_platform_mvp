import { query } from '../db/client.js';
import { insertMessage } from '../db/repositories/handoff.js';
import { getChannelAccount, getConversationChannel, getConversationRecipient } from '../db/repositories/inboxChannels.js';
import { engineRecipientAllowed, fetchForWhatsappConnection, isEgressBlockedError, STAGING_BLOCKED_CODE } from '../egress.js';
import { appSecretProof, readMetaBaseConfiguration, type MetaBaseConfiguration } from '../inboxChannels/meta.js';
import { metaRecipient } from '../inboxChannels/recipient.js';
import { metaTextBody, readMetaTextResponse, type ChannelTextResult } from '../inboxChannels/sendText.js';
import { noteCoexistenceSendFailure } from '../connections/coexistenceHealth.js';
import type { PresenceResult, ReplySender, SendResult } from './agent.js';
import type { ClaimedTurn } from './queue.js';
import { paceWhatsappSend } from '../connections/sendPace.js';

/**
 * saas-3.4c — THE engine's reply sender (design saas-1 §2 «una sola salida», §6.2 R4, §13.6): the
 * bot's text goes out through the client's own WhatsApp connection, the same Graph «send text» call
 * and the same answer rules as the Inbox's human send (src/inboxChannels/sendText.ts).
 *
 *  - The connection is the conversation's channel (the channel link → a connected Meta
 *    WhatsApp account of THIS client). A conversation without one cannot be answered by the engine.
 *  - Before the call the reply is stored in the Inbox as a bot message «sending» (one row, never
 *    re-sent); after it: «sent» with Meta's id, or «failed» with the reason. An answer that proves
 *    nothing (timeout, cut connection, malformed success) is «failed / send_outcome_unknown» and the
 *    turn ends «unknown» — never retried, because Meta may already have delivered it. Meta's own
 *    delivery receipt later reconciles that row (our id travels in biz_opaque_callback_data).
 *  - R4: «visto» + «escribiendo» on the turn's newest customer message (it marks the earlier ones
 *    too), renewed by the runtime every 20 s.
 *  - Staging (src/egress.ts): the Graph call only for a phone id in STAGING_META_PHONE_ALLOW, and only
 *    to a recipient in STAGING_ENGINE_RECIPIENT_ALLOW — read receipts and «typing» included. A refused
 *    recipient is a definite «not sent», checked before anything is stored or called.
 *
 * saas-B: the recipient is the thread's address — phone digits (`to`) or, for a customer who writes
 * with a username and no visible phone, the BSUID (`recipient`, `to` omitted: src/inboxChannels/
 * recipient.ts). Only an address that is neither is refused (recipient_unsupported).
 */

const SEND_TIMEOUT_MS = 15_000;
const PRESENCE_TIMEOUT_MS = 5_000;

export interface WhatsappSenderOptions {
  /** Tests only: replaces the network after the egress decision. */
  fetcher?: typeof fetch;
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
}

interface EngineChannel {
  accountId: string;
  phoneNumberId: string;
  tokenEncrypted: string;
  recipient: string;
}

/**
 * The conversation's connected WhatsApp account of the turn's client, and its recipient — through the
 * channel repository (the only reader of the channel link; ownership stays in src/conversations/owner.ts).
 */
async function channelFor(turn: ClaimedTurn): Promise<EngineChannel | null> {
  const channel = await getConversationChannel(turn.tenantId, turn.clientId, turn.conversationId);
  if (!channel || channel.transport !== 'meta' || channel.kind !== 'whatsapp' || channel.state !== 'connected') return null;
  if (turn.channelAccountId && turn.channelAccountId !== channel.accountId) return null;
  const [account, recipient] = await Promise.all([
    getChannelAccount(turn.tenantId, turn.clientId, channel.accountId),
    getConversationRecipient(turn.tenantId, turn.clientId, turn.conversationId, channel.accountId),
  ]);
  if (!account || account.state !== 'connected' || !account.external_account_id || !account.access_token_encrypted || !recipient) return null;
  return { accountId: account.id, phoneNumberId: account.external_account_id, tokenEncrypted: account.access_token_encrypted, recipient };
}

type Prepared =
  | { ok: true; channel: EngineChannel; config: MetaBaseConfiguration; accessToken: string }
  | { ok: false; code: string; detail: string };

export class WhatsappReplySender implements ReplySender {
  private readonly env: NodeJS.ProcessEnv;
  private readonly now: () => Date;

  constructor(private readonly o: WhatsappSenderOptions = {}) {
    this.env = o.env ?? process.env;
    this.now = o.now ?? (() => new Date());
  }

  /** Everything that must hold before any row is stored or any call is made. */
  private async prepare(turn: ClaimedTurn): Promise<Prepared> {
    const config = readMetaBaseConfiguration(this.env);
    if (!config) return { ok: false, code: 'meta_not_configured', detail: 'Faltan las variables base de Meta en el servicio.' };
    const channel = await channelFor(turn);
    if (!channel) return { ok: false, code: 'channel_unavailable', detail: 'La conversación no tiene una conexión de WhatsApp conectada de este cliente.' };
    if (!metaRecipient(channel.recipient)) return { ok: false, code: 'recipient_unsupported', detail: 'El destinatario del hilo no es un teléfono ni un BSUID.' };
    if (!engineRecipientAllowed(channel.recipient, this.env)) {
      return { ok: false, code: 'recipient_not_allowed', detail: 'En staging, el motor solo envía a los teléfonos de prueba (STAGING_ENGINE_RECIPIENT_ALLOW).' };
    }
    const { decrypt } = await import('../crypto.js');
    return { ok: true, channel, config, accessToken: decrypt(channel.tokenEncrypted) };
  }

  private graphUrl(config: MetaBaseConfiguration, channel: EngineChannel, accessToken: string): URL {
    const url = new URL(`https://graph.facebook.com/${config.graphVersion}/${channel.phoneNumberId}/messages`);
    url.searchParams.set('appsecret_proof', appSecretProof(config.appSecret, accessToken));
    return url;
  }

  async send(input: { turn: ClaimedTurn; text: string; signal: AbortSignal }): Promise<SendResult> {
    const { turn } = input;
    const text = input.text;
    if (!text.trim() || text.length > 4096) return { ok: false, code: 'invalid_text', detail: 'La respuesta debe tener entre 1 y 4096 caracteres.' };
    const p = await this.prepare(turn);
    if (!p.ok) return { ok: false, code: p.code, detail: p.detail };

    // The one-shot claim: the reply is in the Inbox as «sending» before Meta is called.
    const { message } = await insertMessage({
      tenantId: turn.tenantId, conversationId: turn.conversationId, sender: 'bot', text, contentType: 'text',
      status: 'sending', occurredAt: this.now(), metadata: { engine_turn_id: turn.id },
    });

    let result: ChannelTextResult;
    try {
      await paceWhatsappSend(p.channel.phoneNumberId); // saas-ES 3d: under 20 messages per second per number
      const response = await fetchForWhatsappConnection(this.graphUrl(p.config, p.channel, p.accessToken), {
        method: 'POST',
        headers: { Authorization: `Bearer ${p.accessToken}`, 'Content-Type': 'application/json' },
        body: metaTextBody(p.channel.recipient, text, message.id),
        redirect: 'error',
        signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      }, p.channel.phoneNumberId, this.o.fetcher, this.env);
      result = await readMetaTextResponse(response);
    } catch (err) {
      result = isEgressBlockedError(err)
        ? { kind: 'rejected', code: STAGING_BLOCKED_CODE, error: 'Bloqueado: entorno de pruebas.' }
        : { kind: 'unknown', error: 'Se perdió la conexión al enviar; el resultado es desconocido.' };
    }

    if (result.kind === 'sent') {
      await query(`UPDATE handoff_messages SET status = 'sent', external_message_id = $3 WHERE id = $1 AND tenant_id = $2`,
        [message.id, turn.tenantId, result.externalId]);
      return { ok: true, replyMessageId: message.id };
    }
    // saas-ES 3b: a coexistence number whose send failed because it is disconnected counts at once.
    if (result.kind === 'rejected') {
      await noteCoexistenceSendFailure({ tenantId: turn.tenantId, clientId: turn.clientId, accountId: p.channel.accountId, metaCode: result.metaCode ?? null });
    }
    const code = result.kind === 'unknown' ? 'send_outcome_unknown' : result.code;
    await query(`UPDATE handoff_messages SET status = 'failed', failure_code = $3, failure_detail = $4 WHERE id = $1 AND tenant_id = $2`,
      [message.id, turn.tenantId, code, result.error.slice(0, 500)]);
    if (result.kind === 'rejected' && result.code === 'authorization_revoked') {
      await query(`UPDATE inbox_channel_accounts SET state = 'attention', issue = 'Meta revocó o venció la autorización. Vuelve a conectar la cuenta.', updated_at = now()
        WHERE tenant_id = $1 AND client_id = $2 AND id = $3 AND state = 'connected'`, [turn.tenantId, turn.clientId, p.channel.accountId]);
    }
    return { ok: false, code, detail: result.error, uncertain: result.kind === 'unknown', replyMessageId: message.id };
  }

  /** R4: «visto» on the turn's newest customer message + «escribiendo». Never throws. */
  async presence(input: { turn: ClaimedTurn }): Promise<PresenceResult> {
    try {
      const { turn } = input;
      if (!turn.cursorMessageId) return { ok: false, code: 'no_customer_text' };
      const m = await query<{ external_message_id: string | null }>(
        `SELECT external_message_id FROM handoff_messages WHERE id = $1 AND tenant_id = $2 AND conversation_id = $3`,
        [turn.cursorMessageId, turn.tenantId, turn.conversationId]);
      const wamid = m.rows[0]?.external_message_id;
      if (!wamid) return { ok: false, code: 'no_wamid' };
      const p = await this.prepare(turn);
      if (!p.ok) return { ok: false, code: p.code };
      await paceWhatsappSend(p.channel.phoneNumberId); // «visto» is a /messages POST too
      const response = await fetchForWhatsappConnection(this.graphUrl(p.config, p.channel, p.accessToken), {
        method: 'POST',
        headers: { Authorization: `Bearer ${p.accessToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ messaging_product: 'whatsapp', status: 'read', message_id: wamid, typing_indicator: { type: 'text' } }),
        redirect: 'error',
        signal: AbortSignal.timeout(PRESENCE_TIMEOUT_MS),
      }, p.channel.phoneNumberId, this.o.fetcher, this.env);
      await response.body?.cancel().catch(() => undefined);
      return response.ok ? { ok: true } : { ok: false, code: `meta_${response.status}` };
    } catch (err) {
      return { ok: false, code: isEgressBlockedError(err) ? STAGING_BLOCKED_CODE : 'network' };
    }
  }
}
