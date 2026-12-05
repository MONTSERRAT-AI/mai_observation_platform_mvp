# Phase 4 — Metrics for Gallery: campaign spend + ROI, and what sells by professional

Branch `phase4-metrics` · migration `1836000000000_campaign-spend` · verification SQL:
[`docs/phase4-metrics-verification.sql`](./phase4-metrics-verification.sql).

## Where it lives

| Screen | Route | Who |
|---|---|---|
| Campaign page — «Resultados» + «Inversión» | `/clients/[id]/campaigns/[campaignId]` | campaigns.view (agency, Dueño, Recepción); money + spend: analytics.view |
| Comparison across campaigns | `/clients/[id]/campaigns/resultados` (the «Resultados» segment in Campañas) | same |
| «Qué se vende» / «Lo que hago» | `/clients/[id]/scheduling/ventas` (Agenda, beside Ocupación) | agenda.view (incl. Staff, own rows only); money: analytics.view |

Reused, not reinvented: the pipeline period (`web/lib/pipelinePeriod.ts`, business-tz boundaries) and its
control (now the shared `web/components/ui/FilterBar.tsx`, docs/ux/filters.md), the cohort rule and the own-origin / test-data
SQL fragments (`RESOLVED_TOUCH`, `NOT_TEST`, exported from `src/db/repositories/pipeline.ts`), payments + payment
lines, the money parser (`parseAmount`) and formatter (`priceLabelCOP`), the JP-8 money gate.

## Every metric, with its definition

**Period.** Months, presets and a custom range, exactly as on the pipeline. **Default = the last closed month.**
Boundaries are local midnights in the client's primary-site timezone (America/Bogota). A lead opened 31 Oct 21:00
Bogotá is October.

### §1 Inversión (spend)
- One entry per campaign per **week, Monday–Sunday in the business timezone**, `week_start` = that Monday. COP, ≥ 0,
  typed the Colombian way («700.000»). Optional note. The current week back; never a future week.
- **History:** every create, edit and delete writes `campaign_spend_events` (who, when, before → after). Deletes are
  soft (`deleted_at` / `deleted_by`), so nothing is lost and a deleted week can be entered again.
- **Future Meta sync:** writes the same table with `source = 'meta'`, plus `external_ref`. The partial unique index is
  per source, so synced and hand-entered weeks never collide. Today every live row counts, because nothing writes
  'meta' yet; precedence is decided when the sync lands.

### §2 Resultados (per campaign, and the comparison)
- **Cohort:** opportunities OPENED in the period, where opened = `COALESCE(lead_at, created_at)`. Each one's **own
  origin** must be an ad of the campaign: `COALESCE(origin_touch_id, contact.first_touch_id)` → `ads.campaign_id`. A
  returning customer counts for the ad of THIS sale. Test ads and the «TEST» contact are excluded.
- **Leads / Calificados / Reservas / Asistencias / Pagos:** how many of the cohort REACHED each stage at any time up
  to now. A stage counts as reached when its timestamp or any later one is set, the same rule as the pipeline strip.
  That makes the counts monotonic and keeps every % ≤ 100. A test asserts parity with `getCohortFunnel`.
- **Ventas:** Σ `payments.total` of RECORDED payments on the appointments linked to those sales. This is cobrado,
  not the list price. Voided payments never count. A payment recorded after the period still counts for the cohort.
- **Inversión:** Σ amount × the share of that Monday–Sunday week inside the period. A week split across two months
  is divided between them by days; e.g. 26 oct–1 nov puts 6/7 in October.
- **Costo por lead** = inversión ÷ leads. **Costo por cliente que pagó** = inversión ÷ pagos. **Retorno (ROAS)** =
  ventas ÷ inversión.
  - Division by zero shows **«—»**.
  - With no spend recorded, the costs also show «—» (unknown, not "$0 per lead").
  - Totals recompute the ratios from the sums; they never average them.
- **% sin respuesta del negocio:** cohort leads that never reached Reserva AND whose conversation's last message is
  from the customer (nobody answered after it), ÷ leads.
- **% dejaron de responder:** cohort leads that never reached Reserva AND whose last message is from the business
  (bot or person) at least 24 h ago, ÷ leads.
- Both are limited to "never reached Reserva", so a booked customer's closing «gracias» isn't counted as
  unanswered. Both definitions are one tap away in the UI («?»).
