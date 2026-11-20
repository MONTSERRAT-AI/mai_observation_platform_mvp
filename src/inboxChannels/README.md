# Inbox channel connector activation

This module adds new account records and signed direct WhatsApp ingress. It does not import, replace, register, disconnect or reinterpret existing n8n/automation connections. Account identity is a separate `inbox_channel_conversations` association; contact labels never select an account, recipient or transport. Native conversations use the reserved `inbox-channel:<account UUID>` namespace. The Inbox data layer must authorize them through the association, including counts and direct URLs.

The guided preparation saves all five steps, but only the server can confirm verification and completion. Without the external configuration below, authorization returns `meta_not_configured`; the saved preparation remains available. Instagram/Messenger direct adapters are not enabled. There are no simulated connected accounts.

## Operator requirements before enabling new connections

- A reviewed Meta app / Tech Provider or Solution Partner setup with the required advanced WhatsApp business management and messaging permissions; an explicitly versioned **v4** (or reviewed opt-in v5) Facebook Login for Business Embedded Signup configuration, allowed HTTPS domains, strict redirects and a registered webhook. The current `waba_id` field also identifies a Messaging account under Meta's evolving account model. Preserve it as the exact provider ID.
- Configure `META_CHANNELS_ENABLED=true`, `META_APP_ID`, `META_APP_SECRET`, `META_SIGNUP_CONFIG_ID`, `META_GRAPH_VERSION` (the version actually supported and approved for the app), `META_WEBHOOK_VERIFY_TOKEN`, a valid existing `ENCRYPTION_KEY`, and HTTPS `BETTER_AUTH_URL`. No default Graph version or automatic external activation is assumed.
- Configure callback `/api/inbox-channels/meta` with `messages`, `account_update`, `history`, `smb_app_state_sync`, `smb_message_echoes`. The new durable receiver handles history/contact imports, cellular human echoes and lifecycle revocations independently of live customer messages. Edit/revoke and no-phone identities are preserved for manual review without opening a service window. Calls remain unsupported. Token rejection on an attempted send pauses the account immediately.
- The frontend uses the official Meta JS SDK only after the server supplies a configured `appId` / `configId`. Exchangeable code and selected assets go to the server. The server validates account membership, number verification and token permissions, encrypts credentials and subscribes the app. Standard **new-number** registration uses an encrypted generated PIN. Coexistence never registers/deletes/migrates a phone automatically.
- After authorization, account remains `verification_pending` until a genuine signed live customer test message is received. That message is not sent automatically by this application. Account then becomes connected and the wizard reaches step 5. Business-app coexistence additionally requires explicit `META_COEXISTENCE_ENABLED=true` and a verified read-back of all required app subscription fields and the exact callback. Until then its block remains. Official eligibility, consent and cellular sync acceptance must be verified separately with Meta; a new-number test does not prove coexistence. A number already used by another platform remains blocked for explicit cutover review; no automatic transfer is attempted.
- Establish receiver ownership/cutover before attaching a number already used by automation. This module deduplicates official events by `(account_id, provider message/status ID)` atomically, and handoff messages by `(conversation_id, external_message_id)`. It cannot deduplicate arbitrary legacy payloads that omit the official ID. Never activate dual receivers on the same number without a reviewed ownership plan. Existing connections are untouched.

## Safety and recovery

Only the agency and business owner tier hold `inbox.channels.manage`; view and reply permissions remain independent. Every account/onboarding mutation is scoped to tenant and business. OAuth state is random, hashed, short-lived, actor-bound and atomically consumed. Public DTOs contain no tokens, PINs, state hashes or raw provider responses. Credentials are encrypted using the existing AES-GCM mechanism.

Disconnect is local to the new connector: credentials are removed, new ingress/sends are rejected, and history/associations remain. It does not revoke the customer's Meta assets or change other applications. A live webhook is authenticated with HMAC-SHA256 over exact raw bytes. Each event and its effects commit in one transaction; a transient processing error returns 503 for safe provider redelivery. Outbound messages perform one POST only. Network/5xx/malformed success means **unknown outcome**, never automatic resend. `biz_opaque_callback_data` is correlation, not a provider idempotency guarantee. A verified delivery receipt may resolve that uncertainty.

Only valid live customer inbound messages after setup advance the supported 24-hour service window. Templates, delivery statuses, history and messages from the Business app do not open it. Calling-window support is intentionally absent, so this implementation takes the conservative message-based window. Approved templates can be sent when the text window is closed; their acceptance does not enable text.

## Official references checked 2026-11-19

- [Embedded Signup overview](https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/overview)
- [Embedded Signup v4 and required permissions](https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/version-4)
- [Implementation and HTTPS setup](https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/implementation)
- [Coexistence requirements and limitations](https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/onboarding-business-app-users)
- [Customer service windows](https://developers.facebook.com/documentation/business-messaging/whatsapp/messages/send-messages)

Eligibility, payment readiness and transfer/coexistence compatibility remain Meta decisions; the UI must not promise them for every number. In particular v2/v3 Embedded Signup were deprecated on 2026-10-15; do not copy an older SDK demo configuration.

Detailed configuration, limits, version changes, retention, pilot status and real-provider acceptance: [Meta onboarding runbook](../../docs/ops/meta-native-onboarding.md).
