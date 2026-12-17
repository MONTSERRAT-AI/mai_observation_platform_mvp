# Meta coexistence webhook fixtures (saas-ES PR 3a)

Shapes copied from Meta's webhook references (checked 2026-12-16):
`…/whatsapp/webhooks/reference/history`, `…/smb_app_state_sync`, `…/smb_message_echoes`,
the coexistence onboarding page (131060) and the error-codes page (sync answers).

Synthetic data only: no real number, name or message. Placeholders are replaced by the tests:
`{{WABA}}`, `{{PHONE_ID}}`, `{{BUSINESS}}` (the business's number, digits), `{{CUSTOMER}}`,
`{{CUSTOMER2}}`, `{{TS}}` (now, unix seconds), `{{TS_OLD}}` (an old message time), `{{ID}}` (unique per load).
