# Outbound webhooks v1 (hooks-1, hooks-3)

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
(`*_local_date`, `*_local_time`, `*_local_text`, and `*_time_ampm` = "3:30 p.m." for customer-facing
messages) — never do timezone arithmetic on your side.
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

## Scheduled triggers (hooks-3)

A **scheduled trigger** fires *"N minutes/hours/days before or after a moment in the data"* instead of
on an event. Same destinations, signing, retries, auto-pause, delivery log and permission. Migration
`1844000000000_outbound-scheduled`; code `src/outbound/schedule.ts` (anchor registry + rules),
`scheduler.ts` (worker loop), `scheduled.ts` (send-time payload), `whatsapp.ts`, `presets.ts`.

### Anchors (v1)

| `schedule.anchor` | Direction | Envelope `type` | Still valid when | Deadline |
|---|---|---|---|---|
| `appointment.starts_at` | before only | `appointment.reminder` | status `scheduled` or `confirmed` | the appointment start — a reminder never goes out after it began |
| `appointment.completed_at` | after only | `appointment.after_completed` | status `completed` | fire time + 24 h |

`appointments.completed_at` is stamped when the appointment becomes `completed` (terminal — it never
moves). Fields, filters and WhatsApp params use the appointment catalog (same keys as
`appointment.created`).

```json
"schedule": {
  "anchor": "appointment.starts_at",
  "offset_minutes": -60,
  "skip_if_created_after_fire": true,
  "quiet_hours": null | { "start": "21:00", "end": "08:00", "mode": "defer" | "skip" }
}
```

Offsets: 5 minutes to 7 days, negative = before, positive = after. Quiet hours are in the site's
timezone: `skip` drops the send, `defer` moves it to the end of the window if that is still before the
deadline (otherwise it is dropped). `skip_if_created_after_fire` (default on for reminders): an
appointment booked after the reminder moment gets no "your appointment is in one hour" message.

### Envelope additions (additive, still `api_version 2026-11-01`)

- `type` is the anchor's type (`appointment.reminder`, `appointment.after_completed`).
- `trigger.schedule = { "anchor", "offset_minutes" }` — tells a 60-minute reminder from a 24-hour one.
- `id` (`evt_…`) is stable per occurrence (the same on retries and on a manual resend).
- `occurred_at` is the occurrence's fire time (anchor + offset), even when it was sent later.
- `data` is built **when the occurrence is sent, from current data** (not a snapshot), and rebuilt
  before every retry.

### Occurrences — the exact guarantee

An **occurrence** is (trigger, appointment, anchor value). The key is stored on the delivery
(`occurrence_key = "appointment:<id>:<anchor in UTC, µs>"`, plus `entity_id`, `anchor_at`, `fire_at`)
and `UNIQUE (trigger_id, occurrence_key)` on automatic deliveries makes a second delivery for the same
occurrence impossible. So:

- moved **before** the reminder → the old time never fires; the new time is a new occurrence;
- moved **after** the reminder went out → the customer gets a reminder for the new time too;
- cancelled / no-show / completed before the reminder → nothing is sent;
- before **every** attempt (retries included) MAI re-checks that the appointment still exists, is
  still valid and still has the same anchor value; if not, the delivery is **cancelled** with the
  reason (`La cita se canceló.`, `La cita cambió de hora.`) and nothing is sent.

