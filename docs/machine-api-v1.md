# Machine API v1 — the automation-facing contract

**Project:** MT_AI observability + CRM/scheduling platform
**Phase:** C-5 (machine API for automations)
**Status:** ✅ Locked — v1. The spec outranks the code: if an implementation disagrees
with this document, the implementation is wrong.
**Audience:** builders of n8n workflows / AI tool-calling loops.

> **Structure.** §1 is the shared contract for the whole machine surface. §2 indexes the
> three API families (handoff, scheduling, CRM) and their required capabilities. §3 is a
> runnable "getting started" booking sequence. §4 explains how a business's schedule is
> configured (not coded). Every request/response in this document was **executed against a
> local server** on 2026-08-03 and pasted verbatim (tokens redacted to `hk_…`); ids are
> from a throwaway demo tenant.

---

## 1. Shared conventions

### 1.1 Base paths and versioning
Three families, each versioned in its path:

| Family | Base path | Capability vocabulary it uses |
|---|---|---|
| Handoff | `/api/handoff/v1` | `handoff` |
| Scheduling | `/api/scheduling/v1` | `scheduling.read`, `scheduling.write` |
| CRM | `/api/crm/v1` | `crm.read`, `crm.write` |

**Evolution.** Within `v1`, changes are **additive only** — new endpoints, new optional
request fields, new response fields. A caller MUST ignore response fields it does not
recognize. Removing or renaming a field, making an optional field required, or changing a
status code for an existing case is **breaking** and ships as `/v2`. `v1` is not retired
while any workflow still uses it.

### 1.2 Authentication — Bearer machine token
Every request carries `Authorization: Bearer <token>`. Tokens look like `hk_…`, are minted
per **n8n connection** (owner/admin, in Settings → n8n connections → Machine tokens), and
are stored **hash-only** (SHA-256) — the raw value is shown once, at creation. A token
resolves server-side to its **tenant + connection**; the request never sends a tenant or
client id.

A missing, malformed, unknown, or revoked token → **401** with a single body (never
revealing which):

```
→ 401
{ "error": { "code": "unauthorized", "message": "Invalid or missing credentials." } }
```

### 1.3 Capabilities — deny-by-default
Each token grants an explicit set from exactly these seven, dot-separated:

| Capability | Grants |
|---|---|
| `handoff` | the handoff exchanges (messages, mode, escalations) |
| `scheduling.read` | services, staff, sites, availability, appointment reads |
| `scheduling.write` | create / cancel / reschedule / confirm / complete / no-show |
| `crm.read` | contact lookup and reads |
| `crm.write` | contact upsert, notes, tags, field + consent writes |
| `pipeline.write` | mark a conversation's sale qualified from the bot (PL-3, §2.5) |
| `catalog.read` | product catalogue reads (name, price, availability) |

`pipeline.write` is **not** granted to any existing token (it is absent from the legacy set the
backfill applies); an operator turns it on per token with the **"Calificar oportunidades"**
checkbox in **Settings → Connections**.

A token grants **only** what it lists. An unknown/removed capability string is treated as
**absent** — never a wildcard. Each route declares the ONE capability it requires; the
capability is checked in the auth chokepoint **before** the workflow is resolved.

**Reconnaissance resistance (verified live).** A token that lacks the required capability
is refused with the **exact same 401 body** as a bad or revoked token, and — because the
capability is checked before scope — it gets that 401 regardless of the workflow ref it
sends. So "no capability", "unknown token", "revoked token", and "foreign workflow ref"
are indistinguishable to an un-capable caller. A *capable* token that names a workflow
outside its connection gets the standard **404** (see 1.5).

### 1.4 `X-Workflow-Ref` and how tenant + client are derived
Scheduling and CRM requests MUST send `X-Workflow-Ref: <n8n workflow id>`. The server:

1. resolves the **token** → its tenant + connection,
2. resolves `X-Workflow-Ref` → the workflow **synced under that connection**,
3. reads that workflow's owning **client**.

So a token can only ever act on the ONE client its workflow ref resolves to; it can never
reach another connection's workflow or another client's data. **`tenant_id` and
`client_id` are never accepted from the request.** (The handoff family carries the ref as
`workflow_ref` in the body/query instead of the header — see handoff-contract-v1.md.)

### 1.5 Errors
One shape everywhere: `{ "error": { "code": <machine code>, "message": <human, Spanish-
paraphrasable> } }`. Never leak internals.

