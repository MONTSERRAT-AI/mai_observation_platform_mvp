# Outbound webhooks v1 (hooks-1)

A business configures *"when X happens in MAI, send the data to this URL"*. MAI **pushes**; there is
no polling endpoint. n8n, Make, Zapier or any HTTPS receiver can consume it. Only the agency and the
business's Dueño can configure it (`automations.outbound.manage`).

- **Destination** — an `https://` URL owned by the business + its signing secret. Reusable by many
  triggers.
- **Trigger** — the "when": an event type (`appointment.created`, …), optional filters, and the exact
  list of fields to send.
- **Delivery** — one attempt-tracked send of one trigger for one event.

Code: `src/outbound/` (engine), `web/app/api/outbound/[clientId]/` (JSON API for the hooks-2 UI),
migration `1843000000000_outbound-webhooks`.

---

## Receiver contract (paste this into your n8n / Make / Zapier docs)

### Request

MAI sends one `POST` per delivery to your URL:

| Header | Value |
|---|---|
| `Content-Type` | `application/json` |
| `User-Agent` | `MAI-Webhooks/1.0` |
| `MAI-Event-Id` | `evt_…` — the event (same on every retry and on a manual resend) |
| `MAI-Delivery-Id` | `dlv_…` — this delivery (same on every automatic retry; NEW on a manual resend) |
| `MAI-Event-Type` | e.g. `appointment.created` |
| `MAI-Signature` | `t=<unix seconds>,v1=<hex>` (two `v1` values during a secret rotation) |

Body (the **envelope**; versioned — its shape never changes without a new `api_version`):

```json
{
  "id": "evt_0f8fad5bd9cb469fa16570867728950e",
  "delivery_id": "dlv_7c9e6679742540de944be07fc1f90ae7",
  "type": "appointment.created",
  "api_version": "2026-11-01",
  "occurred_at": "2026-11-13T20:04:11.512Z",
  "test": false,
  "client": { "id": "…", "name": "Gallery Barbería" },
  "trigger": { "id": "…", "name": "Confirmación por WhatsApp" },
  "data": {
    "appointment": {
      "id": "…",
      "starts_at": "2026-11-14T15:00:00-05:00",
      "starts_at_local_text": "viernes 14 de noviembre a las 3:00 p. m."
    },
    "service": { "name": "Corte" },
    "contact": { "first_name": "María", "phone": "+573001234567" }
  }
}
```

`data` contains **only the fields the trigger selected**, nested by entity. Times come ready to use:
ISO 8601 with the site's UTC offset, plus Spanish text in the site's timezone
(`*_local_date`, `*_local_time`, `*_local_text`) — never do timezone arithmetic on your side.
`"test": true` marks a test send from MAI's screen: its data is fabricated ("Cliente de prueba",
`+573000000000`); do not message anyone for it.

### Verify the signature

```
v1 = hex( HMAC-SHA256( key = your secret "whsec_…" (the whole string),
                       message = "<t>.<raw request body>" ) )
```

1. Take the **raw** request body bytes — before any JSON parsing or re-serialization.
2. Split `MAI-Signature` on `,`; read `t` and **every** `v1`.
3. Reject if `|now − t| > 300` seconds.
4. Compute the HMAC above (lowercase hex).
5. Accept if it equals **any** `v1`, comparing in **constant time**.

During a secret rotation (24 h after "rotate" in MAI) the header carries two `v1` values — one signed
with the new secret, one with the previous — so you can switch secrets without downtime. After the
24 h only the new secret signs.

Node example:

```js
const crypto = require('crypto');
function verify(rawBody, header, secret) {
  let t = null;
  const v1 = [];
  for (const part of header.split(',')) {
    const [k, v] = part.split('=');
    if (k === 't') t = Number(v);
    if (k === 'v1') v1.push(v);
  }
  if (!t || Math.abs(Date.now() / 1000 - t) > 300) return false;
  const expected = Buffer.from(crypto.createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex'));
  return v1.some((sig) => {
    const got = Buffer.from(sig);
    return got.length === expected.length && crypto.timingSafeEqual(got, expected);
  });
}
```

### Respond

| Your response | MAI does |
|---|---|
| any `2xx` | succeeded. If the body is JSON with a **string** `external_id` (e.g. the WhatsApp message id), MAI stores it. |
| `408`, `429`, `5xx`, timeout (10 s), connection error | retries with backoff: 30 s, 2 min, 10 min, 30 min, 1 h, 3 h, 6 h, then every 6 h, ±20 % jitter, until the deadline (24 h by default). `429` honours `Retry-After` (capped at 1 h). |
| `3xx` | failed, **not** retried — MAI never follows redirects ("La dirección redirige; usa la URL final"). |
| any other `4xx` | failed, **not** retried (you refused it on purpose, e.g. bad signature). |

Respond fast (MAI waits 10 s) and do slow work after answering. MAI reads at most 64 KB of your
response and stores the first 2 KB for the delivery log.

### Duplicates — the exact guarantee

**MAI never CREATES two deliveries for the same trigger and event (database constraint). But HTTP
cannot guarantee exactly-once: if the receiver processed a request and the response was lost
(timeout), MAI retries with the SAME `MAI-Delivery-Id`. Receivers that do something irreversible
(sending a WhatsApp message) must ignore a `delivery_id` they already processed. A manual resend
gets a NEW `delivery_id` on purpose, so it is not dropped.**

### Auto-pause