- **Data-quality banner «Datos incompletos antes del ‹día›»:** shown when the period starts before the latest of
  three per-client dates, each counted from its local day. The dates are derived from the client's own data, not
  hardcoded:
  - attribution: `attribution_settings.tracking_started_at`
  - bot qualification: the first sale with `qualified_by = 'bot'`
  - payments: `payment_settings.payments_tracking_started_at`
  - For Gallery this should read 17 oct / 20 oct / 23 oct, so October shows "antes del 23 oct". The verification SQL
    checks those three dates.
- **Semana a semana:** each Mon–Sun week overlapping the period. Leads are counted in the week they entered, and each
  week shows its spend share and the cohort's ventas, with spend and ventas drawn side by side on one scale.

### §3 Qué se vende
- Appointments whose **start** falls in the period. **Reservas** = not cancelled; **Asistieron** = `completed`;
  **No llegaron** = `no_show`.
- **Cobrado** = Σ `line_total` of the SERVICE lines of the appointment's RECORDED payment.
  **Ticket promedio** = cobrado ÷ appointments with a recorded service line, «—» when none.
- **By professional:** the same numbers per (professional of the appointment × service).
- **Products (separately):** PRODUCT lines of recorded payments on those appointments, by product × seller (the
  line's `staff_id`; «Sin vendedor» when none). Shows units, sales (payments carrying it) and cobrado.
- Sortable tables, a professional filter, and the test contact excluded.

## Permissions (§4) — by key, enforced in the loaders/actions

| | spend read | spend write | results counts | results money | sales counts | sales money | sales rows |
|---|---|---|---|---|---|---|---|
| Agency | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | all |
| Dueño | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | all |
| Recepción (Setter) | ✗ | ✗ | ✓ | ✗ | ✓ | ✗ | all |
| Profesional (Staff) | ✗ | ✗ | 404 | ✗ | ✓ | ✗ | own only |

- **Money** = `analytics.view`, the same revenue key the JP-7 board totals and JP-8 occupancy use. Without it, the
  payload has **no** money keys (absent, not zeroed).
- **Spend read** = `campaigns.view` + `analytics.view`. **Spend write** = `campaigns.manage` + `analytics.view`.
  The module gate treats a key list as ANY-of, so every key is checked explicitly; a test caught this.
- **No new catalog key, on purpose.** An existing Dueño override row would silently not get a key added later, which
  would lock out the person who enters the spend. The verification SQL checks for an override.

## Tests (§5)

- `test/unit/metricsWeeks.test.ts`, `test/unit/campaignMetrics.test.ts`, `test/unit/salesView.test.ts` (+ updated
  `sectionNav`).
- `test/integration/campaignSpend.test.ts` (CRUD, history, validation, permissions),
  `campaignMetrics.test.ts` (ROI fixture: own origin, Bogotá boundary, test exclusion, voided payment, prorated spend,
  CPL/CPP/ROAS, «—», banner, weekly table, Setter money strip), `salesByService.test.ts` (aggregation, payments,
  voids, no-shows, products, matrix), `phase4PermissionMatrix.test.ts` (every loader/action × agency / Dueño /
  Dueño-override / Setter / Staff / custom roles / no session).

## Operator checklist (local app)

1. As **Dueño** (Miguel), open Campañas → a campaign → «Registrar inversión»:
   - enter last week «700.000» with a note, and see it in the list with your name;
   - edit the amount and see the change in «Historial de cambios»;
   - delete it, confirm it leaves the list, and check the history keeps it.
2. On that campaign page, choose **Octubre**:
   - check the banner reads «Datos incompletos antes del 23 oct»;
   - pick «Personalizado 23–31 oct» and check the banner is gone.
3. Check the funnel never shows more than 100%, and the «?» buttons explain each number.
4. Campañas → **Resultados**:
   - sort by ROAS and by Costo/lead;
   - check a campaign with no spend shows «—» for costs and ROAS;
   - follow a campaign name and check the period is kept.
5. Agenda → **Qué se vende** for Octubre:
   - check the per-service counts against the agenda;
   - open «Por profesional» and filter by one professional;
   - open «Productos».
6. As **Recepción**: Resultados and Qué se vende show counts only, with no Inversión section and no $ anywhere.
7. As a **Profesional**: Campañas is not reachable, and «Lo que hago» shows only their own services, with no money.
8. Shrink to ~390 px: the tables scroll sideways with the first column pinned, and the header controls wrap.
