# Meta coexistence webhook fixtures (saas-ES PR 3a)

Shapes copied from Meta's webhook references (checked 2026-12-16):
`…/whatsapp/webhooks/reference/history`, `…/smb_app_state_sync`, `…/smb_message_echoes`,
the coexistence onboarding page (131060) and the error-codes page (sync answers).

Synthetic data only: no real number, name or message. Placeholders are replaced by the tests:
`{{WABA}}`, `{{PHONE_ID}}`, `{{BUSINESS}}` (the business's number, digits), `{{CUSTOMER}}`,
`{{CUSTOMER2}}`, `{{TS}}` (now, unix seconds), `{{TS_OLD}}` (an old message time), `{{ID}}` (unique per load).

Edits and deletions (saas-ES follow-up, 2026-12-20): `history-edits.json`, `history-edits-final.json` and
`live-edit.json` use the `edit` / `revoke` shape of the `messages` and `smb_message_echoes` references
(`{type, edit: {original_message_id, message}}`, `{type, revoke: {original_message_id}}`); a real staging
history import showed old edits arrive in the history with `type: "edit"`. Extra placeholders:
`{{CUST_ORIG}}`, `{{TEAM_ORIG}}`, `{{LATER_ORIG}}`, `{{ORIGINAL}}` (message ids), `{{TS_OLD_1}}`…`{{TS_OLD_3}}`,
`{{TS_OLDER}}` (old times, in order).
