# Audit 2026-11 — Pipeline & Contacts (Phase 0, read-only)

- **Branch / commit:** `audit/pipeline-contacts-2026-11`, based on `origin/main` @ `4538a1b`.
- **Date:** 2026-11-10. **Author:** audit pass (read-only — no code, data or schema changed).
- **Scope:** the sales pipeline (opportunities), the October board numbers, the contacts fields and CSV export, escalation + bot capture, and the Origen/Campaña/Anuncio filters.
- **Method:** source trace (file:line evidence below) + a companion read-only SQL file, `docs/audit-2026-11-prod-queries.sql`, whose queries (`Q…`) the operator runs in production to turn each code finding into a number. Every finding is classified **BUG** (wrong data/behaviour), **GAP** (works but incomplete/unclear), or **OK** (correct, sometimes surprising-by-design).
- **One-line verdict:** the pipeline write-paths are sound and fail-safe, but the **reporting layer** has two defects that bias the board numbers (a UTC month window and an ad filter keyed to the wrong attribution column), the **public booking consent checkbox is never persisted**, and **`contacts.stage` never auto-advances** — which together explain most of the client's doubts.

---

## Executive summary — findings by severity

### BUG (wrong data or behaviour)

| ID | Finding | Evidence | Confirm with |
|----|---------|----------|--------------|
| **B-01** | **Pipeline period window is computed in UTC, not America/Bogotá.** The board/strip "octubre" cohort is `[2026-10-01T00:00Z, 2026-11-01T00:00Z)` — shifted 5 h from the local business day. Leads opened 19:00–23:59 Bogotá on the last day of a month land in the *next* month; 00:00–04:59 of the 1st also shift. The value dashboard, by contrast, passes `America/Bogota`. Biases every month/day cohort at the edges, including the October figures. | `web/lib/pipelinePeriod.ts:23,100-101,129-131` (all windows via `Date.UTC` + `getUTCFullYear/Month`, no tz) vs `web/components/value/ValueDashboard.tsx:155` (`America/Bogota`) | `QB2` |
| **B-02** | **Public booking consent is collected on screen but never stored.** The booking page's required privacy checkbox submits `privacy_accepted: true`, which the server validates and discards — it never passes `messagingConsent`/`consentSource` to the engine, and the engine only writes consent `if (input.messagingConsent)`. Every booking-page contact therefore keeps the default `messaging_consent='unknown'`. **This is why the CSV shows "Sin confirmar."** The authorization the operator relies on (habeas-data / data-processing consent) is not persisted. | `web/components/booking/DetailsStep.tsx:268-298` (checkbox) → `web/components/booking/BookingFlow.tsx:583-593` (`privacy_accepted:true`, no consent value) → `web/app/api/booking/[slug]/route.ts:224-248` (call omits consent) → `src/scheduling/booking.ts:419-421,446-448` (writes only if present) | `QC3` |
| **B-03** | **The Origen/Campaña/Anuncio filter attributes a sale by the *contact's* first touch, not the *opportunity's* own origin.** The cohort/board joins `contacts.first_touch_id → attribution_touches → ads → campaigns`; `opportunities.origin_touch_id` is written at open time but **never read** anywhere for filtering or display. A returning customer, a later touch, a merge, or a backfilled origin makes the funnel attribute the sale to the wrong ad — and the per-sale attribution the data model captures is dead data. | `src/db/repositories/pipeline.ts:388-399,424-426` (filter + join via `ct.first_touch_id`); `opportunities.origin_touch_id` has no read site (grep: engine writes + column list only) | `QB5` |
| **B-04** | **Booking race can link an active appointment to a non-advanced sale.** In `onBookingCreated`, if `tryOpen(stage='booked')` loses the one-open-per-contact race, the code re-locks the raced-in open sale, links the appointment, and `return`s — skipping `advanceToBooked`. A raced-in sale still at `lead`/`qualified` gets the appointment but is never moved to `booked`. Narrow concurrency window; the inline comment claims it advances "below" but the `return` prevents it. | `src/pipeline/engine.ts:300-310` (the `return` at :309 vs `advanceToBooked` at :314) | `QA5` |

