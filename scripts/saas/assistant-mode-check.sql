-- saas-2.6 — who answers each client's WhatsApp. READ ONLY. Counts only (no names, no ids).
-- A client without a row in client_assistant_settings is on 'n8n'. Run after migration 1851400000000.
-- Production until piece 3.4: expect not_on_n8n = 0.
BEGIN READ ONLY;

SELECT
  (SELECT count(*) FROM clients cl WHERE NOT cl.is_default)                                         AS clients,
  (SELECT count(*) FROM clients cl LEFT JOIN client_assistant_settings s ON s.client_id = cl.id AND s.tenant_id = cl.tenant_id
    WHERE NOT cl.is_default AND COALESCE(s.mode, 'n8n') = 'n8n')                                     AS on_n8n,
  (SELECT count(*) FROM client_assistant_settings s WHERE s.mode = 'shadow')                         AS on_shadow,
  (SELECT count(*) FROM client_assistant_settings s WHERE s.mode = 'mai')                            AS on_mai,
  (SELECT count(*) FROM client_assistant_settings s WHERE s.mode <> 'n8n')                           AS not_on_n8n,
  (SELECT count(*) FROM client_assistant_settings)                                                   AS settings_rows,
  (SELECT count(*) FROM client_assistant_settings_audit WHERE outcome = 'applied')                   AS changes_applied,
  (SELECT count(*) FROM client_assistant_settings_audit WHERE outcome = 'refused')                   AS changes_refused;

ROLLBACK;
