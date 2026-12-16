import type { MigrationBuilder } from 'node-pg-migrate';

/**
 * saas-4A-4 — reminders sent by MAI straight to Meta (client on «mai» with a WhatsApp connection).
 *
 *  - outbound_deliveries.transport: how the CURRENT attempt leaves. NULL = the destination's webhook
 *    (n8n), exactly as every delivery so far; 'meta' = MAI's own Graph call through the connection.
 *    It is written before the call, so a worker that dies mid-send leaves a mark: a direct attempt
 *    that may already have reached the customer is NEVER sent again (dispatch.ts recoverStuck).
 *  - status 'unconfirmed' («Sin confirmar»): a direct attempt whose outcome cannot be known (no
 *    answer, cut connection, a success without a message id, or the worker died during it). Terminal:
 *    no automatic retry — one reminder too few beats two — and `reminder_failed` is raised.
 *
 * ADDITIVE ONLY: one nullable column and one CHECK widened. It writes no rows; the webhook path
 * (Gallery in production) never writes the column. Down: 'unconfirmed' rows become 'failed' (with
 * their reason kept) so the old constraint holds, then the column goes.
 */
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    ALTER TABLE outbound_deliveries ADD COLUMN transport text CHECK (transport IS NULL OR transport = 'meta');
    ALTER TABLE outbound_deliveries DROP CONSTRAINT outbound_deliveries_status_check;
    ALTER TABLE outbound_deliveries ADD CONSTRAINT outbound_deliveries_status_check
      CHECK (status IN ('pending', 'sending', 'succeeded', 'failed', 'expired', 'cancelled', 'unconfirmed'));
  `);
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    UPDATE outbound_deliveries SET status = 'failed' WHERE status = 'unconfirmed';
    ALTER TABLE outbound_deliveries DROP CONSTRAINT outbound_deliveries_status_check;
    ALTER TABLE outbound_deliveries ADD CONSTRAINT outbound_deliveries_status_check
      CHECK (status IN ('pending', 'sending', 'succeeded', 'failed', 'expired', 'cancelled'));
    ALTER TABLE outbound_deliveries DROP COLUMN transport;
  `);
}
