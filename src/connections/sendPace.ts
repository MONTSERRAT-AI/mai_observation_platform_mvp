import { query } from '../db/client.js';
import { logger } from '../logger.js';

/**
 * saas-ES PR 3d — THE sending pace of a WhatsApp number (docs/saas/saas-es-coexistencia.md §6).
 *
 * Meta fixes a coexistence number (the WhatsApp Business app connected to MAI) at 20 messages per
 * second. MAI keeps every number under PER_SECOND (15, with margin), whatever service sends:
 * the Inbox and the test send (Web), reminders (Worker), the assistant's replies and «visto» (Engine).
 * They share one counter in PostgreSQL per number and second (database clock), so the limit holds
 * across processes.
 *
 * Call it right before each POST to `{phone}/messages`. Rules:
 *  - under the limit: returns at once (one upsert);
 *  - over it: waits for the next second and tries again;
 *  - after MAX_WAIT_MS it lets the send go and logs it, because a reply is never held indefinitely;
 *  - fail-open: if the counter cannot be read, the send goes. The pacer must never be the reason a
 *    message is lost.
 * Never throws.
 */
export const PER_SECOND = 15;
export const MAX_WAIT_MS = 10_000;

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export async function paceWhatsappSend(
  phoneNumberId: string,
  opts: { perSecond?: number; maxWaitMs?: number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<{ waitedMs: number; paced: boolean }> {
  const limit = opts.perSecond ?? PER_SECOND;
  const maxWait = opts.maxWaitMs ?? MAX_WAIT_MS;
  const sleep = opts.sleep ?? realSleep;
  if (!/^[0-9]{1,80}$/.test(phoneNumberId)) return { waitedMs: 0, paced: false };
  let waitedMs = 0;
  for (;;) {
    let row: { sent: number; left_ms: number } | undefined;
    try {
      row = (await query<{ sent: number; left_ms: number }>(
        `INSERT INTO whatsapp_send_pace (phone_number_id, second, sent)
           VALUES ($1, date_trunc('second', clock_timestamp()), 1)
         ON CONFLICT (phone_number_id, second) DO UPDATE SET sent = whatsapp_send_pace.sent + 1
         RETURNING sent, GREATEST(0, 1000 - floor(extract(epoch FROM clock_timestamp() - second) * 1000))::int AS left_ms`,
        [phoneNumberId],
      )).rows[0];
    } catch {
      return { waitedMs, paced: false };
    }
    if (!row) return { waitedMs, paced: false };
    if (row.sent <= limit) {
      if (row.sent === 1) {
        // The first send of a second tidies this number's old rows (cheap: primary key range).
        await query(`DELETE FROM whatsapp_send_pace WHERE phone_number_id = $1 AND second < now() - interval '1 minute'`, [phoneNumberId]).catch(() => undefined);
      }
      return { waitedMs, paced: true };
    }
    if (waitedMs >= maxWait) {
      logger.warn({ event: 'whatsapp_send_pace_overflow', waitedMs }, 'send pace still full after the maximum wait; sending anyway');
      return { waitedMs, paced: false };
    }
    const ms = Math.max(20, row.left_ms + 5);
    await sleep(ms);
    waitedMs += ms;
  }
}
