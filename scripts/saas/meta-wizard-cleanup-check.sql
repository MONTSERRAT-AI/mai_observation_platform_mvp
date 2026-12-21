-- Meta wizard rows cleanup — BEFORE / AFTER check. READ ONLY. Counts, states and fixed ids only.
-- Targets: src/saas/metaWizardCleanup.ts (NOV20_WIZARD_ROWS); test/unit/saasMetaWizardCleanup.test.ts
-- fails if these ids drift from the module. Before the cleanup expect 2 / 2 and no references;
-- after, 0 / 0 and the other_* counts unchanged.
BEGIN READ ONLY;

SELECT a.id AS account, cl.name AS client, a.state, a.origin, a.transport,
       (a.external_account_id IS NOT NULL) AS has_phone_id, (a.access_token_encrypted IS NOT NULL) AS has_token,
       to_char(a.created_at AT TIME ZONE 'America/Bogota', 'YYYY-MM-DD HH24:MI:SS') AS created_bogota,
       (SELECT count(*) FROM inbox_channel_onboarding o WHERE o.account_id = a.id) AS wizard_rows
  FROM inbox_channel_accounts a JOIN clients cl ON cl.id = a.client_id AND cl.tenant_id = a.tenant_id
 WHERE a.id IN ('efcfe640-5a69-461d-9aff-93cec459af59', '82be9cf7-a9ba-45fa-bbac-58e7c2658b1d')
 ORDER BY a.created_at;

WITH t(id) AS (VALUES ('efcfe640-5a69-461d-9aff-93cec459af59'::uuid), ('82be9cf7-a9ba-45fa-bbac-58e7c2658b1d'::uuid))
SELECT
  (SELECT count(*) FROM inbox_channel_accounts WHERE id IN (SELECT id FROM t)) AS target_accounts,
  (SELECT count(*) FROM inbox_channel_onboarding
    WHERE id IN ('63e52d61-ca04-46c1-a033-522672aba966', '5fc0c1ba-7966-41d7-9905-139a655af91a')) AS target_wizard_rows,
  ((SELECT count(*) FROM agent_turns WHERE channel_account_id IN (SELECT id FROM t))
   + (SELECT count(*) FROM conversations WHERE channel_account_id IN (SELECT id FROM t))
   + (SELECT count(*) FROM entry_watch_state WHERE account_id IN (SELECT id FROM t))
   + (SELECT count(*) FROM inbox_channel_app_contacts WHERE account_id IN (SELECT id FROM t))
   + (SELECT count(*) FROM inbox_channel_coexistence WHERE account_id IN (SELECT id FROM t))
   + (SELECT count(*) FROM inbox_channel_connection_log WHERE account_id IN (SELECT id FROM t))
   + (SELECT count(*) FROM inbox_channel_conversations WHERE account_id IN (SELECT id FROM t))
   + (SELECT count(*) FROM inbox_channel_events WHERE account_id IN (SELECT id FROM t))
   + (SELECT count(*) FROM inbox_channel_pending_updates WHERE account_id IN (SELECT id FROM t))
   + (SELECT count(*) FROM inbox_channel_sync_events WHERE account_id IN (SELECT id FROM t))
   + (SELECT count(*) FROM inbox_official_templates WHERE account_id IN (SELECT id FROM t))
   + (SELECT count(*) FROM inbox_template_attempts WHERE account_id IN (SELECT id FROM t))
   + (SELECT count(*) FROM inbox_template_catalogs WHERE account_id IN (SELECT id FROM t))
   + (SELECT count(*) FROM native_assistant_accounts WHERE channel_account_id IN (SELECT id FROM t))
   + (SELECT count(*) FROM native_assistant_ai_usage WHERE channel_account_id IN (SELECT id FROM t))
   + (SELECT count(*) FROM native_assistant_charge_reconciliations WHERE channel_account_id IN (SELECT id FROM t))
   + (SELECT count(*) FROM native_assistant_delivery_usage WHERE channel_account_id IN (SELECT id FROM t))
   + (SELECT count(*) FROM native_assistant_execution_usage WHERE channel_account_id IN (SELECT id FROM t))
   + (SELECT count(*) FROM native_assistant_jobs WHERE channel_account_id IN (SELECT id FROM t))
   + (SELECT count(*) FROM whatsapp_signup_sessions WHERE account_id IN (SELECT id FROM t))
   + (SELECT count(*) FROM whatsapp_template_catalog_state WHERE account_id IN (SELECT id FROM t))) AS references_elsewhere,
  (SELECT count(*) FROM inbox_channel_accounts WHERE id NOT IN (SELECT id FROM t)) AS other_accounts,
  (SELECT count(*) FROM inbox_channel_onboarding
    WHERE id NOT IN ('63e52d61-ca04-46c1-a033-522672aba966', '5fc0c1ba-7966-41d7-9905-139a655af91a')) AS other_wizard_rows;

ROLLBACK;
