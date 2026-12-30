/** A pool or a transaction client (only plain-text queries are used). */
type Runner = { query: (text: string, params?: unknown[]) => Promise<{ rowCount: number | null }> };

/**
 * saas-ES — the ONE rule for «Conectada». A connection that passed the checks
 * (`verification_pending`) becomes `connected` only when BOTH are true:
 *
 *   1. the test send was confirmed (`send_verified_at`) — the number can send;
 *   2. a real person's signed message reached MAI after the last successful check
 *      (`webhook_verified_at` >= `last_verified_at`) — the entry works. Meta's own official account
 *      never counts (src/inboxChannels/metaOfficialSender.ts): its message is not even registered.
 *
 * Either can come first: the entry (src/inboxChannels/ingress.ts) records 2 and calls this; the
 * «¿Te llegó?» answer (src/connections/whatsapp.ts confirmConnectionTest) records 1 and calls this.
 * Found in staging (2026-12-16): Meta's welcome message alone moved a new connection to «Conectada»
 * and the test send was skipped. Atomic and idempotent; returns true when it changed the state now.
 */
export async function promoteToConnected(db: Runner, accountId: string): Promise<boolean> {
  const r = await db.query(
    `UPDATE inbox_channel_accounts
        SET state = 'connected', connected_at = COALESCE(connected_at, now()), disconnected_at = NULL,
            issue = NULL, updated_at = now()
      WHERE id = $1 AND state = 'verification_pending'
        AND send_verified_at IS NOT NULL
        AND last_verified_at IS NOT NULL AND webhook_verified_at IS NOT NULL
        AND webhook_verified_at >= date_trunc('second', last_verified_at)`,
    [accountId],
  );
  if (!r.rowCount) return false;
  await db.query(`UPDATE inbox_channel_onboarding SET status = 'completed', step = 5, error = NULL, updated_at = now()
                   WHERE account_id = $1 AND status = 'verification_pending'`, [accountId]);
  return true;
}
