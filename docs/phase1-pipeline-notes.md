# Phase 1 — pipeline correct & unambiguous (deploy + operator notes)

Grounded on the Phase 0 audit (`docs/audit-2026-11-pipeline-contacts.md`, PR #68). One commit per
numbered section; each fix has tests. This file is the deploy order, the backfill commands, the
read-only verification, and a local-app checklist.

## What changed (by section)

| § | Fix | Where |
|---|-----|-------|
| 1 | **B-01** Period windows computed in the business timezone (not UTC) — 31 Oct 21:00 Bogotá is October. | `web/lib/pipelinePeriod.ts`, `getClientTimezone`, pipeline page |
| 2 | **B-03** A sale is attributed by its OWN `origin_touch_id` (fallback = contact first touch). | `src/db/repositories/pipeline.ts` |
| 3 | **B-04** The lost-race booking advances the raced-in sale to booked (QA5 stays 0). | `src/pipeline/engine.ts` |
| 4 | **QE1** One shared "test data" definition hidden by default on board/strip/tabs/list/export (`?test=1` shows it). | `pipeline.ts`, `contacts.ts`, pages/export |
| 5 | **QA4** Backfill covers pre-tracking bookings; reports the split (third-party attendees stay intentionally saleless). | `src/pipeline/backfill.ts` |
| 6 | **G-02** "Calificado N · X en conversación · Y reservaron directo"; implicit and explicit qualification are now mutually exclusive. | engine, cohort funnel, strip, **migration 1833** |
| 7 | **G-01** Derived, maintained "Tipo de cliente" replaces the manual stage; recompute on completion/cancel/merge + periodic refresh. | contacts repo, hooks, worker, UI, **migration 1834** |
| 8 | No "Ganada" badge next to the stage; "Reabrir" states what it does and only when it can succeed. | drawer, cards, board page |
| 9 | **G-08** Origen → Campaña → Anuncio drill-down cascade with a path chip (board + strip; list mirrors Origen→Campaña). | `PipelinePanel`, `pipelineFilters`, contacts toolbar |
| 10 | End-to-end journey tests driving the real write paths. | `test/integration/phase1Journeys.test.ts` |

## Deploy order

1. **Migrate** (`npm run migrate:prod`) — runs, in order:
   - `1833_fix-implicit-qualified-by` — §6 data correction: clears `qualified_by` on every
     implicitly-qualified sale (one-way; `down` is a documented no-op).
   - `1834_contact-customer-type` — §7: adds the maintained `customer_type` column (NOT NULL, checked,
     indexed) and does the initial derivation from completed appointments. **Reversible** (`down`
     drops the column + index). The old `stage` column is untouched (it still carries the archive
     action); no reader of `stage` breaks (the value dashboard does not read it — audited).

2. **Backfills** (DRY-RUN first, then `--apply`; both idempotent):
   - §5 — sales for appointment-having contacts that have none (incl. pre-tracking bookings):
     ```
     npm run pipeline:backfill                 # dry run — prints the split (salesFromPreTracking, thirdPartyAttendeeContactsSkipped)
     npm run pipeline:backfill -- --apply
     ```
     Safe on the board: a backfilled visit from BEFORE the client's `payments_tracking_started_at`
     is attended/won with no payment, but the board gates the collection prompt on that date (like
     the agenda), so these pre-tracking visits do NOT show "Cobro pendiente"/"Sin cobrar", are not
     flagged urgent, and are excluded from the "pendiente de cobrar" total. Only visits in the
     payment-tracking era prompt to collect.
   - §7 — re-derive Tipo de cliente (migration 1834 already populated it; run this only if historical
     appointments were imported after deploy):
     ```
     npm run customer-type:backfill            # dry run — prints the distribution + how many would change
     npm run customer-type:backfill -- --apply
     ```
   (`customer-type` is also kept fresh automatically: the engine recomputes it on every
   completion / cancellation / merge, and the auto-lost worker refreshes `inactivo` across all
   tenants each cycle.)

3. **Verify** — run `docs/phase1-prod-verification.sql` (read-only). Fill the two ids in V0, then run
   the consolidated check: every row should read **OK** (the §1/§2 rows are informational counts).

## Local-app checklist (see each fix working)

Run the app (`cd web && npm run dev` against the local dev DB only) and, on a client with pipeline data:

- **§1** Pipeline → period "Octubre": a lead opened late evening on 31 Oct (local) is inside October.
- **§2** A returning customer whose new message/booking came from a different ad shows that ad on the
  card; filtering by that ad includes the sale, the first-touch ad does not.
- **§4** The board/contacts list hide the "TEST" contact and test-ad sales by default; add `?test=1`
  to the URL to show them.
- **§6** The cohort strip's Calificado reads "N · X en conversación · Y reservaron directo".
- **§7** A contact with completed visits shows "Cliente"/"Recurrente" (never "Nuevo"); the contact
  form no longer has a manual stage control — it shows the "Tipo de cliente" help text instead.
- **§8** A paid/attended sale shows no "Ganada" badge; a lost sale past its reopen window shows the
  explanation instead of a "Reabrir" button.
- **§9** Choosing Origen = Anuncio reveals Campaña; choosing a campaign reveals that campaign's ads;
  the active filter reads as a path chip "Anuncio › … › …".

## Test gate (this branch)

- Unit, auth, integration suites; worker + web `tsc`; web lint ≤ baseline; web build offline. See the
  PR description for the exact run + the known pre-existing integration failures that are filtered out.
