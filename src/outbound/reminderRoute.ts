// SQL fragments for the scheduler, pending queue and send-time check. Scope every
// decision to the owner of the trigger (alias t). A failed or missing connection
// is NOT the same as the brief interval before first verification.
export const TRANSITION_ONLY = `EXISTS (
  SELECT 1 FROM inbox_channel_accounts a
   WHERE a.tenant_id=t.tenant_id AND a.client_id=t.client_id
     AND a.kind='whatsapp' AND a.transport='meta'
   HAVING count(*) = 1 AND bool_and(a.state='verification_pending'
     AND a.send_verified_at IS NOT NULL AND a.webhook_verified_at IS NULL)
)`;

export const INTERNAL_REMINDER = `(t.kind='scheduled' AND t.whatsapp_template IS NOT NULL
  AND EXISTS (SELECT 1 FROM client_assistant_settings s
    WHERE s.tenant_id=t.tenant_id AND s.client_id=t.client_id AND s.mode='mai')
  AND NOT (${TRANSITION_ONLY}))`;