After **20 consecutive failed attempts**, or when **every attempt for the last 24 h failed**, MAI
pauses the destination (`auto_paused`) and sends nothing until someone resumes it in MAI. Pending
deliveries stay pending while a destination is paused and expire at their deadline.

### URL rules

`https://` on the standard port (443) only, a domain name (not an IP), no `user:pass@`. MAI resolves
the name at save and again before every send and refuses it if it points to any private, loopback,
link-local, CGNAT or cloud-metadata address; it connects to the exact address it checked.

---

## Events (v1)

| Type | When | Notes |
|---|---|---|
| `appointment.created` | an appointment is booked (bot, agenda, booking page, walk-in) | a past walk-in ("atención realizada") also emits `appointment.completed` |
| `appointment.cancelled` | cancelled | `appointment.cancelled_by` = `client` \| `business` \| `bot` \| `system` |
| `appointment.rescheduled` | moved (time / professional) | `appointment.previous_starts_at*` |
| `appointment.completed` | marked attended | |
| `appointment.no_show` | marked no-show | |
| `payment.recorded` | a charge is recorded | amounts as recorded at that moment; commissions are never sent |
| `payment.voided` | a charge is voided | |
| `conversation.escalated` | the bot hands a conversation to a person | `conversation.url` opens it in MAI |

Not events: confirming an appointment, correcting an appointment's time or changing its service
after the fact (JP-4 corrections — no customer notification). Exception: moving a not-yet-attended
appointment (scheduled / confirmed) to a FUTURE time from the correction editor is a reschedule —
it goes through the reschedule rules and emits `appointment.rescheduled`. Imported appointments and test data
(a contact named `TEST`, or a test-ad origin) are recorded but never delivered.

The full field list per event, with labels and examples, is `GET /api/outbound/{clientId}/registry`
(source: `src/outbound/registry.ts`). Filters (appointment events): `booking_channel`
(`whatsapp`, `api`, `booking_page`, `agenda`, `walk_in`), `service_id`, `staff_id`, `site_id` — AND
between keys, OR within a key.

## API (for hooks-2)

All under `/api/outbound/{clientId}/`, session-authenticated, `Cache-Control: private, no-store`.
Refusals: `401` no session; `404 {"error":"forbidden"}` for anything outside the login's reach
(including a login without the permission); `403` for a cross-site mutation. Validation errors:
`422 {"error": "<Spanish message>"}`; limits/conflicts `409`; rate limits `429`.

| Method + path | |
|---|---|
| `GET registry` | event catalog, booking channels, limits |
| `GET/POST destinations` | list / create `{name,url}` → `{destination, secret}` (secret shown once) |
| `GET/PATCH/DELETE destinations/{id}` | read / `{name?,url?}` / delete (409 while an enabled trigger uses it) |
| `POST destinations/{id}/pause\|resume\|rotate-secret` | rotate → `{destination, secret}` once |
| `POST destinations/{id}/test` | `{trigger_id?}` or `{event_type?, fields?}` → the test delivery (sent now). `fields` = an unsaved trigger's selection (validated like a trigger's; default = the event's defaults), so the test matches the preview. Omit `trigger_id` rather than sending `null`; a non-uuid `trigger_id` → `422 "Disparador no válido."` |
| `GET/POST triggers` | list / create `{name,event_type,destination_id,fields?,filters?,enabled?}` |
| `POST triggers/preview` | `{event_type,fields?}` → `{payload}` from the latest real record (nothing sent) |
| `GET/PATCH/DELETE triggers/{id}` | read / `{name?,fields?,filters?,destination_id?}` / delete |
| `POST triggers/{id}/enable\|disable\|preview` | |
| `GET deliveries` | `?status&trigger_id&destination_id&from&to&include_tests=1\|only&limit&cursor` → `{deliveries,next_cursor}`. Tests are excluded unless `include_tests=1` (real + tests) or `include_tests=only` (tests only). `status` = a stored status or the virtual `retrying` (pending after ≥ 1 attempt, or sending on its 2nd+ attempt — a first attempt in flight is sending/1 and is not a retry); anything else `400`. Rows never carry the payload |
| `GET deliveries/{dlv_…}` | detail + `payload` + `body` (the exact bytes sent and signed; `null` once the payload is purged) + `attempts` |
| `POST deliveries/{dlv_…}/resend` | new delivery, same payload (1 per delivery per minute) |
| `GET summary` | per trigger / destination: last delivery, 7-day totals and success rate, `failed_24h` (created in the last 24 h and failed/expired or `retrying` — same predicate as the list filter) — real deliveries only; an id with no row has no real delivery in retention |

Every delivery (list, detail, test, resend) carries `trigger_name` and `destination_name`, kept after
the trigger or destination is deleted; `trigger_name` is `null` for a test sent straight from a
destination.

Limits per business: 20 destinations, 50 triggers (`src/outbound/constants.ts`).

## Operations

- Worker loops (in the existing worker): fan-out every 5 s, dispatch every 5 s, retention daily
  (`OUTBOUND_FANOUT_INTERVAL_SECONDS`, `OUTBOUND_DISPATCH_INTERVAL_SECONDS`,
  `OUTBOUND_RETENTION_INTERVAL_SECONDS`, all optional). Safe with several worker instances.
  When idle they are local queries only — no receiver is called unless a delivery is due.
- Secrets are encrypted with the existing `ENCRYPTION_KEY` (AES-256-GCM, `src/crypto.ts`).
- Retention: payloads, response excerpts and event snapshots are emptied after 30 days; rows are
  deleted after 90 days.