### GAP (works but incomplete or unclear)

| ID | Finding | Evidence | Confirm with |
|----|---------|----------|--------------|
| **G-01** | **`contacts.stage` never auto-advances — it is 100 % manual.** Booking, completing, and paying never touch it; the only writer is the contact create/edit form (and a machine PATCH that explicitly sends `stage`). An imported/bot/booking-page/agenda contact keeps the default `'new'` ("Nuevo") forever. **This is the "has visits but still Nuevo" complaint.** The contact relationship stage and the opportunity funnel are two fully independent axes. | `src/db/repositories/contacts.ts:696` (sole writer); `migrations/1782000000000_crm-contacts.ts:50` (default `'new'`); no booking/pipeline path writes it | `QC1` |
| **G-02** | **"Calificado" can be reached with no qualification evidence and no qualified-stage event.** Opening/advancing straight to `booked` or `paid` `COALESCE`s `qualified_at=now()` and sets `qualified_implicitly=true` with no `qualified` transition event and no service/timeframe — yet the cohort counts it as *calificado* (its reached-chain ORs the later timestamps). So "9 calificados" mixes explicit bot/manual qualifications with implicit ones. | `src/pipeline/engine.ts:166-187,210-229,607-647` (COALESCE + `qualified_implicitly`); cohort OR-chain `pipeline.ts:413` | `QA10` |
| **G-03** | **Completion doesn't backfill `booked_at`/`qualified_at`.** The `completed → attended/won` UPDATE sets only `attended_at`; a sale completed with gaps (e.g. from B-04, or a direct walk-in completion) ends with `attended_at` set but earlier stage timestamps NULL. Only the payment path (`payInPlace`) backfills the chain. Per-stage timestamps are therefore internally inconsistent for some sales. | `src/pipeline/engine.ts:336-337` (no `COALESCE`) vs `:607-626` (paid path fills) | `QA2` |
| **G-04** | **`do_not_contact` ("No contactar") is inert.** A NOT-NULL stored flag the form sets and the CSV exports, but **no sender honours it** (grep over `src/scheduling`, `src/handoff`, messaging/notifications: zero reads). Safe to delete; operationally it does nothing today. | `migrations/1783300000000_contact-communication.ts:9,45`; writers only in form/merge/CSV | `QC6` |
| **G-05** | **`preferred_channel` ("Canal preferido") has a near-empty fill-rate.** Only the manual contact form writes it; no bot/booking/machine path does. The CSV emits the raw stored value (not the list's `last_channel` fallback), so the column is blank for almost everyone. | `src/db/repositories/contacts.ts:699` (writer); machine/booking bodies omit it; CSV `export route:165` uses raw `preferred_channel` | `QC2` |
| **G-06** | **No "past escalations" view.** Resolve/return/dismiss all set `mode` back to `'bot'`, so a returned or auto-returned conversation is indistinguishable from a bot-active one. Escalations are recorded only in `conversation_mode_transitions` (not on the CRM timeline) and are visible only by opening the specific thread. There is no per-client list of past/auto-returned escalations or SLA report; the only `escalations` route is the machine POST — no GET/list. | `web/lib/inboxGroups.ts:4-14`; `src/db/repositories/handoff.ts:528-533,1004-1018`; `crmActivityEvents.ts` has no handoff event type | `QD2`,`QD3` |
| **G-07** | **Only the agency can take a live conversation from its assignee.** `inbox.supervise` is in `OWNER_EXCLUDES`, so even the business Owner cannot return/steal another agent's conversation — only the agency holds it. Operational constraint worth surfacing. | `web/lib/permissions/catalog.ts:225-242,251`; `web/lib/inboxActions.ts:149-150` | — |
| **G-08** | **Filters: the specific-ad / specific-campaign pickers exist but don't drill down or cascade.** Choosing Origen = "Anuncio" only matches `origin_kind IN (meta_ad,meta_post)` broadly; it neither reveals nor scopes an ad picker. Campaña sits in the row, Anuncio is buried in "Más filtros", and neither list is scoped to ad origins or to the chosen campaign's ads — you can even set `ad` while Origen = Orgánico (a contradictory, empty AND). | `web/components/pipeline/PipelinePanel.tsx:466-467,576`; `web/app/clients/[clientId]/pipeline/page.tsx:57,124` | — |
| **G-09** | **Manually-attributed contacts are invisible to the Campaña/Anuncio filters.** The manual-origin action records the campaign/ad only in the `crm_activity_events` detail JSON and leaves `first_touch_id` NULL; since those filters join through `first_touch_id`, a contact an operator explicitly pointed at an ad/campaign never matches. The manual UI can't even name a specific ad. | `web/lib/attributionActions.ts:108`; `web/components/contacts/ContactOriginCard.tsx:130` | `QE3` |
| **G-10** | **Board and contacts-list show different populations for the same Origen/Campaña selection.** The contacts list has no Anuncio facet, does **not** exclude test ads, and includes NULL-origin contacts under "Desconocido"; the board excludes test ads/`TEST`-named rows and never matches NULL origin. Same filter, two different counts. | board `pipeline.ts:244,273` vs contacts `contacts.ts:313,315,375` | `QE2`,`QE4` |
| **G-11** | **CSV drops the only handle of phone-less contacts.** The export emits name/email/`phone_e164` but not `whatsapp_username` or `channel_user_id`. A username-only or external-id-only contact exports with Nombre/Email/Teléfono all blank — no usable contact point. | `web/app/api/crm/v1/contacts/export/[clientId]/route.ts:130-180` | `QD8` |
| **G-12** | **Third-party ("booked-by") capture is conditional and lossy.** `booked_by_contact` origin + `origin_ref_contact_id` are recorded only when the attendee contact is newly created by the booking **and** the writer already has a contact; otherwise origin falls back to `unknown` / is left untouched. There is no per-appointment `booked_by` column. | `src/scheduling/booking.ts:455-478` | `QD7` |
| **G-13** | **`contacts.bot_human_mode` is vestigial.** A per-contact `'bot'|'human'` flag that looks like an escalation switch but is write-only — nothing reads it to gate the bot. The real handoff authority is `conversations.mode`. | `src/db/repositories/contacts.ts:697`; no read site | `QD5` |
| **G-14** | **Backfilled opportunities have a degenerate history.** The pipeline backfill inserts a single synthetic stage event (NULL→final) rather than one per transition, and derives completion/no-show times from `appointments.start_at` (not a real attended time). So stage-event timelines and intermediate timestamps for pre-instrumentation sales are approximate. | `src/pipeline/backfill.ts:262-268` | `QB4` |
| **G-15** | **"Opened in period" is defined two ways.** The board/queues filter opened-in by `o.created_at`; the cohort funnel uses `COALESCE(o.lead_at, o.created_at)`. They usually agree, but it's two columns driving one control. | board `pipeline.ts:265-272` vs cohort `pipeline.ts:380-387` | — |
| **G-16** | **Dead code: `funnelSteps()`** computes a *current-stage* funnel from loaded cards and has no callers; if ever wired up it would silently contradict the cohort model. | `web/lib/pipelineBoard.ts` (`funnelSteps`, defined-only) | — |

### OK (correct; some notable by-design choices)

- **Pipeline hooks are fail-safe.** Every engine op throws; the six hooks wrap each in try/catch + `recordPipelineFailure`, so a pipeline error never fails the underlying message/booking/completion/payment write. The failure counter is an in-memory per-process count + warn log (resets on restart). `src/pipeline/failures.ts:10-19`; `src/pipeline/hooks.ts:13-58`.
- **Auto-lost is conservative.** A sale is auto-lost `no_respondio` only when the **business** spoke last and > `auto_lost_after_hours` (default 72) have passed; it **never** fires when the customer spoke last or there are no messages, re-verified under the row lock. `src/pipeline/engine.ts:533-558`.
- **Cohort counting is a reached-at-any-time model** (monotonic OR-chain), so conversions are ≤ 100 % and lost sales still count up to the stage they reached. Deliberate. `pipeline.ts:410-422`.
- **Test ads are excluded by default** on the board/strip (`ad.is_test IS NOT TRUE` + `name <> 'TEST'`). `pipeline.ts:406-409`.
- **Anti-double-book is DB-enforced** (GiST exclusion). `migrations/1782000000002_appointments.ts:90-96`.
- **Public bookings always carry a full phone** (required, normalized). `web/app/api/booking/[slug]/route.ts:56-74`.
- **A second visit opens a fresh opportunity** (history preserved; one-open-per-contact index permits it once the first is closed). `src/pipeline/engine.ts:294-304`.

---

## A. Pipeline in production

The sale (`opportunities`), not the contact, moves through the funnel. Stage `lead→qualified→booked→attended→paid`; status `open|won|lost`; per-stage timestamps `lead_at … paid_at`; `opportunity_stage_events` logs each transition with an actor. Hooks run **post-commit** at the message route, the booking chokepoint, and the payment path, and are fail-safe.

| Stage | Trigger | Writes | Can be skipped when… | Class |
|-------|---------|--------|----------------------|-------|
| **Lead** (open) | Inbound **user** message, after attribution, if CRM module on. Opens a *new* lead only when the message carries an ad touch **or** the contact has never had an opportunity and no appointment. | `lead_at=now()`, `status='open'`, `origin_touch_id`, `qualified_implicitly=false`; one `null→lead` event; actor `system`. | A returning customer's ordinary (non-ad) message opens nothing (intentional). `engine.ts:269-274` | OK |
| **Lead → reopen** | Inbound/bot/booking when the latest sale was **lost within `reopen_window_days`** (30). | clears `lost_*`/`closed_at`, `status='open'`, keeps stage+origin; event. | Manual reopen has no window check (a person decided) — intentional asymmetry. | OK |
| **Calificado** | Bot `POST /api/crm/v1/opportunities/qualify` (service+timeframe required, sentinel-guarded, actor `bot`) **or** manual `qualifyOpportunity`. No-ops unless `open`+`lead`. | `qualified_at`, `qualified_by`, `qualification_service/timeframe/message_id`, `qualified_implicitly`; `lead→qualified` event. | **Implicit path (G-02):** direct-to-booked/paid sets `qualified_at` + `qualified_implicitly=true` with **no** qualified event and no evidence, yet counts as calificado. | OK / **GAP** |
| **Reservó** (booked) | `onBookingCreated` from `createAppointment`/past-walk-in and `transitionStatus`. Links the appointment; target contact = conversation sender for a conversational booking. | `stage='booked'`, `booked_at=COALESCE(…,now())`, `appointments.opportunity_id`; event. | Race branch links the appointment but skips `advanceToBooked` (**B-04**); a completion/no-show/cancel on an appointment with `opportunity_id=NULL` is a no-op (hook had failed to link). | OK / **BUG** |
| **Asistió** (attended) + won | `onAppointmentStatusChanged` target `completed`. | `stage='attended'`, `attended_at=now()`, `status='won'`, `closed_at=now()`; `open→won` event. Idempotent. | Does **not** backfill `booked_at`/`qualified_at` (**G-03**). | OK / **GAP** |
| **no_show** | target `no_show`. | `status='lost'`, `lost_reason='no_asistio'`, `closed_at`; stage unchanged; event. | — | OK |
| **cancelled** | target `cancelled`. | reverts `booked→qualified` only if no other active appointment remains. | — | OK |
| **Pagó** (paid) | `pipelineOnPaymentRecorded → ensureOpportunityPaidForPayment`, post-commit, on **any** recorded payment. (A) linked sale → `payInPlace` (reopen if lost); (B) no link but contact present → advance open sale, else create directly at paid; (C) guest (no contact) → no-op. | `payInPlace` fast-forwards to `paid`, **COALESCE-filling** every skipped funnel timestamp; `paid_at=now()`, `status='won'`, `stage='paid'`; event. Handles a dangling `opportunity_id`. | A payment on a **guest** appointment (no contact) advances no sale — a paid guest never appears in the paid funnel (intentional). `engine.ts:671-672` | OK |
| **Perdido** (lost) | Manual `markOpportunityLost` (reason required; `otro` needs a note) **or** the auto-lost worker (`no_respondio`). | `status='lost'`, `lost_reason`, `closed_at`; stage unchanged; event. | Auto-lost never fires if the customer spoke last. | OK |

**Fail-safe healing:** two backfills repair hook gaps — `pipeline:backfill` (replays touches + first organic message + appointments), `pipeline:backfill-paid` (brings every recorded payment's sale to paid). Both dry-run by default. Backfilled rows have a degenerate event history (**G-14**).

Detection for Section A anomalies: `QA1`–`QA10`.

---

## B. The October numbers (173 leads / 9 calificados / 3 pagos, with the ad filter)

### How the board computes them
The strip's counts come from `getCohortFunnel` (`pipeline.ts:369-431`), rendered by `CohortStrip`:

- **Cohort ("leads")** = `count(*)` of opportunities **opened** in `[fromIso, toIso)`, where *opened* = `COALESCE(o.lead_at, o.created_at)`.
- **Reached a stage** = a monotonic OR over the stage timestamps: `reached_qualified` = `qualified_at OR booked_at OR attended_at OR paid_at IS NOT NULL`; … ; **`reached_paid` = `paid_at IS NOT NULL`**. Lost sales stay in the cohort and count up to the stage they reached. So "calificados" = `reached_qualified`, "pagos" = `reached_paid`.
- **Ad filter** = `ct.origin_kind = ANY('{meta_ad,meta_post}')` (Origen = "Anuncio"), optionally a specific `ad.campaign_id` / `ft.ad_id`. **All joins go through `contacts.first_touch_id`, not `opportunities.origin_touch_id` (B-03).**
- **Test excluded** by default: `ad.is_test IS NOT TRUE` and `upper(btrim(ct.name)) <> 'TEST'`.

Independent reproduction (does **not** call the app): `QB1` mirrors this SQL exactly (UTC window + Origen=Anuncio + test excluded) and should reproduce **173 / 9 / 3**. If the client's "ad filter" was a specific ad or campaign, add the `ft.ad_id =` / `ad.campaign_id =` predicate (noted in `QB1`). `QB3` gives the un-filtered and by-origin breakdown so every step of the cohort math is visible.

### Two biases on the October figures
1. **UTC window (B-01).** The app's "octubre" is `[2026-10-01T00:00Z, 2026-11-01T00:00Z)`. In Bogotá (UTC-5) that is `2026-09-30 19:00` → `2026-10-31 19:00` local — it **drops** the last five hours of 31-Oct local and **includes** the last five hours of 30-Sep local. `QB2` recounts with the Bogotá window `[2026-10-01T05:00Z, 2026-11-01T05:00Z)` and counts the boundary rows, quantifying the shift.
2. **Mis-attribution (B-03).** The ad filter uses the contact's current first touch. `QB5` counts opportunities whose `origin_touch_id` ad differs from the contact's first-touch ad, and those with an `origin_touch_id` but a NULL contact `first_touch_id` (a sale with an attributed ad origin invisible to the filter).

### Instrumentation timeline (code-landing dates; confirm real dates with `QB4`)
- **2026-10-17** — Attribution (AT-1) migration `1808…`. `attribution_settings.tracking_started_at` defaults to the apply time, so **before this, every lead's origin is `unknown`** and invisible to the ad filter. Real per-client start: `QB4`.
- **2026-10-20** — Sales pipeline (PL-1) migration `1815…`. Pre-existing history was reconstructed by `pipeline:backfill` (degenerate events, approximate times — G-14).
- **2026-10-21** — Bot qualification endpoint (PL-3, commit `b752498`) — "the n8n tool went live late October." So **`reached_qualified` before ~Oct 21 came only from backfill/manual, not the live bot.** First real bot qualification: `QB4`.
- **2026-10-23** — Payments (PY-1) migration `1818…`. **No `paid_at` exists before this**; "3 pagos" counts only payments recorded from the deploy (plus any `pipeline:backfill-paid` run). First payment: `QB4`.

**Can October judge conversion?** No, not as a whole month. Attribution began mid-month (≈Oct 17), live bot qualification ≈Oct 21, and payment tracking ≈Oct 23 — so the denominator (ad-attributed leads) and the numerators (calificados, pagos) started being measured on different days, and the UTC window shifts the boundaries 5 h. **Conversion is only trustworthy from the latest of the three tracking-start dates — in practice from payment tracking (~2026-10-23) — and only within a Bogotá-correct window.** `QB4` returns the exact dates to state this precisely.

---

## C. Contacts fields & the CSV export

| Field | Meaning in code | Writer(s) | Reality |
|-------|-----------------|-----------|---------|
| **Stage** (`contacts.stage`) | Relationship lifecycle `new/active/customer/archived`, default `'new'`. | **Only** the contact form / explicit machine PATCH (`contacts.ts:696`). | **Never auto-advances (G-01)** → "has visits but still Nuevo". Independent of the opportunity funnel. A 2nd booking opens a new opportunity; `contacts.stage` stays put. `QC1`. |
| **Visitas** | `COUNT(*) FILTER (status='completed')` over appointments, derived (`contacts.ts:385-400`). The bar is a **relative** meter normalized to the max on the current page (`ContactsTable.tsx:129-130`). | — (derived) | OK. "Citas totales" = any status; "No-shows" separate. |
| **Canal preferido** (`preferred_channel`) | Stored, nullable (whatsapp/email/phone/sms). | Only the manual form (`contacts.ts:699`). | **Near-empty (G-05)**; CSV uses the raw stored value, not the list's `last_channel` fallback. `QC2`. |
| **Barbero habitual** | Derived: `mode()` over the staff of **completed** appointments, joined to `staff.name` (`contacts.ts:394-401`). | — (derived) | OK. Blank until ≥1 completed appointment; blank if that staff row was deleted. `QC7`. (Separate from the demo-seed custom field `barbero_preferido`.) |
| **Dueño** (`assigned_to`) | FK → `user`, "owner". | Form + owner-change action; never a bot path. | Read across repo/board/CSV/timeline — full deletion map below. `QC4`. |
| **Tareas** (`crm_tasks`) | Follow-up tasks; "abiertas/vencidas" counts. | `crm_tasks` repo + web actions; no bot/machine route creates tasks. | Full deletion map below. `QC5`. |
| **No contactar** (`do_not_contact`) | NOT-NULL flag. | Form + merge + CSV. | **Inert (G-04)** — no sender honours it. `QC6`. |
| **Consent** (`messaging_consent` + `consent_source`/`consent_updated_at`) | `unknown/opted_in/opted_out`, default `unknown`; store-only. | Manual form; machine upsert/PATCH **if** body sends `consent`; machine appointment **if** `messaging_consent`; merge. | **Booking-page checkbox never writes it (B-02)** → "Sin confirmar". Bot "does not ask for consent" → bot/agenda contacts stay `unknown`. `QC3`. |

### Deletion map (for the operator's later removal of Dueño / Tareas / No contactar)
- **`assigned_to` (Dueño):** schema `crm-contacts.ts:51` + index `contacts_assigned_idx:68` (drop with the column); repo type/writer/owner-change audit `contacts.ts:43,664,698,748-752`; list/summary filters `contacts.ts:282,530,564`; **pipeline board** owner filter + `ou` join `pipeline.ts:260,293,300,401,473`; web `contactActions.ts:49-62,129-134,182`, `contactActionValidation.ts:37,68,96`, `contactForm.ts:214,250`, `contactPanel.ts:191`, `crmApi.ts:341`; UI `ContactsTable.tsx:350,412`, `contacts/[contactId]/page.tsx:104-105`, `ContactCreateForm.tsx:123`; **CSV** header/value gated on `hasFullAccess` `export route:150,177`; timeline `owner_changed` in `crm_activity_events` (jsonb, not an FK — survives a column drop). No bot reads it.
- **`crm_tasks` (Tareas):** table + FKs + indexes `crm-operational.ts:71-101`; repo `crmTasks.ts` (whole); **aggregates that would break** `contacts.ts:289-293,405-412,470-483,566-573`; web `crmActions.ts`, `TasksSection.tsx`, `contactPanel.ts:98,106`, `crmPermissions.ts:34,39`; **CSV** "Tareas abiertas/vencidas" + the `?tasks=` facet `export route:116,148-149,175-176`; timeline `task_*` events are audit-only jsonb (survive table drop as harmless orphans). No bot/machine route creates tasks.
- **`do_not_contact` (No contactar):** column `contact-communication.ts:45`; repo `contacts.ts:57,669,700`; **merge** most-restrictive-wins `contactIdentities.ts:909,920`; form/validation/UI `contactActions.ts:184`, `contactForm.ts:159,179,216,252`, `ContactFormSections.tsx`, `ContactSections.tsx`, `ContactSidePanel.tsx:334`; **CSV** `export route:140,167`. **No sender reads it.**

### CSV column → source (21 columns; "Dueño" only for owner/admin — `export/[clientId]/route.ts:130-180`)
`Nombre`=`name` · `Email`=`email` · `Teléfono`=`phone_e164` · `Origen`=group of `origin_kind` · `Campaña`=`origin_campaign_name` · `Anuncio`=`origin_ad_name`/headline (or "Anuncio de prueba") · `Stage`=`stage` (manual) · `Canal preferido`=`preferred_channel` (raw) · `Consentimiento`=`messaging_consent` (→ "Sin confirmar" for `unknown`) · `No contactar`=`do_not_contact` · `Visitas`=completed count · `No-shows` · `Citas totales`=any status · `Última visita` · `Última interacción`=`last_contact_at` · `Próxima cita` · `Barbero habitual`=`usual_staff_name` · `Tareas abiertas` · `Tareas vencidas` · `Dueño`=`assigned_to` name *(owner/admin only)* · `Creado`=`created_at`. Bounded to 5000 rows; UTF-8 BOM + CSV-injection guard. **Routinely-blank columns:** Canal preferido, Consentimiento ("Sin confirmar"), Campaña/Anuncio (non-ad origins), Barbero habitual (no completed visit). **Dropped entirely (G-11):** `whatsapp_username`, `channel_user_id`.

---

## D. Escalation & bot capture

**Escalation.** The real handoff state is `conversations.mode` (`bot|pending|human`), driven through one chokepoint `transitionMode` with validated edges and a single `conversation_mode_transitions` audit row (`handoff.ts:95-124,458,528-533`). The bot raises an escalation via `POST /api/handoff/v1/escalations` (`bot→pending`, source `workflow`, inbox-module-gated). Take + dismiss require `inbox.reply`; returning **another** person's conversation requires `inbox.supervise`, which **only the agency holds** (G-07). `contacts.bot_human_mode` is vestigial (G-13).

**JP-2 auto-return.** A `pending`/`human` conversation returns to `bot` after `inbox_settings.auto_return_minutes` (default 60; `0`=never), via `src/handoff/autoReturn.ts` (worker interval 120 s, `src/index.ts:56`), source `platform_rule`, reason `auto_return`, re-verified under the row lock. Exposed to the bot as `/context.auto_returned_at` (ping-pong guard). **Auditing gap (G-06):** no list of past/auto-returned escalations; they live only in `conversation_mode_transitions`, visible per-thread.

**Bot capture.**
- **Public booking** always has a full required phone; email optional; identity = phone only; new contact origin `booking_page`. No `@username`, no third-party path (booker = attendee).
- **Machine booking** (`/api/scheduling/v1/appointments`) accepts `customer_phone`/`channel_user_id`/`customer_email`/`messaging_consent`/`identities`. Third-party is modeled (`customer_phone` = who it's for, `channel_user_id` = the writer) but capture is conditional/lossy (G-12).
- **CRM upsert** (`/api/crm/v1/contacts/upsert`) keys on `phone ?? email ?? external_id` (≥1 required); stores `phone_e164` (from `phone` alone), `email`, `name`, `contact_identities` (phone/email/external), `whatsapp_username` (display only, never a match key). Email **is** accepted. Lookup is by phone/email/external only.
- **Phone-less contacts exist** (external-id/wa_id only → `phone_e164` NULL; `channel_user_id` holds the id). UI name fallback: name → `@username` → masked phone → masked `channel_user_id` → "Sin nombre" (`contactName.ts:58-63`); a numeric external id can render as a fake masked "phone". CSV drops the username/external id (G-11).

Detection: `QD1`–`QD8`.

---

## E. Filters (Origen / Campaña / Anuncio) & the strip

Three independent facets — `origin` (4 coarse groups: anuncio=`{meta_ad,meta_post}`, organico, desconocido, manual), `campaign` (specific id), `ad` (specific id) — plus period/owner/status/q, all URL params, all ANDed, all joined through `contacts.first_touch_id → attribution_touches → ads → campaigns` (`pipeline.ts:242-298`). The **strip** is a display-only cohort funnel (Lead→…→Pagó with step conversions) honouring origin/campaign/ad/owner + period, not search/status.

Capability today: you **can** already pick a specific ad (in "Más filtros") and campaign (in the row), but as two always-on facets decoupled from Origen and from each other — no drill-down, no cascade (G-08). Divergences: manual-origin contacts are unreachable by Campaña/Anuncio (G-09); the contacts list and the board show different populations for the same selection (G-10). `opportunities.origin_touch_id` is captured but unused (B-03). Detection: `QE1`–`QE4`.

---

## Recommendations (not implemented — Phase 0 is read-only)

Ordered by the client's priority (pipeline first), each tied to a finding:

1. **Fix the month window to America/Bogotá (B-01).** Make `pipelinePeriod.ts` build boundaries in the business tz, as the value dashboard already does. Highest-leverage fix for trusting any monthly number. Re-pull the October figures afterwards.
2. **Persist booking-page consent (B-02).** Pass the accepted checkbox through `booking/[slug]/route.ts` → `createAppointment` as `messagingConsent='opted_in'` + `consentSource='booking_page'` (+ store the policy URL/version shown). Decide whether to backfill existing booking-page contacts (an explicit product/legal decision, not an audit action).
3. **Decide the attribution key for reporting (B-03).** Either filter the funnel by `opportunities.origin_touch_id` (per-sale truth) or document that attribution is per-contact-first-touch; today the captured per-sale column is dead and the filter can mis-attribute. This changes what the ad-filtered October numbers *mean*.
4. **Auto-advance (or retire) `contacts.stage` (G-01).** If the client expects "Stage" to track reality, drive it from appointment/opportunity events; otherwise rename/hide it so "Nuevo" next to visits stops confusing. Clarify "Stage" (contact) vs the pipeline stage in the UI.
5. **Close the booking race (B-04)** — in the race branch, call `advanceToBooked` before returning.
6. **Make "Calificado" honest (G-02)** — either don't count implicit qualifications as calificado in the strip, or mark them distinctly; and backfill `booked_at`/`qualified_at` on completion (G-03) for consistent per-stage times.
7. **Escalation auditing (G-06)** — add a per-client "past/auto-returned escalations" view (the data is in `conversation_mode_transitions`); reconsider whether a business Owner should hold `inbox.supervise` (G-07).
8. **Filter UX (G-08–G-10)** — cascade Origen→Campaña→Anuncio, gate the ad/campaign pickers to ad origins, align the contacts-list and board filter semantics (test exclusion, NULL origin, Anuncio facet), and make manual-origin contacts reachable (set `first_touch_id` or filter on the activity-event attribution).
9. **Before deleting Dueño / Tareas / No contactar** — follow the deletion map in §C; drop `contacts_assigned_idx` with `assigned_to`; the `crm_activity_events` history rows for owner/task changes are jsonb (not FKs) and survive harmlessly.
10. **CSV (G-11)** — add `whatsapp_username` / `channel_user_id` columns so phone-less contacts keep a handle.

See `docs/audit-2026-11-prod-queries.sql` for the read-only queries that turn each finding into a production number.
