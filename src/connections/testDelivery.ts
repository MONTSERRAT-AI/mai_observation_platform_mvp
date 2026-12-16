import { query } from '../db/client.js';
import { deliveryFailure } from './checks.js';

/**
 * saas-ES follow-up — what Meta said AFTER accepting a message, kept where people look.
 *
 * Found in the staging sandbox (2026-12-16): the test send was accepted, Meta reported it `failed`
 * a second later (no payment method), the receipt reached MAI's entry — and MAI dropped it, because
 * receipts only reconciled Inbox messages. The Dueño then had to guess.
 *
 *  - The receipt of a TEST SEND (matched by Meta's message id in the connection log) is written on
 *    that log row: deliveryStatus / deliveryAt / deliveryErrorCode. A `failed` one, while the test is
 *    still waiting for «¿Te llegó?» (or was answered «No llegó»), becomes the row's result with Meta's
 *    reason. Failed is final; a receipt never moves a row backwards (read > delivered > sent).
 *  - Any `failed` receipt of this connection with Meta's payment code (131042) also marks the
 *    connection's sending capacity as 'payment_method', so the Dueño sees what to do even before the
 *    next health read.
 * Best effort: it never stops the receipt from being processed.
 */
export interface DeliveryReceipt {
  tenantId: string;
  accountId: string;
  messageId: string;
  status: 'sent' | 'delivered' | 'read' | 'failed';
  occurredAt: Date;
  errorCode: number | null;
}

export async function recordTestSendDelivery(e: DeliveryReceipt): Promise<{ testSend: boolean; capacityMarked: boolean }> {
  const failure = e.status === 'failed' ? deliveryFailure(e.errorCode) : null;
  const r = await query(
    `UPDATE inbox_channel_connection_log l SET
        detail = l.detail || jsonb_build_object('deliveryStatus', $4::text, 'deliveryAt', $5::text)
                 || CASE WHEN $6::int IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('deliveryErrorCode', $6::int) END,
        ok = CASE WHEN $4 = 'failed' AND (l.ok IS NULL OR l.code = 'not_received') THEN false ELSE l.ok END,
        code = CASE WHEN $4 = 'failed' AND (l.ok IS NULL OR l.code = 'not_received') THEN $7 ELSE l.code END,
        reason = CASE WHEN $4 = 'failed' AND (l.ok IS NULL OR l.code = 'not_received') THEN $8 ELSE l.reason END,
        resolved_at = CASE WHEN $4 = 'failed' AND l.ok IS NULL THEN now() ELSE l.resolved_at END
      WHERE l.tenant_id = $1 AND l.account_id = $2 AND l.source = 'test_send' AND l.detail->>'messageId' = $3
        AND COALESCE(l.detail->>'deliveryStatus', '') <> 'failed'
        AND (l.detail->>'deliveryAt' IS NULL OR l.detail->>'deliveryAt' <= $5)
        AND NOT ($4 IN ('sent', 'failed') AND COALESCE(l.detail->>'deliveryStatus', '') IN ('read', 'delivered'))
        AND NOT ($4 = 'delivered' AND COALESCE(l.detail->>'deliveryStatus', '') = 'read')`,
    [e.tenantId, e.accountId, e.messageId, e.status, e.occurredAt.toISOString(), e.errorCode,
      failure?.code.slice(0, 60) ?? null, failure?.reason.slice(0, 500) ?? null],
  );
  let capacityMarked = false;
  if (failure?.code === 'payment_method') {
    const c = await query(
      `UPDATE inbox_channel_accounts SET send_capacity = 'payment_method',
          send_capacity_detail = $3::jsonb, send_capacity_checked_at = now(), updated_at = now()
        WHERE tenant_id = $1 AND id = $2 AND send_capacity IS DISTINCT FROM 'payment_method'`,
      [e.tenantId, e.accountId, JSON.stringify([{ entity: 'MESSAGE', code: e.errorCode, description: 'Meta no entregó un mensaje por un problema con el método de pago.' }])],
    );
    capacityMarked = (c.rowCount ?? 0) > 0;
  }
  return { testSend: (r.rowCount ?? 0) > 0, capacityMarked };
}
