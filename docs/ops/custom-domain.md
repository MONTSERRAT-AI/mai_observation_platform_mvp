# Custom domain: app.montserratai.com.co

Production moved from `https://web-service-production-6e19.up.railway.app` (old) to
`https://app.montserratai.com.co` (new). Railway: custom domain on «Web service», CNAME
`app` → `2bpxjari.up.railway.app` (GoDaddy), Let's Encrypt certificate managed by Railway.

## Configuration

| Where | Value |
|---|---|
| Web service `BETTER_AUTH_URL` | `https://app.montserratai.com.co` |
| Web service `PUBLIC_LEGACY_ORIGINS` | `https://web-service-production-6e19.up.railway.app` |
| Google Cloud Console (OAuth client) | origins: both; redirect URIs: `<origin>/api/auth/callback/google` for both |
| Worker | nothing (it never builds public links) |

`BETTER_AUTH_URL` is the one public-URL setting: Better Auth's baseURL (OAuth callbacks, the
trusted origin), password-reset / verification emails, invitation links, escalation-alert links,
the conversation URL in outbound payloads, the review-link route and the Meta webhook callback.
Booking and review links copied from the app use the browser's own origin.

## What the old URL still does (web/lib/publicOrigins.ts)

- **Served as before:** every `/api/*` route (the n8n bots and machine tokens), `/book/*` (shared
  booking links), `/resena/*` (review links), and any POST.
- **308 to the new domain (same path + query):** every other browser page (GET/HEAD) — `/login`,
  `/clients/…`, `/invite/<token>` … A session cookie is per host, so someone signed in on the old
  host signs in once more on the new one.
- **Trusted by Better Auth:** an email/password sign-in posted from an old tab still works.

Remove `PUBLIC_LEGACY_ORIGINS` (and the old Google URIs) only after the bots below have moved.

## n8n — URLs still on the OLD host (migrate later)

Gallery bot «Gallery - Visto y escribiendo» (`QgFYQ30VWaup56zH`), from the operator's export,
plus the reminder buttons (`n8n/bot-reminder-buttons.md`, generated from `n8n/build-bot-buttons.mjs`
`MAI_BASE`). Replace the host `web-service-production-6e19.up.railway.app` with
`app.montserratai.com.co`; paths and tokens stay the same.

| Area | Path |
|---|---|
| Handoff | `/api/handoff/v1/context`, `/api/handoff/v1/messages`, `/api/handoff/v1/mode`, `/api/handoff/v1/escalations` |
| Scheduling | `/api/scheduling/v1/availability`, `/api/scheduling/v1/appointments`, `/api/scheduling/v1/appointments/by-time/reschedule`, `/api/scheduling/v1/appointments/by-time/cancel`, `/api/scheduling/v1/appointments/{id}/confirm`, `/api/scheduling/v1/services`, `/api/scheduling/v1/sites`, `/api/scheduling/v1/staff`, `/api/scheduling/v1/staff/status` |
| CRM | `/api/crm/v1/contacts/upsert`, `/api/crm/v1/contacts/lookup`, `/api/crm/v1/opportunities/qualify` |

Also: the outbound webhooks' receivers (n8n webhook URLs) are n8n's own and do not change; the
native-assistant workflow reads its MAI origin from configuration (`https://configure-mai-origin.invalid`
placeholder), set it to the new domain when it is deployed.