**Two error stages.** *Auth-stage* failures (before the client is resolved) are deliberately
**indistinguishable** — a bad/missing/revoked token and a token lacking the capability all
return the SAME `401`, and any unknown/foreign `X-Workflow-Ref` returns the SAME `404
not_found` "Workflow not found." — so a caller can't probe what exists. *Resource-stage*
failures (AFTER auth, within the caller's own client) are **specific and actionable**: the
caller already has full access to that client, so naming the missing resource leaks nothing,
and an LLM agent needs the code to recover. A foreign id is still indistinguishable from a
nonexistent one (both → the same `*_not_found`), so nothing cross-client leaks.

| Status | code | When |
|---|---|---|
| 401 | `unauthorized` | bad/missing/revoked token, or a token lacking the required capability (auth-stage; indistinguishable) |
| 400 | `workflow_ref_required` | `X-Workflow-Ref` missing/blank (scheduling, CRM) |
| 404 | `not_found` | workflow not under this token's connection / unknown / foreign (auth-stage, "Workflow not found.") |
| 400 | `invalid_request` | a **malformed** id (not a UUID) or bad query param — fails loudly, never a 404 or empty result |
| 404 | `site_not_found` · `service_not_found` · `staff_not_found` · `contact_not_found` · `appointment_not_found` | a **well-formed** id with no such resource for this client. Message names the recovery endpoint (e.g. "Call GET /api/scheduling/v1/services?site_id=… to get valid ids") |
| 409 | `site_inactive` | the site exists but is **deactivated** — distinct from `site_not_found` so an operator can tell "wrong id" from "deactivated". Reactivate it, or use another site_id |
| 400 | `ambiguous_match` | a `service`/`staff` name (or a `by-time` identity) matched more than one row — the message lists the candidates (E-1) |
| 400 | `param_conflict` | an id and a name, or `start_at` and `day`+`time`, were both sent and disagree — send only one (E-1) |
| 409 | `staff_service_mismatch` | availability: the requested `staff`/`staff_id` doesn't perform the requested service — the message names who does (never an empty slot list) (E-1) |
| 403 | `module_disabled` | the resolved client has the family's module off (or is the default client) |
| 422 | `invalid_body` | malformed JSON / failed schema (create/patch bodies — id shape enforced here → never a silent empty result) |
| 422 | `validation` | a custom-field value fails its definition (names the field) |
| 409 | `conflict_slot` / `unavailable` / `conflict_idempotency` / `no_staff` / `invalid_transition` | booking conflicts |

A **fabricated but well-formed** id never reads back as an empty success: a filter like
`GET /appointments?contact_id=<uuid that never existed>` returns `404 contact_not_found`,
not `{ "appointments": [] }` — so an agent learns the id is wrong instead of concluding
"no appointments". Reads of EXISTING data still show a deactivated resource's history: an
inactive site's appointments remain listable via `GET /appointments?site_id=…`.

### 1.6 Idempotency-Key (agents retry)
Every **write** accepts an optional `Idempotency-Key` header. A retry with the same key
returns the **original** result, not a duplicate:

- **Scheduling create** and **CRM notes** enforce it via a stored key (fresh → `201`;
  replay → `200` with the same body).
- **CRM upsert / patch / tag attach·detach** are **naturally idempotent** (resolving the
  same identity returns the same contact; setting the same fields is a no-op;
  attach/detach are ON-CONFLICT no-ops), so they honor the header without a stored key.

### 1.7 Rate-limit posture
Public booking endpoints are IP-rate-limited (best-effort, per web instance). The machine
token routes are not per-token rate-limited today; treat generous but polite call volumes
as the contract and expect a future per-token limit (it will surface as `429 rate_limited`
with the standard error shape).

### 1.8 Local-time fields + `tz` / `locale` (C-6, additive)
Every timestamp is returned as UTC (`…Z`) — **that is the canonical value to pass back**
when booking (`start_at`). Alongside it, availability slots and appointment objects carry
**display-only** local fields so an agent never converts timezones itself:

| field | example | meaning |
|---|---|---|
| `start_local` / `end_local` | `2026-08-05T08:00:00-05:00` | ISO-8601 with the local offset (DST-correct for the instant) |
| `start_label` / `end_label` | `8:00 a. m.` | short spoken 12-hour time in `locale` |
| `date_label` | `miércoles, 5 de agosto` | spoken date (the START's local date) |
| `day` | `2026-08-05` | the LOCAL calendar date (group by day without parsing; can differ from the UTC date near midnight) |

Two optional query params tune presentation (they change NOTHING stored, available, or
computed):
- **`tz`** — an IANA name (e.g. `America/Mexico_City`). **Default: the site's own timezone**
  (an appointment happens at a physical place). An unknown IANA name → `400 invalid_request`
  naming `tz` — **never** a silent UTC fallback. Available on `/availability` and the
  appointments endpoints. The availability `site` object reports both `timezone` (the
  site's) and `timezone_used` (what the labels were formatted in).
- **`locale`** — label text; **default `es-CO`** (12-hour with a. m./p. m.; note es-CO
  renders a narrow space, "a. m."). An unsupported locale → `400` naming `locale`.

This is an **additive** change under §1.1: no version bump, `start_at`/`service_end_at`
are unchanged, and existing consumers keep working (they simply ignore the new fields).

### 1.9 Contact identification + list filters (C-7, additive)

**Contact object.** Every appointment object now carries a `contact` alongside the
unchanged `contact_id`, so a human/agent can tell *whose* appointment it is without a
second lookup:

```json
"contact": { "id": "0e40…", "name": "Camila Torres", "primary_identity": "+573001234567" } | null
```

`primary_identity` is the contact's main phone (else email). `contact` is `null` for a
walk-in (no `contact_id`). Additive — `contact_id` is unchanged, no version bump.

**`GET /api/scheduling/v1/appointments` filters.** The list is **always** scoped to the
token's one client; filters only narrow within it. **A filter is never silently
ignored** — an unrecognized or empty-valued param is a `400`, so a mistyped filter can
never widen the result to the whole client:

| param | meaning |
|---|---|
| `contact_id` | a single contact (UUID) |
| `phone` / `email` / `external_id` | resolve an identity → that contact's appointments; an identity matching nobody returns **0 rows** (never the whole list) and excludes walk-ins |
| `status` | one or more of `scheduled,confirmed,completed,cancelled,no_show` (comma-separated and/or repeated). **No time bound** — `status=scheduled` returns past scheduled rows too, whatever the date. |
| `active=true` | **"still actionable"**: `status IN (scheduled, confirmed)` **AND `service_end_at >= now`**. It NEVER returns an appointment that already ended, so an agent won't quote a date that has passed. The boundary is `service_end_at` (not `start_at`), so an appointment **in progress right now stays active**; one that has ended drops out. `active` is a SEPARATE filter from `status` (not an alias): they are ANDed if both are sent. `active=false` is a no-op (the unfiltered list already spans every status and date). The boundary is an absolute instant, so `tz` (a label-only param) never shifts what it returns. |
| `site_id` / `staff_id` / `conversation_id` / `from` / `to` | as before |

Error bodies: `400 unknown_parameter` (an unsupported param, named), `400
empty_parameter` (a recognized param sent with an empty value, named), `400
invalid_request` (an unknown `status` value, a non-`true/false` `active`, or a bad
`from`/`to`). No identifying filter is *required* — a bare site/day listing stays valid.

### 1.9a Staff list (bookable + public fields)

`GET /api/scheduling/v1/staff?site_id=<uuid>` lists ACTIVE staff at a site owned by the
token's client. Params:

- **`service_id` / `service`** (optional) — only staff who perform that service. `service` is
  the NAME (case/accent-insensitive); unknown/ambiguous → the usual `service_not_found` /
  `ambiguous_match`.
- **`bookable=true`** (optional) — exclude staff who hold no chair (`takes_bookings=false`,
  e.g. the front desk), on BOTH the plain and the service-filtered path. Absent → every
  active member is listed (the service-filtered path already implies bookable, since only
  bookable staff perform services). Any value other than `true` → `400 invalid_request`.

Each item is `{ id, name, site_id, public_title, public_bio }` — only PUBLIC fields (the
`public_title` / `public_bio` already shown on the booking page; `null` when unpublished). No
photo, no `takes_bookings`, no internal title, no employee PII. Ordered by name, case- and
accent-insensitive, identically on both paths.

Real responses, captured against a local instance (ids abbreviated; the site has Ana + Beto
bookable and a non-bookable front desk "Recepción", with a published title/bio on Ana):

```
GET /api/scheduling/v1/staff?site_id=ecb25ba0-…
→ 200
{ "staff": [
  { "id": "9cceff48-…", "name": "Ana",       "site_id": "ecb25ba0-…", "public_title": "Barbero senior", "public_bio": "12 años cortando en la zona." },
  { "id": "5e3b5323-…", "name": "Beto",      "site_id": "ecb25ba0-…", "public_title": null, "public_bio": null },
  { "id": "f9bf80a9-…", "name": "Recepción", "site_id": "ecb25ba0-…", "public_title": null, "public_bio": null } ] }
```
```
GET /api/scheduling/v1/staff?site_id=ecb25ba0-…&bookable=true
→ 200
{ "staff": [
  { "id": "9cceff48-…", "name": "Ana",  "site_id": "ecb25ba0-…", "public_title": "Barbero senior", "public_bio": "12 años cortando en la zona." },
  { "id": "5e3b5323-…", "name": "Beto", "site_id": "ecb25ba0-…", "public_title": null, "public_bio": null } ] }
```
```
GET /api/scheduling/v1/staff?site_id=ecb25ba0-…&bookable=true&service=Haircut
→ 200
{ "staff": [
  { "id": "9cceff48-…", "name": "Ana",  "site_id": "ecb25ba0-…", "public_title": "Barbero senior", "public_bio": "12 años cortando en la zona." },
  { "id": "5e3b5323-…", "name": "Beto", "site_id": "ecb25ba0-…", "public_title": null, "public_bio": null } ] }
```

### 1.10 Semantic parameters (E-1, additive)

An API consumed by a language model should accept the values a model handles reliably —
**names, local dates, clock times** — as an alternative to opaque UUIDs and ISO timestamps
(a one-character UUID typo has already told a customer they had no appointments, and failed
an availability call mid-conversation). Every id/ISO path is **unchanged**; these are
parallel, resolved server-side. Names match **case- and accent-insensitively** (trimmed,
whitespace-collapsed).

**Resolve by name** — availability, staff and booking accept, instead of the id:
- **`service`** — the service NAME (alternative to `service_id`).
- **`staff`** — the staff member's NAME (alternative to `staff_id`).

No match → `400 service_not_found` / `staff_not_found` whose message **lists the valid
names** for that site. Two names both matching → `400 ambiguous_match` listing the
candidates (never a silent pick). An id and a name that disagree → `400 param_conflict`.

**Staff in availability (E-1 addendum).** Every availability slot additionally carries
`staff_name` (for the chosen `staff_id`) and `available_staff` — an array of `{ id, name }`
(the id fields `staff_id` / `available_staff_ids` are unchanged) — so an agent can say
"5:00 p.m. with Padre G" without mapping ids. A `staff` (or `staff_id`) filter returns
**only** that staff's slots — the engine does the set membership, not the model. A staff
member who exists but **doesn't perform the requested service** returns a distinct
`409 staff_service_mismatch` naming who does — **not** an empty slot list (which reads as
"no availability" and would make the agent report the wrong thing). Executed:

```
GET /api/scheduling/v1/availability?site_id=…&service=Corte&staff=Beto&from=…&to=…
→ 200  { "slots": [ { "start_at": "2026-08-20T14:00:00.000Z", "start_label": "9:00 a. m.",
                      "staff_id": "3682…", "staff_name": "Beto",
                      "available_staff_ids": ["3682…"],
                      "available_staff": [ { "id": "3682…", "name": "Beto" } ], … }, … ] }

GET …/availability?site_id=…&service=Color&staff=Beto&from=…&to=…
→ 409  { "error": { "code": "staff_service_mismatch",
                    "message": "Beto doesn’t perform Color. Staff who do: Ana. Omit the staff
                                filter to see all availability, or pick a service Beto performs." } }

GET …/availability?site_id=…&service=Corte&staff=Simón&from=…&to=…
→ 400  { "error": { "code": "staff_not_found",
                    "message": "No staff named “Simón” at this site. Valid staff: Ana, Beto." } }
```

**Local day + time** — booking and reschedule accept, instead of `start_at`:
- **`day`** — `YYYY-MM-DD` in the SITE's timezone.
- **`time`** — a clock time. **Accepted:** 24-hour `"HH:MM"` / `"H:MM"` (e.g. `14:30`,
  `9:00`); 12-hour `"H[:MM] am|pm"` (e.g. `9 am`, `9:00am`, `5 pm`, `5:30 p.m.`, `12 am`→
  `00:00`, `12 pm`→`12:00`). A bare number (`"5"`) is rejected as ambiguous. The server
  combines them with the site timezone (DST-correct), so the caller never converts. The
  instant is still validated against real availability; if it isn't bookable, the
  `409 unavailable`/`conflict_slot` message names the **nearest available times that day**.
  `start_at` + `day`/`time` that disagree → `400 param_conflict`.

**Identify an appointment without its UUID** (the most destructive id to transcribe wrong)
— cancel and reschedule accept the path segment **`by-time`** in place of the `{id}`, then
the body carries `phone` (or `email` / `external_id`) + `current_day` + `current_time`,
resolved to that contact's **active** appointment at that local moment:
- exactly one → act on it;
- none → `404 appointment_not_found` listing the contact's active appointments (day/time/service);
- more than one → `400 ambiguous_match` listing them (never guess when a cancellation is at stake).

On reschedule via `by-time`, `current_day`/`current_time` identify the appointment and
`day`/`time` (or `start_at`) are the NEW slot. `POST /appointments/{uuid}/cancel|reschedule`
is unchanged. **`site_id` is the one parameter with no name alternative today** (there is
normally one site; a `site`/slug alternative is a candidate follow-up).

### 1.11 Featured services (E-2, additive)

An agent asked "quiero agendar mañana a las 11" must pick a service before it can check
availability (durations differ). To let a shop lead with 2–3 signature services instead of
dumping the whole catalogue (or guessing), `GET /api/scheduling/v1/services`:
- adds **`featured: true|false`** to each service object (no version bump);
- returns **featured services FIRST** (then the rest, each group name-ordered), so a caller
  reading in order naturally leads with them;
- accepts **`?featured=true`** to return only the featured ones.

**Empty-fallback (important):** if the client has marked NO service as featured,
`?featured=true` returns the **FULL list**, never an empty one — an agent must never be left
with nothing to offer because the operator hasn't configured anything yet. Executed:

```
GET /api/scheduling/v1/services?site_id=e5793e2a-…
→ 200  { "services": [ { "id":"…","name":"Color","featured":true,
                          "price":"120000.00","price_label":"$120.000", … },   # featured first; E-4 price_label
                        { "id":"…","name":"Barba","featured":false, … },
                        { "id":"…","name":"Corte","featured":false, … } ] }

GET /api/scheduling/v1/services?site_id=e5793e2a-…&featured=true
→ 200  { "services": [ { "name":"Color","featured":true, … } ] }             # only featured
        # …but with NONE marked featured, the same call returns all three (never []).
```

### 1.12 Readable availability (E-3, additive)

A one-day, one-staff availability response can be 26 slots × ~10 fields — mostly redundant
for a caller that only needs to know what is free, and the extra surface invites
hallucination (an agent claimed 11:00 was free when the slot list skipped it). Three
additive aids move the grouping into the engine, where it is deterministic:

- **`free_blocks`** — contiguous runs of free slots collapsed into ranges, per day + staff,
  with read-aloud labels. A run breaks wherever a slot in between is taken; `to_label` is the
  END of the last slot in the run (60-min slots starting 9:00…10:00 end at 11:00).
- **`has_availability`** — `{ "<day>": true|false }` for each requested local day, so a
  caller answers "¿hay cupo mañana?" by indexing, not by scanning the slot array.
- **`?compact=true`** — trims each slot to the fields needed to choose + book
  (`day`, `start_label`, `end_label`, `time` (24h HH:MM), `staff_name`), dropping
  `candidates`, `available_staff_ids`, `start_at`/`service_end_at`/`start_local`/`end_local`.
  The FULL slot shape is the default (existing callers unaffected). A conversational caller
  should use `compact=true` **plus** `free_blocks`.

Executed — a day with an 11:00–12:00 appointment (`Coneja`, 60-min service, 15-min grid):

```
GET /api/scheduling/v1/availability?site_id=…&service=Corte&staff=Coneja&from=…&to=…&compact=true
→ 200 {
  "site": { "id":"…","timezone":"America/Bogota","timezone_used":"America/Bogota" },
  "has_availability": { "2026-08-05": true },
  "free_blocks": [
    { "day":"2026-08-05","date_label":"miércoles, 5 de agosto","staff_name":"Coneja",
      "from_label":"9:00 a. m.","to_label":"11:00 a. m.",
      "first_start_at":"2026-08-05T14:00:00.000Z","first_start_local":"2026-08-05T09:00:00-05:00","first_time":"09:00" },
    { "day":"2026-08-05","date_label":"miércoles, 5 de agosto","staff_name":"Coneja",
      "from_label":"12:00 p. m.","to_label":"6:00 p. m.", "first_time":"12:00", … }
  ],
  "slots": [ { "day":"2026-08-05","start_label":"9:00 a. m.","end_label":"10:00 a. m.","time":"09:00","staff_name":"Coneja" }, … ]
}
```

### 1.12a Start windows + exact-time check (AV-1, additive)

`free_blocks` (§1.12) collapses free TIME, but its `to_label` is the END of the free block (the last
slot's service end). To offer a range aloud — "Falla tiene libre de 9:00 a 12:00 y de 2:00 a 5:00
p. m." — the bot needs the LAST time the service can still START, a computation it must not do itself
(durations, buffers and the last valid start are exactly what the prompt forbids it to calculate). So
the platform computes it.

- **`start_windows`** — contiguous runs of VALID START times, straight from the same engine that
  produces `slots`. Each window: `day`, `date_label`, `from`/`until` (HH:MM 24h — `until` is the LAST
  valid start, **never** the end of the free time), `from_label`/`until_label` (read-aloud, business
  locale), `step_minutes`, `first_start_at`/`until_start_at` (ISO, bookable verbatim), and
  `staff_name` for a single-staff query (`null` for the "any staff" union). With a `staff`/`staff_id`
  filter → that artist's windows; without → the UNION of every bookable artist's valid starts (a time
  is in a window if at least one artist can start then). COMPLETE for the requested range — slots are
  never capped — and `start_windows_truncated` is a clear flag if a defensive internal cap is ever hit
  (not reachable on a normal ≤45-day request).
- **`?at=HH:MM`** — the exact-time check: "can this service start exactly then, and with whom?" in ONE
  call, resolved against the local day of `from`. Adds `exact_time { at, at_label, at_start_at,
  can_start, staff[] }`. `can_start` uses the SAME engine membership test that booking uses to accept a
  start, so the check and booking always agree — an off-grid or blocked time is `false`, and booking
  refuses that same start. Prefer it over a narrow `from`/`to` range, which cannot work: the engine
  requires the whole service to fit inside `[from,to]`, so a one-minute range rejects every start and
  the caller would need the duration/buffers the bot must not compute.

Executed — `Falla`, 30-min grid, 60-min service, free from 09:00 with a mid-day booking that splits
the day into two windows (`until` is the last START before the gap, not the block end):

```
GET /api/scheduling/v1/availability?site_id=…&service_id=…&staff=Falla&from=…&to=…&compact=true
→ 200 {
  "site": { "id":"…", "timezone":"America/Bogota", "timezone_used":"America/Bogota" },
  "start_windows": [
    { "day":"2026-11-16", "date_label":"lunes, 16 de noviembre", "staff_name":"Falla",
      "from":"09:00", "until":"12:00", "from_label":"9:00 a. m.", "until_label":"12:00 p. m.",
      "step_minutes":30, "first_start_at":"2026-11-16T14:00:00.000Z", "until_start_at":"2026-11-16T17:00:00.000Z" },
    { "day":"2026-11-16", "date_label":"lunes, 16 de noviembre", "staff_name":"Falla",
      "from":"14:00", "until":"17:00", "from_label":"2:00 p. m.", "until_label":"5:00 p. m.",
      "step_minutes":30, "first_start_at":"2026-11-16T19:00:00.000Z", "until_start_at":"2026-11-16T22:00:00.000Z" }
  ],
  "start_windows_truncated": false
}
```

"Any staff" — the UNION over every bookable artist (Federico covers Falla's gap, so it is one
window), `staff_name:null`:

```
GET /api/scheduling/v1/availability?site_id=…&service_id=…&from=…&to=…&compact=true
→ 200 { "start_windows": [
  { "day":"2026-11-16", "date_label":"lunes, 16 de noviembre", "staff_name":null,
    "from":"09:00", "until":"17:00", "from_label":"9:00 a. m.", "until_label":"5:00 p. m.",
    "step_minutes":30, "first_start_at":"2026-11-16T14:00:00.000Z", "until_start_at":"2026-11-16T22:00:00.000Z" } ] }
```

A fully booked / closed day — no windows (an empty list, never a silent cut):

```
GET /api/scheduling/v1/availability?site_id=…&service_id=…&staff=Falla&from=…&to=…&compact=true
→ 200 { "has_availability": { "2026-11-17": false }, "start_windows": [], "start_windows_truncated": false }
```

Exact-time check — "¿puede a las 2:00 p. m. con Falla?":

```
GET /api/scheduling/v1/availability?site_id=…&service_id=…&staff=Falla&at=14:00&from=…&to=…
→ 200 { "exact_time": {
  "at":"14:00", "at_label":"2:00 p. m.", "at_start_at":"2026-11-16T19:00:00.000Z",
  "can_start":true, "staff":[ { "id":"…", "name":"Falla" } ] } }
```

An off-grid or taken time returns `"can_start":false, "staff":[]`, and booking refuses that same
start. A bad `at` (not `HH:MM`, e.g. `25:00` or `9am`) → `400 invalid_request`.

### 1.12b Booking grid + nearest alternatives (FASE 3, additive)

The site's **«Intervalo de horarios»** (`sites.scheduling_config.slot_interval_min`: 15, 20, 30 or 60;
30 for a new site) is the grid of start times the bot and the public booking page offer AND accept,
counted from local midnight (14:00, 14:30…). `slots`, `free_blocks`, `start_windows` already follow it.
The team in the Agenda is not held to it (its starts are checked at the exact minute).

- **`exact_time`** (with `?at=`) keeps every field above and adds `on_grid` (is `at` a grid tick),
  `step_minutes` (the grid) and `alternatives: { before, after }` — the nearest valid starts that day
  strictly before / after `at`, for the `staff` asked for or any professional. Each is
  `{ start_at, day, time, start_label, staff:[{id,name}] }` or `null` when there is none that day.
  They come from the same engine, so each passed every rule (hours, breaks, time off, appointments,
  buffers, minimum notice, horizon, service duration, closing margin).
- **A refused booking / reschedule** (`409 unavailable | no_staff | conflict_slot` — same codes,
  same `error` object) now also carries a top-level `alternatives` block:
  `{ requested:{day,time,start_label}, on_grid, step_minutes, before, after }`. An off-grid start is
  `unavailable` with the message `That time is not on the booking grid: appointments start every N
  minutes. Nearest valid times: HH:MM and HH:MM.` For a reschedule the alternatives are computed for
  THAT move (the appointment's own time is free for it, its booked duration must fit).

```
POST /api/scheduling/v1/appointments  { …, "staff":"Falla", "day":"2026-11-16", "time":"14:15" }
→ 409 {
  "error": { "code":"unavailable", "message":"That time is not on the booking grid: appointments start every 30 minutes. Nearest valid times: 14:00 and 14:30. Other times available with Falla that day: …" },
  "alternatives": {
    "requested": { "day":"2026-11-16", "time":"14:15", "start_label":"2:15 p. m." },
    "on_grid": false, "step_minutes": 30,
    "before": { "start_at":"2026-11-16T19:00:00.000Z", "day":"2026-11-16", "time":"14:00", "start_label":"2:00 p. m.", "staff":[{"id":"…","name":"Falla"}] },
    "after":  { "start_at":"2026-11-16T19:30:00.000Z", "day":"2026-11-16", "time":"14:30", "start_label":"2:30 p. m.", "staff":[{"id":"…","name":"Falla"}] }
  }
}
```

The public page's refusal (`409 slot_taken`) carries the same `alternatives` with times only (no staff).

### 1.13 Compact responses + labels for conversational callers (E-4, additive)

The SAFE trims from the output catalog (`docs/machine-api-output-catalog.md`). All additive —
the full shapes are unchanged, so programmatic callers are unaffected.

- **`?compact=true` on the appointments list** (`GET /api/scheduling/v1/appointments`) — each
  row trimmed to `id, status, service_name, staff_name, day, date_label, start_label,
  end_label, time, contact{name}`. Measured ~4 621 B → ~1 273 B (−74 %) for 5 rows.
- **`staff_name` on EVERY appointment object** (list, create, cancel, reschedule, confirm,
  complete, no-show) — so an agent says "con Ana" without mapping a UUID. Resolved in one
  lookup per response (the list gets it from its join).
- **`?compact=true` on the CRM contact summary** (`GET /contacts/{id}` and `/lookup`) — keeps
  id, name, stage, is_customer, visits, no_shows, consent, identities (kind+value), tags,
  custom_fields, and a labeled compact `next_appointment`; drops `owner_user_id`,
  `next_appointment.public_reference`, the raw `created_at`/`created_at_local` note pair, and
  identity labels. Measured ~1 266 B → ~795 B (−40 %).
- **`price_label` on service objects** (`GET /services`) — Colombian format from the raw
  `price` (`"35000.00"` → `"$35.000"`; cents kept as `"$2.500,50"`); raw `price` unchanged.
- **`description` on service objects** (`GET /services`) — the operator's optional "what this
  includes" text (plain text, ≤ 500 chars), so an agent can answer "¿qué incluye X?" from data
  instead of inventing it. `null` when unset. Additive: every existing field keeps its shape.

Executed (`Bearer` with `scheduling.read` + `X-Workflow-Ref`), one service with a description
and one without:

```
GET /api/scheduling/v1/services?site_id=…
→ 200 {
  "services": [
    { "id": "437bb0c3-…", "name": "Beard trim", "description": null,
      "duration_min": 30, "price": "15.00", "price_label": "$15",
      "buffer_before_min": 0, "buffer_after_min": 0, "featured": false },
    { "id": "1e7d3aa6-…", "name": "Haircut",
      "description": "Incluye lavado, corte a tijera y peinado final.",
      "duration_min": 60, "price": "30.00", "price_label": "$30",
      "buffer_before_min": 0, "buffer_after_min": 0, "featured": false }
  ]
}
```

**Guidance for a conversational (LLM) caller:** **send `compact=true`** on availability,
appointments and contact reads; on availability **read `start_windows` first** (the PRIMARY
surface — the ranges to offer aloud: "de `from_label` a `until_label`", where `until` is the last
time the service can START), use `?at=HH:MM` to validate the exact time the customer picks, and fall
back to the compact slots only to pin a specific booking instant (`first_start_at` is bookable
verbatim); and **resolve by name and day+time, never by UUID**
(service/staff by name, appointments by `phone`+`current_day`+`current_time` via the
`by-time` path). UUIDs remain for programmatic callers.

---

## 2. The families

### 2.1 Handoff — capability `handoff`
The conversation contract (inbound messages, mode checks, human escalation, outbound
send) is specified — authoritatively — in **[handoff-contract-v1.md](./handoff-contract-v1.md)**.
It is NOT restated here. C-5 only adds that these routes now require the `handoff`
capability; refusal bodies are unchanged. Zero-breakage smoke (legacy token), run live:

```
POST /api/handoff/v1/messages     → 201  { "message_id": "6c12…", "conversation": { "id": "656f…", "mode": "bot", "assigned_agent": null } }
GET  /api/handoff/v1/mode?…       → 200  { "mode": "bot", "as_of": "2026-08-03T19:47:05.710Z" }
POST /api/handoff/v1/escalations  → 201  { "conversation": { "id": "656f…", "mode": "pending", "assigned_agent": null } }
```

### 2.2 Scheduling — capability `scheduling.read` (reads) / `scheduling.write` (writes)
The machine-readable source of truth for request/response schemas is
**[scheduling-openapi.yaml](./scheduling-openapi.yaml)** (OpenAPI 3.1, reconciled with the
C-1 corrections — it documents the `X-Workflow-Ref` header and the workflow-ref scope
model). Endpoints:

| Method + path | Capability |
|---|---|
| `GET /api/scheduling/v1/sites` (hours, public contact, closures of the next 14 days) | `scheduling.read` |
| `GET /api/scheduling/v1/services?site_id=` | `scheduling.read` |
| `GET /api/scheduling/v1/staff?site_id=&(service_id\|service)=&bookable=true` | `scheduling.read` |
| `GET /api/scheduling/v1/availability?site_id=&service_id=&from=&to=&staff_id=` | `scheduling.read` |
| `GET /api/scheduling/v1/appointments?…` | `scheduling.read` |
| `POST /api/scheduling/v1/appointments` (requires `Idempotency-Key`) | `scheduling.write` |
| `POST /api/scheduling/v1/appointments/{id}/{cancel,confirm,complete,no-show,reschedule}` | `scheduling.write` |

See §3 for a runnable end-to-end sequence.

#### 2.2a Booking contact data — name, email, phone, third-party (PHASE 2 §2)

`POST /api/scheduling/v1/appointments` resolves (or creates) the **attendee's** contact and stores
the data the bot collects. The bot asks for **name** and **email at every booking** (email optional
if the customer refuses). Fields on the create body:

| Field | Meaning |
|---|---|
| `customer_name` | The attendee's name. Stored on their contact. **Empty/blank is ignored** — it never overwrites a stored name. |
| `customer_email` | The attendee's email (optional). **Validated**: a non-empty value that isn't a real address → `422 invalid_email`. Empty/blank is ignored (never overwrites, never stored as ""). Stored as an `email` identity + the contact's email. |
| `channel_user_id` | The **writer**'s channel id (who is sending the messages). |
| `customer_phone` | **Who the appointment is FOR** (the attendee). Omit it for a self-booking. |
| `identities[]` | Extra identities to attach to the attendee (`{kind:'phone'|'email'|'external', value}`). |

**The phone rule (no duplicate contacts):**
- When the conversation already has a **real WhatsApp phone** (the writer's `channel_user_id` is that
  phone), the bot does **not** send `customer_phone` again — the writer is already keyed by it.
- When the writer's contact has only a **BSUID / `@username`** (no phone) and the customer gives a
  phone for **themselves**, the bot sends it in **`identities`** (not `customer_phone`): it attaches
  to the **same** contact (no duplicate). `customer_phone` is reserved for a *different* attendee.

**Third-party ("booked-by", audit G-12):** when the bot books **for someone else** — `customer_phone`
= the other person (+ their `customer_name`, and `customer_email` if given) while `channel_user_id` is
the writer — the attendee gets **their own contact** with origin `booked_by_contact` and
`origin_ref_contact_id` = the writer's contact, and the appointment records `booked_by_contact_id` =
the writer. This is now captured on **every** such booking (even when the attendee already exists),
not only on first contact creation. *Why none were recorded in production:* the bot was self-booking
(writer = attendee) so the third-party shape never occurred, and the old code only stamped the booker
when it also created the attendee contact — both fixed here (see the n8n notes).

**Executed example — a third-party booking** (the writer `wa:1150` books for Beto at `+57 300 999 8877`):

```
POST /api/scheduling/v1/appointments
Authorization: Bearer <token>
X-Workflow-Ref: gallery-main
Idempotency-Key: n8n:conv42:1

{ "site_id":"…","service":"Corte","day":"2026-12-02","time":"10:00",
  "channel":"whatsapp","channel_user_id":"wa:1150",
  "customer_phone":"+573009998877","customer_name":"Beto","customer_email":"beto@example.com" }

→ 201  { "appointment": { "id":"…", "contact": { "name":"Beto" } } }
   • Beto's contact: origin_kind = booked_by_contact, origin_ref_contact_id = <wa:1150's contact>
   • appointments.booked_by_contact_id = <wa:1150's contact>
```

### 2.3 CRM — capability `crm.read` (reads) / `crm.write` (writes)
Fully specified here (no other document). **Channel-blind**: no field or code names a
channel; identities are `phone` / `email` / `external`.

#### Contact shapes: full (reads) vs enrichment (writes)
Two response shapes, split deliberately:
- **Reads** — `GET /contacts/{id}` and `/lookup` — return the **full contact summary** below
  (incl. `next_appointment`). They accept **`?compact=true`** for a conversational caller —
  the leaner shape in §1.13 (drops `owner_user_id`, `next_appointment.public_reference`, the raw
  note `created_at` pair, identity labels; keeps the spoken labels).
- **Writes** — `upsert`, `PATCH /contacts/{id}`, and tag attach/detach — return the
  **enrichment shape** (D-3): `{ id, name, stage, consent, custom_fields, identities[], tags[] }`
  and **nothing appointment-shaped** — no `next_appointment`, no appointment id / time / status.
  A contact write must never look like a booking confirmation (a bot that saw a booking-like
  field in a non-booking response once announced an appointment it had never made). To read a
  contact's `next_appointment`, call the GET/lookup read.

The full read shape:
```json
{
  "id": "…", "name": "…|null", "stage": "new|active|customer|archived",
  "owner_user_id": "…|null", "is_customer": false, "visits": 0, "no_shows": 0,
  "consent": "unknown|opted_in|opted_out", "custom_fields": { },
  "identities": [ { "kind": "phone|email|external", "value": "…", "label": "…|null" } ],
  "tags": [ "…" ],
  "next_appointment": {
    "id","public_reference","service_name","staff_name","status",
    "start_at": "2026-08-05T16:00:00.000Z",          // canonical UTC
    "start_local": "2026-08-05T11:00:00-05:00",       // E-3: local labels (site tz unless ?tz)
    "start_label": "11:00 a. m.", "date_label": "miércoles, 5 de agosto", "day": "2026-08-05"
  } | null,
  "recent_notes": [ {
    "id", "body", "author": "user|automation|system",
    "created_at": "…Z", "created_at_local": "…-05:00", "created_at_label": "martes, 4 de agosto, 5:24 p. m."
  } ]
}
```
**Timestamp rule (E-3): no machine-API response exposes a timestamp without a local label
beside it** — a raw UTC value alone is a trap for an LLM consumer (an agent read a
`16:00Z` next_appointment and told the customer "4:00 p. m." instead of 11:00 a. m.). Every
`*_at` gets `*_local` (offset-ISO) + a spoken `*_label`, formatted with the SAME C-6 helper.
`next_appointment` uses the appointment's SITE timezone; site-less timestamps (notes) use
the client's site timezone. Both routes honor `?tz` / `?locale` to override. (The sole
exception is the handoff `mode` endpoint's `as_of`, a control-plane "evaluated-at now"
marker that is never read to a customer.)
`is_customer` / `visits` / `no_shows` / `next_appointment` are **derived** from the
contact's appointments (never stored). Every write records the `crm_activity_events` audit
fact C-3 defines, attributed to the **automation** — so the record's timeline shows
automation-driven changes as "Automation", not "System".

#### `GET /api/crm/v1/contacts/lookup?phone=&email=&external_id=` — `crm.read`
Read-only resolution through the identity model; the value is normalized before lookup;
**creates nothing**. `404` when unknown (so an agent can ask "do we know this person?").

```
GET /api/crm/v1/contacts/lookup?phone=%2B573001234567
Authorization: Bearer hk_…      X-Workflow-Ref: demo-crm-wf
→ 404
{ "error": { "code": "not_found", "message": "No contact matches that identity." } }
```

#### `POST /api/crm/v1/contacts/upsert` — `crm.write`
Body: `{ phone?, email?, external_id?, name?, whatsapp_username?, custom_fields?, consent?, source_label?, identities? }`
(at least one identity required). The **only** write path that may create a contact — through
the identity chokepoint (the same person can't fork into two contacts; duplicate candidates
are recorded, never silently merged). Field semantics an integrator can rely on:
- **`identities` — additive multi-identity (I-1).** An optional array of `{ kind, value, label? }`
  (`kind` ∈ `phone`|`email`|`external`, ≤20) declaring **every** identifier known for this
  person, attached alongside the primary `phone`/`email`/`external_id`. `external` values are
  stored **verbatim as opaque** (never re-read as a phone). They funnel through the SAME
  chokepoint, so a declared identity owned by a **different** existing contact records a
  duplicate candidate and resolves to the oldest — it is never merged or stolen. Omitting it is
  byte-identical to before.
- **`name`, `email` — fill-empty.** Written only when the stored value is empty; a non-empty
  stored value is **never** overwritten (correcting a name is a human's job, not a bot's guess).
- **`whatsapp_username` — display/contact-point only (JP-3).** The customer's visible WhatsApp
  handle (`contacts[0].profile.username`), stored without the "@", length-capped, sentinel-ignored,
  with a last-seen time; a changed handle is timelined. **IDENTITY RULE: it is NEVER a match key** —
  it never finds, matches or merges a contact (a username can change hands). The phone is the primary
  identifier when present, the BSUID the stable fallback; the username is neither. **Prefer sending it
  on the inbound message push** (`POST /api/handoff/v1/messages`) so a change is caught per message;
  this upsert field is the alternative for a profile-sync node.
- **`consent` — overwrites.** An explicit `opted_out` sticks, always. Consent is STORE-ONLY:
  recorded and displayed, and **never** gates a service reply — a handoff/inbox send is never
  blocked by it.
- **`custom_fields` — PARTIAL, validated.** Only the keys you send are touched; every other
  stored key is **preserved** (a merge, not a replace — a full-object replace would erase every
  unsent field). Send a key as `""`/`null` to clear just that one. Each key is validated against
  the client's field definitions — unknown key or wrong type → `422 validation` naming the field.

Returns the **enrichment shape** (no `next_appointment` — see "Contact shapes" above):
```
POST /api/crm/v1/contacts/upsert
Authorization: Bearer hk_…      X-Workflow-Ref: demo-crm-wf
{ "phone": "+57 300 123 4567", "name": "Camila Torres", "source_label": "whatsapp" }
→ 200
{ "contact": { "id": "0e40…", "name": "Camila Torres", "stage": "new", "consent": "unknown",
  "custom_fields": {},
  "identities": [ { "kind": "phone", "value": "+573001234567", "label": "whatsapp" } ],
  "tags": [] } }
```
Re-upserting with a **differently-formatted** phone resolves the SAME contact and does not
overwrite the name (verified live):
```
POST …/upsert   { "phone": "573-001-234-567", "name": "Should Not Overwrite" }
→ 200   contact id 0e40… unchanged, name still "Camila Torres"
```

#### `GET /api/crm/v1/contacts/{contact_id}` — `crm.read`
Returns the contact summary; `404` (indistinguishable) for an unknown or cross-client id.

#### `PATCH /api/crm/v1/contacts/{contact_id}` — `crm.write`
Body: `{ name?, email?, stage?, consent?, custom_fields? }`. This is the operator/UUID
correction path: `name`/`email` **overwrite** here (distinct from upsert's fill-empty), and
`stage`/`consent` overwrite. `custom_fields` is the same **PARTIAL** merge as upsert (only the
sent keys change; `""`/`null` clears one), validated against the client's definitions — an
unknown key or wrong type is `422 validation` naming the field. Returns the **enrichment shape**
(no `next_appointment`):
```
PATCH …/{id}   { "stage": "active", "consent": "opted_out", "custom_fields": { "barbero_preferido": "Ana" } }
→ 200   contact stage="active", consent="opted_out", custom_fields={ "barbero_preferido": "Ana" }

PATCH …/{id}   { "custom_fields": { "no_such_field": "x" } }
→ 422   { "error": { "code": "validation", "message": "unknown custom field: no_such_field" } }

PATCH …/{id}   { "custom_fields": { "barbero_preferido": 123 } }
→ 422   { "error": { "code": "validation", "message": "barbero_preferido must be text" } }
```

#### Identity-addressable writes — `by-identity` (D-3, additive)
An agent must never handle a contact UUID (single-character transcription errors caused two
production incidents). So the notes + tags write routes accept the literal path segment
**`by-identity`** in place of `{contact_id}` — the CRM analogue of scheduling's **`by-time`**
(§1.10), the SAME convention: a sentinel occupying the existing dynamic segment, with the
identity in the request **body**. Then `phone` (or `email` / `external_id`) in the body
resolves the contact through the identity model (normalized first — E.164 phone, lowercased
email — never a string compare).

These routes **never create** a contact — creation belongs to `upsert` and the D-2 inbound
hook. A write to an unknown identity is an **error**, not an invitation:
- exactly one match → act on it;
- none → `404 contact_not_found` (message names the next step: upsert, or check the id);
- more than one (e.g. a `phone` and an `email` that belong to different contacts) →
  `400 ambiguous_match` listing the ids.

A UUID `{contact_id}` still works, byte-identically, for programmatic callers.

#### `POST /api/crm/v1/contacts/{contact_id}/notes` — `crm.write`
`{contact_id}` is a UUID **or** `by-identity`. Body: `{ body, phone?, email?, external_id? }`
(the identity fields are read only on the `by-identity` path). An **automation-authored** note
(renders in the timeline as "Automation"). Replay-safe with `Idempotency-Key`:
```
POST …/{id}/notes            Idempotency-Key: note-key-1   { "body": "Cliente prefiere las mañanas." }
→ 201   { "note": { "id": "4c37…", "body": "Cliente prefiere las mañanas.", "author": "automation", "created_at": "…" } }
POST …/by-identity/notes     { "body": "…", "phone": "+573001234567" }   → 201   (resolved by phone; never creates)
POST …/by-identity/notes     { "body": "…", "phone": "+570000000000" }   → 404   contact_not_found
```

#### `POST /api/crm/v1/contacts/{contact_id}/tags` — `crm.write`
`{contact_id}` is a UUID **or** `by-identity`. Body: `{ tag, phone?, email?, external_id? }`
— tag **by name** (agents don't know ids): creates the tag for the client if absent, then
attaches idempotently. Returns the **enrichment shape** (now including the tag; no
`next_appointment`). `DELETE /api/crm/v1/contacts/{contact_id}/tags/{tag}` (name, url-encoded)
detaches idempotently — for `by-identity`, the identity rides in the DELETE body.
```
POST …/{id}/tags              { "tag": "VIP" }                       → 200   contact.tags: [ "VIP" ]
POST …/by-identity/tags       { "tag": "VIP", "phone": "+573001234567" }  → 200   (resolved by phone)
DELETE …/by-identity/tags/VIP { "phone": "+573001234567" }           → 200   contact.tags: [ ]
```

#### `GET /api/crm/v1/field-definitions` — `crm.read`
The client's enabled contact field definitions — makes the API self-describing.
```
→ 200
{ "field_definitions": [ { "key": "barbero_preferido", "label": "Barbero preferido", "type": "text", "options": null } ] }
```

#### Isolation (verified live)
```
GET  /api/crm/v1/contacts/{tenant-B contact id}    (tenant-A token)  → 404 not_found
GET  /api/crm/v1/field-definitions  X-Workflow-Ref: <tenant-B wf>    → 404 not_found
GET  /api/crm/v1/field-definitions  X-Workflow-Ref: (blank)          → 400 workflow_ref_required
```

### 2.4 Catalog — capability `catalog.read`
What the business SELLS (products), as opposed to what it DOES (services, §2.2). **INFORM
ONLY**: there is exactly one endpoint, it is read-only, and nothing in the family lets an
agent order, hold, reserve or price-change anything. A product is generic — the first user
is a barbershop selling waxes and oils, but the field names never say so.

#### `GET /api/catalog/v1/products` — `catalog.read`
The ACTIVE products of the client the workflow ref resolves to. Optional query params:
- `q` — matches the product NAME, case- **and accent-insensitively** (`?q=balsamo` finds
  "Bálsamo").
- `category` — exact, case-insensitive category match.

Rules that matter to an agent:
- **Out-of-stock products ARE returned**, with `in_stock: false`, so the agent can say
  "lo tenemos, pero ahora está agotado" instead of "no existe".
- Archived products are never returned. An empty catalogue is `{ "products": [], "truncated": false }`, never an error.
- Sorted by `(sort_order, name)`. Capped at **200**; `truncated` is `true` when the cap hid rows.
- `price` is the raw stored value; `price_label` is the SAME canonical money label services
  use (§1 E-4), so a product and a service at the same price read identically.

Executed live (`X-Workflow-Ref: <catalog wf>`, token with `catalog.read`):
```
GET /api/catalog/v1/products
→ 200
{
  "products": [
    {
      "id": "05a19984-ba0d-4d31-a551-c31b9181341c",
      "name": "Bálsamo para barba",
      "description": "Hidrata y da forma a la barba sin apelmazar.",
      "price": "30.00",
      "price_label": "$30",
      "category": "Barba",
      "in_stock": true
    },
    {
      "id": "7d3612f5-e8fb-4080-9122-2e3cc5eba373",
      "name": "Óleo nocturno",
      "description": null,
      "price": "52000.00",
      "price_label": "$52.000",
      "category": "Barba",
      "in_stock": false
    },
    {
      "id": "ccf66ebc-fdce-4ba9-8e6a-6001e082942d",
      "name": "Shampoo sólido",
      "description": null,
      "price": "18000.00",
      "price_label": "$18.000",
      "category": "Cabello",
      "in_stock": true
    }
  ],
  "truncated": false
}
```

#### Refusals + isolation (verified live)
```
GET /api/catalog/v1/products   (token WITHOUT catalog.read)            → 401 unauthorized
GET /api/catalog/v1/products   X-Workflow-Ref: (blank)                 → 400 workflow_ref_required
GET /api/catalog/v1/products   X-Workflow-Ref: <another client's wf>   → 403 module_disabled (or 404 not_found if the ref is unknown)
GET /api/catalog/v1/products   (tenant-A token, tenant-B workflow)     → 404 not_found
```
A token scoped to client A can never list client B's products: tenant + client are derived
from the token + workflow ref, never sent by the caller.

### 2.5 Pipeline (sales) — capability `pipeline.write`

**The bot qualifies.** One endpoint lets the n8n agent mark the CURRENT conversation's sale
(the "opportunity") as **qualified**, with evidence, through the same PL-1 rules engine the
Setter's pipeline board uses. The Setter can still correct it in the UI afterwards. Generic:
nothing here names a channel, a vertical or a product.

**Business definition (decided by the operator — guidance for the workflow author).** An
opportunity is **qualified** when the customer has said **WHAT** service they want **and WHEN**
— a specific day or a near range: `"hoy"`, `"mañana"`, `"el sábado"`, `"esta semana"`. Vague
timing (`"algún día"`, `"después miro"`) does **not** qualify. The **bot decides** when this is
true; the endpoint records it. Send the two pieces of evidence as `service` and `timeframe`.

#### `POST /api/crm/v1/opportunities/qualify` — `pipeline.write`

Identity is id-free, exactly like every other machine write: the token + `X-Workflow-Ref` fix
the tenant + client; `conversation_ref` (the same value the handoff/messages push uses — the
customer's `wa_id`, or their `user_id` when there is no phone) resolves the conversation and its
contact. The caller **never** sends a tenant, client, contact or opportunity id.

Body:

| Field | Required | Rules |
|---|---|---|
| `conversation_ref` | yes | the conversation's ref; sentinel-guarded (a placeholder like `"undefined"` → 422) |
| `service` | yes | what the customer wants; ≤ 120 chars; sentinel-guarded |
| `timeframe` | yes | when: a day or near range; ≤ 120 chars; sentinel-guarded |
| `message_ref` | no | the inbound message's external id that carried the evidence. Stored **only** when it resolves to a message of THIS conversation; otherwise silently ignored |
| `identities` | no | extra `[{kind,value,label?}]` to attach to the contact (same shape as the other writes) |

What it does (all through the engine, actor = `bot`), keyed on the contact's one open sale:
- **open sale at `lead`** → qualify it (`lead` → `qualified`), one stage event.
- **open sale already `qualified`/`booked`** → no change.
- **the latest sale is won (attended)** → no change (a completed sale is terminal).
- **no open sale** → open a NEW sale directly at `qualified` with the evidence, following PL-1's
  opening/origin rules (origin = the contact's latest ad touch inside the brief window, if any).
- **the latest sale was lost inside the reopen window** → reopen it (an ordinary inbound usually
  has already) and, if it came back at `lead`, qualify — both recorded. Lost **outside** the
  window → a new sale.

It is **naturally idempotent**: a repeat writes **no** event and never overwrites the earlier
evidence. Response is minimal — the state the bot can read back plus whether this call moved it,
with **no internal ids**:

```json
{ "stage": "qualified", "status": "open", "changed": true }
```

It is **fail-safe**: it only ever touches opportunities, so nothing here can affect a message
write or a booking; any failure returns the standard error (`503 pipeline_unavailable`) and the
conversation is unaffected.

Executed live (`X-Workflow-Ref: <crm wf>`, token with `pipeline.write`):

```
POST /api/crm/v1/opportunities/qualify
{ "conversation_ref": "573001112233", "service": "Corte + barba", "timeframe": "mañana", "message_ref": "wamid.HBgLNTES" }
→ 200
{ "stage": "qualified", "status": "open", "changed": true }
```
```
# the same call again — idempotent, no second event, evidence untouched
POST /api/crm/v1/opportunities/qualify
{ "conversation_ref": "573001112233", "service": "Corte + barba", "timeframe": "mañana" }
→ 200
{ "stage": "qualified", "status": "open", "changed": false }
```
```
# a conversation with no open sale → a new one is created directly at qualified
POST /api/crm/v1/opportunities/qualify
{ "conversation_ref": "573009998877", "service": "Color", "timeframe": "el sábado" }
→ 200
{ "stage": "qualified", "status": "open", "changed": true }
```
```
# a token WITHOUT pipeline.write → the same 401 as a bad token (reconnaissance-resistant, §1.3)
POST /api/crm/v1/opportunities/qualify   (token with crm.write only)
→ 401
{ "error": { "code": "unauthorized", "message": "Invalid or missing credentials." } }
```

Other refusals follow §1.5 exactly: a garbage `conversation_ref` / `service` / `timeframe` →
`422` (`invalid_conversation_ref` / `invalid_body`); a missing `X-Workflow-Ref` → `400`
`workflow_ref_required`; a foreign/unknown workflow ref → `404 not_found`; the CRM module off
for the client → `403 module_disabled`.

**The exact fields the n8n tool sends:** `conversation_ref` (required), `service` (required),
`timeframe` (required), and optionally `message_ref`. Nothing else — no ids, no tenant, no client.

---

## 3. Getting started for an n8n AI agent — the booking conversation

The complete "customer wants a haircut" flow, as a numbered call sequence. Reads need
`scheduling.read` + `crm.read`; writes need `scheduling.write` + `crm.write`. Every call
sends `Authorization: Bearer hk_…` and `X-Workflow-Ref: demo-crm-wf`. Real outputs:

**1. Resolve or create the contact** (so the appointment attaches to a real person):
```
POST /api/crm/v1/contacts/upsert   { "phone": "+57 300 123 4567", "name": "Camila Torres", "source_label": "whatsapp" }
→ 200   contact id 0e4031df-…
```

**2. List services** for the site (the site id comes from `GET /api/scheduling/v1/sites`):
```
GET /api/scheduling/v1/services?site_id=e5793e2a-…
→ 200   { "services": [ { "id": "90767852-…", "name": "Corte de cabello", "duration_min": 45, "price": "35000.00", … }, … ] }
```

**3. List staff** (optionally only those who can do a service). See
[Staff list](#19a-staff-list-bookable--public-fields) below for the `bookable` filter and the
item shape.
```
GET /api/scheduling/v1/staff?site_id=e5793e2a-…&service_id=90767852-…
→ 200   { "staff": [ { "id": "07d603c3-…", "name": "Ana", "site_id": "e5793e2a-…", "public_title": "Barbero senior", "public_bio": "12 años cortando en la zona." }, { "id": "…", "name": "Beto", "site_id": "e5793e2a-…", "public_title": null, "public_bio": null } ] }
```

**4. Ask for availability** (an ISO window; ≤ 45 days). Each slot carries UTC + local
(C-6). No `tz` was passed, so labels are in the site's own timezone (`timezone_used`):
```
GET /api/scheduling/v1/availability?site_id=e5793e2a-…&service_id=90767852-…&from=2026-08-05T12:00:00Z&to=2026-08-05T23:00:00Z
→ 200
{ "site": { "id": "e5793e2a-…", "timezone": "America/Bogota", "timezone_used": "America/Bogota" },
  "slots": [ { "start_at": "2026-08-05T13:00:00.000Z", "service_end_at": "2026-08-05T13:45:00.000Z",
               "start_local": "2026-08-05T08:00:00-05:00", "end_local": "2026-08-05T08:45:00-05:00",
               "start_label": "8:00 a. m.", "end_label": "8:45 a. m.", "date_label": "miércoles, 5 de agosto", "day": "2026-08-05",
               "staff_id": "07d603c3-…", "available_staff_ids": [ "07d603c3-…", "f64bda…" ], "candidates": [ … ] }, … ] }
```
Pass `&tz=America/Mexico_City` and the SAME slot returns identical `start_at` with
`start_local: "2026-08-05T07:00:00-06:00"`, `start_label: "7:00 a. m."`, and the same set
of slots — presentation only. An invalid `tz` → `400 { "error": { "code":
"invalid_request", "message": "tz is not a valid IANA timezone name: …" } }`.

**5. Create the appointment** with an `Idempotency-Key` (pick a slot's `start_at` +
`staff_id`):
```
POST /api/scheduling/v1/appointments   Idempotency-Key: book-key-1
{ "site_id": "e5793e2a-…", "service_id": "90767852-…", "staff_id": "07d603c3-…",
  "start_at": "2026-08-05T13:00:00.000Z", "customer_name": "Camila Torres",
  "customer_phone": "+573001234567", "channel": "whatsapp", "channel_user_id": "573001234567" }
→ 201
{ "appointment": { "id": "19bddd34-…", "public_reference": "e4bbb506-…", "status": "scheduled",
                   "service_name": "Corte de cabello", "start_at": "2026-08-05T13:00:00.000Z",
                   "start_local": "2026-08-05T08:00:00-05:00", "start_label": "8:00 a. m.",
                   "date_label": "miércoles, 5 de agosto", "day": "2026-08-05",
                   "contact_id": "0e40…",
                   "contact": { "id": "0e40…", "name": "Camila Torres", "primary_identity": "+573001234567" }, … } }
```
Round-trip verified live: the availability slot's `start_at` passed back verbatim books
that exact instant, and the appointment's local fields match the slot's.

**Who the appointment is FOR vs. where the request CAME FROM (QA-3).** These are two
different things and the fields are split accordingly — get this wrong and one person's
appointment lands on another's record:

- **`customer_phone` identifies WHO THE APPOINTMENT IS FOR.** When present it resolves (or
  creates) that person's contact through the identity spine, and **that contact owns the
  appointment** — even if the message came from someone else's WhatsApp. So a customer
  booking for a brother sends the brother's `customer_phone`; the brother becomes his own
  contact and the appointment is his. `customer_phone` is NEVER merged with `channel_user_id`
  into one contact.
- **`channel_user_id` / `conversation_ref` identify WHERE THE REQUEST CAME FROM** — the
  writer's conversation. They set the appointment's `source_conversation_id` (attribution)
  and **never re-link that conversation to the `customer_phone` contact.** The conversation
  stays owned by the writer.
- **Omit `customer_phone` for a normal self-booking** — then `channel_user_id` is the
  customer, exactly as before.
- **`identities` (I-1, optional).** The same additive array of `{ kind, value, label? }` accepted
  by the messages push and the CRM upsert — every identifier known for the appointment's
  **contact** (the attendee). They attach through the same chokepoint to whichever contact the
  booking resolves (the `customer_phone` attendee, or the `channel_user_id` writer). They are
  **ignored on the explicit `contact_id` path**, which never mutates the contact. Declared
  identities that belong to a different existing contact flag a duplicate candidate and resolve
  to the oldest — never merged.

**Booking for a third party — the n8n request shape.** Send the writer's conversation fields
AND the attendee's phone; omit nothing else:
```
POST /api/scheduling/v1/appointments   Idempotency-Key: book-key-3
{ "site_id": "…", "service_id": "…", "start_at": "…",
  "channel": "whatsapp", "channel_user_id": "573058830676",   // WHERE it came from (the writer)
  "conversation_ref": "573058830676",                          // → source_conversation_id (attribution)
  "customer_phone": "3058830677", "customer_name": "Hermano" } // WHO it's for (the third party)
→ 201  appointment.contact_id = the BROTHER's contact; the writer's conversation is untouched.
```

**Local phone numbers (no country code).** A WhatsApp `channel_user_id` always carries the
country code, but a `customer_phone` a customer TYPES may be local ("3058830677",
"305 883 0676"). It is normalized against the **site's dialing region, derived from the
site's timezone** (e.g. `America/Bogota` → +57, national length 10): a local number gets the
country code prepended, a number that already carries one (or a `+`) is left as-is, and the
LOCAL and full forms of the same number resolve to the **same** contact. A number whose
length matches no known format is **rejected** rather than guessed:
```
POST …/appointments   { …, "customer_phone": "88830676" }
→ 400 { "error": { "code": "invalid_phone",
        "message": "Could not read the phone number “88830676”. Send it with the country code, e.g. +57 300 123 4567." } }
```
(For a site whose timezone is not a mapped dialing region, a bare local number falls back to
the prior behavior; send `customer_phone` with a `+` and its country code to be unambiguous.)

**6. Retry safely** — the same key replays the original (no double-book):
```
POST /api/scheduling/v1/appointments   Idempotency-Key: book-key-1   (same body)
→ 200   same appointment id 19bddd34-…
```

**7. Handle a taken slot** — a different customer, same slot → re-offer availability:
```
POST /api/scheduling/v1/appointments   Idempotency-Key: book-key-2   { …same start_at, different customer… }
→ 409   { "error": { "code": "unavailable", "message": "That time is no longer available." } }
```
(A concurrent race that passes availability but loses the write returns `409 conflict_slot`
— the GiST exclusion constraint. Either way: re-offer slots from step 4.)

**8. Later reads — "when is my appointment?"**
```
GET /api/crm/v1/contacts/{id}   → 200   contact.next_appointment: { service_name, staff_name, start_at, status }
GET /api/scheduling/v1/appointments?contact_id={id}   → 200   { "appointments": [ … ] }
```

**9. Confirm / reschedule / cancel:**
```
POST /api/scheduling/v1/appointments/19bddd34-…/confirm      → 200   status "confirmed"
POST /api/scheduling/v1/appointments/19bddd34-…/reschedule   { "start_at": "2026-08-05T15:00:00.000Z", "staff_id": "07d603c3-…" }
→ 200   start_at moved, status "confirmed", version bumped
POST /api/scheduling/v1/appointments/19bddd34-…/cancel       { "reason": "customer request" }   → 200   status "cancelled"
```

---

## 4. How a business gets its own schedule (configuration, not code)

A barber's bookable times are **derived**, per staff member, from configuration — there is
no per-staff code:

```
bookable(staff) =  site opening hours
                 ∩ that staff member's working hours
                 − schedule exceptions (holidays, lunch, blocks)
                 − already-booked intervals (incl. service buffers)
```

The remaining free time is then **discretized into slots** using the site's
`scheduling_config`: `slot_interval_min` (the grid), `min_notice_min` (how soon is too
soon), `booking_horizon_days` (how far out), and per-service `buffer_before_min` /
`buffer_after_min` (cleanup/turnaround, added around the booked interval). Availability
(§3 step 4) applies all of this and returns only startable slots. So onboarding a business
is: create a site (hours + timezone + config) → add staff (working hours) → add services
(durations + buffers) → map which staff do which services. No code per business.

---

## Provenance

Every request/response above was executed against a local production build on 2026-08-03
(a throwaway two-tenant demo DB) and pasted verbatim; tokens are redacted to `hk_…`.
The full transcript (35 calls: capability enforcement, CRM behavior, isolation, the
scheduling smoke, and the handoff smoke) all returned the documented statuses.

**Superseded / reconciled:** `scheduling-openapi.yaml` remains the machine-readable schema
source for the scheduling family and is current (it already documents `X-Workflow-Ref`).
This document is the authoritative prose contract for the whole machine surface and the
sole specification for the CRM family.