The scheduler (worker, every 60 s, safe with several instances) never fires an occurrence due before
the trigger was enabled (**no backfill**; editing the schedule restarts that clock), catches up after
downtime until the deadline, includes **imported** appointments and excludes **test data**. Every
occurrence it decides not to send is in the delivery log as `cancelled` / `expired` with a
plain-Spanish reason ("La cita se reservó después del momento del aviso.", "Caía en el horario de
silencio (21:00–08:00).", "La cita ya empezó; el aviso no alcanzó a salir a tiempo.", …). While a
destination is paused nothing is scheduled; on resume, occurrences still before their deadline are
sent late, older ones are logged as expired.

## WhatsApp template mapping (hooks-3)

A trigger on an appointment (scheduled or event) may carry `whatsapp_template`:

```json
{
  "name": "recordatorio_cita",
  "language": "es_CO",
  "body_text": "Hola {{1}}, te recordamos tu cita de {{2}} a las {{3}} con {{4}} en Gallery, Calle 77a #13-19. ¿Nos confirmas tu asistencia?",
  "header_text": "Recordatorio de tu cita",
  "body_params": [
    { "index": 1, "field": "contact.first_name", "fallback": "cliente" },
    { "index": 2, "field": "service.name", "fallback": "tu servicio" },
    { "index": 3, "field": "appointment.starts_at_local_time", "fallback": null },
    { "index": 4, "field": "staff.name", "fallback": "nuestro equipo" }
  ],
  "quick_reply_payloads": ["confirm:{appointment.id}", "change:{appointment.id}"]
}
```

`body_text` / `header_text` are pasted exactly as Meta approved them and are used **only for the
preview** — never sent. One mapping per `{{n}}`, in order, no gaps. A param without `fallback` means
"if this field is empty, do not send". Quick replies: one per button in button order, at most 3, tokens
`{appointment.id}` and `{contact.id}` only, ≤ 256 characters. MAI never holds a token that can
send, nor phone-number ids (see the WA-1 decision below for the read-only template token).

When set, every delivery carries `data.whatsapp`:

```json
"whatsapp": {
  "to": "573001234567",
  "recipient_field": "to",
  "message": {
    "messaging_product": "whatsapp",
    "recipient_type": "individual",
    "to": "573001234567",
    "type": "template",
    "template": {
      "name": "recordatorio_cita",
      "language": { "code": "es_CO" },
      "components": [
        { "type": "body", "parameters": [ { "type": "text", "text": "Juan" }, { "type": "text", "text": "Corte" }, { "type": "text", "text": "3:30 p. m." }, { "type": "text", "text": "Federico" } ] },
        { "type": "button", "sub_type": "quick_reply", "index": "0", "parameters": [ { "type": "payload", "payload": "confirm:7c1e…" } ] },
        { "type": "button", "sub_type": "quick_reply", "index": "1", "parameters": [ { "type": "payload", "payload": "change:7c1e…" } ] }
      ]
    }
  }
}
```

**n8n:** one HTTP Request node, `POST https://graph.facebook.com/<version>/<phone-number-id>/messages`,
your Meta token, body = `{{ $json.body.data.whatsapp.message }}`. Deduplicate on `delivery_id`
before sending (see *Duplicates*). Return the WhatsApp message id as `external_id`.

**Who receives it.** The contact's phone (E.164) → `to` = its digits. Without a phone, the contact's
WhatsApp user id: a numeric wa_id → `to`; a business-scoped user id (BSUID, `CO.1234…`, a person who
only shares a username) → `recipient_field: "recipient"` and the message carries `"recipient": "<BSUID>"`
with **no** `to` (Meta's rule for BSUIDs). The WhatsApp username is never an address.

**Never half-built.** Params are cleaned the way Meta requires (no empty strings, newlines, tabs or runs
of spaces; trimmed; ≤ 200 characters), the fallback applies to an empty field, and if a required
param is empty or the contact has no sendable WhatsApp identity the delivery is **cancelled** with the
reason (`Sin hora de cita.`, `El contacto no tiene WhatsApp.`) — nothing is sent.

**Test sends** with a template need `whatsapp_to` (the tester's own phone, typed in the dialog): it is
the message's `to`, so the real template arrives on their phone with fabricated data.

**The sent message joins the conversation (rem-2).** When a delivery whose trigger has a template
succeeds **and** the receiver returns `external_id` (the wamid), MAI writes what the customer got — the
approved text with the params as sent — into the contact's Inbox conversation as an outbound message
by «Recordatorio automático» (`sender: bot`, `status: sent`, `external_message_id` = the wamid, so it
is never written twice). The conversation is the one keyed on the address the message went to (or
linked to the contact); if there is none, MAI opens it under the client's most active workflow (the
live bot) on that wa_id/BSUID. The bot's `/api/handoff/v1/context` history then includes it. Never
for a test send, a failure, a `2xx` without `external_id`, or a client without the Inbox module.
Answering a duplicate with `{"status":"duplicate","external_id":"<the first wamid>"}` keeps this
exact. A ready-made n8n receiver for Gallery lives in `n8n/gallery-reminder.workflow.json`.

### API additions

| Method + path | |
|---|---|
| `GET registry` | + `anchors` (label, `type`, direction, min/max/default offset, defaults, catalog) and `whatsapp` (languages, quick-reply limits/tokens) |
| `GET presets` | «Plantillas listas»: `appointment_reminder` (−60 min, skip if booked later, WhatsApp mappings + confirm/change buttons) and `review_request` (+120 min after completion, quiet hours 21:00–08:00 defer) |
| `POST triggers` | + `{kind:"scheduled", schedule, whatsapp_template?, template_key?}` (no `event_type`) |
| `PATCH triggers/{id}` | + `schedule` (same anchor), `whatsapp_template` (`null` removes it) |
| `GET triggers`, `GET triggers/{id}` | + `schedule`, `payload_type`, `whatsapp_template`, `enabled_at`, and for scheduled triggers `next_occurrence` `{fire_at, send_at, first_name, label}` |
| `POST triggers/preview`, `POST triggers/{id}/preview` | + `upcoming` (next 5 sends, `"Juan · vie 20 nov, 2:30 p. m."`) and `whatsapp` (`{text, header_text, buttons, to, reason}` rendered for the first one, or `{error}`) |
| `POST destinations/{id}/test` | + `kind`, `schedule`, `whatsapp_template`, `whatsapp_to` |
| deliveries | + `occurrence` `{entity_type, entity_id, anchor_at, fire_at}` on scheduled deliveries |

## WhatsApp templates from Meta (WA-1)

### Decision: a READ-ONLY Meta connection per client (changes a hooks-3 rule)

hooks-3 said "MAI never holds Meta tokens". **That stays true for SENDING**: MAI never sends a WhatsApp
message and never holds a token or phone-number id that can. WA-1 adds, per client, an optional
connection used **only to read message templates**:

- a WhatsApp Business Account id + a **System User token with only `whatsapp_business_management`**
  (no `whatsapp_business_messaging` → it cannot send);
- stored encrypted at rest with the existing mechanism (`src/crypto.ts`, AES-256-GCM, `ENCRYPTION_KEY`
  — the same one as `n8n_connections` / `openai_connections`); only the last 4 characters are kept in
  clear for the screen («…abcd»); never returned by any API, never logged, never in an audit row;
- used only by `src/whatsappMeta/client.ts`, which issues **GET requests only** (no method parameter;
  a guard refuses any other verb before the network; a test pins it). 10 s timeout, retries on
  429/5xx with backoff, follows `paging.next` (graph.facebook.com only), logs Meta's `x-fb-trace-id`.
- Graph API version: one constant, `v25.0` (stored per connection).

Sending stays in n8n, unchanged: `data.whatsapp.message` is still the ready-to-POST Cloud API body.

### What it does

The «Mensaje de WhatsApp» step lists the business's templates (cached in `whatsapp_meta_templates`,
refreshed on save, on «Actualizar desde Meta», when the step opens and the cache is older than 10
minutes, and daily by the worker). A template is **usable** when it is `APPROVED`, `UTILITY` or
`MARKETING`, and has nothing unsupported (media header, a header with more than one variable, a URL
button with a dynamic suffix, other button types, carousels). Unusable ones are listed greyed out with
the reason in Spanish. Choosing one fills name, language, header, body and buttons; the owner maps each
variable (Meta's example value is shown) and picks an **action** per quick-reply button:

| Action (UI) | Payload sent | Allowed for |
|---|---|---|
| Confirmar la cita | `confirm:<appointment id>` | appointment triggers |
| Reprogramar o cancelar | `change:<appointment id>` | appointment triggers |
| Sin acción | **no** payload parameter for that button (Meta then reports the tap with the button's label as payload; the Gallery bot ignores it) | every trigger |

The registry is `src/outbound/buttonActions.ts`. Raw payloads appear only under «Ver detalles técnicos».

### Linked config (`whatsapp_template` with `source: "meta"`)

```json
{
  "source": "meta", "template_id": "1234567890", "name": "recordatorio_cita_final", "language": "es",
  "parameter_format": "POSITIONAL", "structure_hash": "<sha256 of the template's structure>",
  "header_text": "Recordatorio de tu cita", "header_param": null,
  "body_text": "Hola {{1}}, …", "body_params": [{ "index": 1, "field": "contact.first_name", "fallback": "cliente" }, …],
  "buttons": [{ "index": 0, "type": "QUICK_REPLY", "text": "Confirmo", "action": "confirm" },
              { "index": 1, "type": "QUICK_REPLY", "text": "Necesito cambiarla", "action": "change" }],
  "quick_reply_payloads": []
}
```

On save the server checks it against the **current cached snapshot** (every variable mapped, one action
per quick reply, Meta's button order, the same structure hash) and rebuilds name/language/texts/buttons
from the cache. NAMED templates send `parameter_name`; a text header with one variable sends a `header`
component; a «Sin acción» button gets no component and the others keep Meta's `index`.

**Manual mode** (the hooks-3 shape) stays available under «Avanzado», and is the only mode for a client
without a connection. A config saved by hand from the new UI carries `source: "manual"`.

**Existing hand-configured triggers** (no `source` key — Gallery's «Recordatorio de cita») keep working
untouched. When the client connects, each refresh links one automatically **only if** a usable template
with the same name + language would send exactly the same message (same positional variables, every
typed payload is a registry action on a quick-reply button at that index); otherwise it stays manual.

### «Necesita revisión»

For ENABLED triggers linked to a template, each refresh (and every fan-out / scheduled build, from the
cache) compares the trigger's snapshot with Meta's current template: deleted, no longer `APPROVED`
(PAUSED, DISABLED, REJECTED…), or a changed structure (variables, buttons) → `review_reason` on the
trigger, shown as a chip on the list and as a banner in the trigger. **Nothing is auto-paused**: if Meta
rejects the send, the delivery shows it as today. Re-saving the template clears it. An invalid
connection is one banner on the page, never a reason per trigger.

### API (WA-1)

Same gate as every outbound route (`automations.outbound.manage`: agency + Dueño; mutations same-origin).

| Method + path | |
|---|---|
| `GET whatsapp/connection` | `{connected:false}` or `{waba_id, waba_name, token_hint:"…abcd", graph_api_version, status: ok\|invalid\|unchecked, last_checked_at, last_error, templates_fetched_at, templates_error, templates_total, templates_approved}` |
| `PUT whatsapp/connection` | `{waba_id, access_token}` → validated with `GET /{waba}?fields=id,name` + `GET /{waba}/message_templates?limit=1` before storing; 422 with the Spanish reason (invalid/expired token, missing permission, no access to that WABA, wrong WABA id) |
| `POST whatsapp/connection/check` | «Probar conexión» with the stored token |
| `DELETE whatsapp/connection` | removes token + cached catalog (linked triggers keep their snapshot) |
| `GET whatsapp/templates[?auto=1]` | cached templates, normalized, with `usable` + `reason`; `auto=1` refreshes first when older than 10 min |
| `POST whatsapp/templates/refresh` | «Actualizar desde Meta» |
| `GET registry` | + `whatsapp.button_actions` |
| `GET triggers…` | + `review_reason`, `review_flagged_at` |
| `POST …/preview` | `whatsapp` + `button_labels`; `header_text` rendered |

## Operations

- Worker loops (in the existing worker): fan-out every 5 s, dispatch every 5 s, scheduler every 60 s
  (hooks-3), retention daily (`OUTBOUND_FANOUT_INTERVAL_SECONDS`, `OUTBOUND_DISPATCH_INTERVAL_SECONDS`,
  `OUTBOUND_SCHEDULER_INTERVAL_SECONDS`, `OUTBOUND_RETENTION_INTERVAL_SECONDS`, all optional). Safe with several worker instances.
  When idle they are local queries only — no receiver is called unless a delivery is due.
- Secrets are encrypted with the existing `ENCRYPTION_KEY` (AES-256-GCM, `src/crypto.ts`).
- Retention: payloads, response excerpts and event snapshots are emptied after 30 days; rows are
  deleted after 90 days.
