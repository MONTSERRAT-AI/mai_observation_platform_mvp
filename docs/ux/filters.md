# The filter bar

One filter bar for every screen that has a period or filters: Ventas, Valor de la automatización,
Pipeline, Ocupación, Campañas (resultados and each campaign). A new screen with this kind of control
uses it too. Built in fase-1 A. `test/unit/filterBar.test.ts` enforces the parts a test can check.

## Where things live

| What | Where |
| --- | --- |
| The components | `web/components/ui/FilterBar.tsx` |
| The month steps (pure) | `web/lib/filterBar.ts` |
| The period resolver and the menu presets | `src/metrics/period.ts` (`resolveMetricsPeriod`, `periodMenuOptions`) |
| What a period means | `docs/data/metrics.md` §1 |

## The header

`ResultsHeader` puts the same three things in the same place on every screen:

- **The title** on the left.
- **One muted line under the title**: «Actualizado …» (when the screen has a time of calculation).
  Nothing else lives on it, and it is never inside the filter row.
- **The bar**, top right, vertically centred on the title line. On a phone (below 768 px) it drops
  under the title block and keeps its order.

A screen that already uses `SurfaceHeader` (Campañas) puts the bar in its actions; the bar looks the
same.

## The bar

`FilterBar` is one row: the period first, then the screen's other filters, then (if any) the
screen's «más filtros» button (`FILTER_BUTTON`). Every control has the height of the shared `sm`
button: 44 px on touch widths, 36 px from `lg`.

- **Period** (`PeriodFilter`): `‹ Nov 2026 ›`.
  - The arrows step one calendar month. They step from the period's month, or from the month the
    window ends in when the period is not a month (últimos N días, personalizado, todo).
  - › stops at the current month. ‹ stops at the first month with data.
  - The label opens the menu: Este mes, Mes pasado, Últimos 7 días, Últimos 30 días, Personalizado
    (two dates), and «Todo» only on the Pipeline. Every month is one arrow away, so months are not
    listed. Old links with other keys (esta semana, últimos 90 días, a month) keep working.
  - The window is always resolved on the server (`resolveMetricsPeriod`): the control only picks a
    key. Default: the current calendar month; comparison: the previous one (D2).
  - Ocupación (fase-5, docs/ux/occupancy.md) uses `PeriodFilter` with its own menu
    (`occupancyPeriodMenuOptions()`: Este mes, Mes pasado, Esta semana, Últimos 30 días,
    Personalizado) and `stepBy="window"`. `StepperFilter` stays for a screen with its own steps.
- **Other filters** (`FilterSelect`): compact dropdowns («Profesional», «Origen», «Sede»).
  - At the default the control shows the filter's name, quietly.
  - With a choice it shows the choice («Andrés») with an ink border. Nothing else is written.
- **No helper text anywhere around the bar.** No «Nov 2026 vs Oct 2026», no date range
  («1 – 30 nov 2026»), no «Periodo y filtro afectan a toda la pantalla», no «Ventas que entraron en».
  What a number compares with is written on the number's own card («▲ 12 % vs oct»); what a number
  means lives behind its ⓘ.

## The cards under the bar (fase-1 B)

A results card shows its **label with its ⓘ**, its **value**, and **only the comparison**:

- `compareTag` (`web/lib/comparison.ts`) + `CompareTag` (`web/components/ui/CompareTag.tsx`):
  «▲ 84 % vs oct» (green up, neutral down), the previous value in the hover title («Oct 2026:
  $2.310.000») and said to screen readers. While the period is still in progress (this month), no %
  against a closed month: the previous value as a reference («nov: $2.310.000»). The same when the
  previous value is 0.
- Every other sentence moves into the ⓘ (`MetricInfo id period detail`): the dictionary line for
  the period («Citas de noviembre · …»), the card's own figures («78 % de las citas · 10 no
  llegaron · 21 sin cerrar») and then the definition. A card that is not a dictionary metric uses
  `CardInfo`.
- Never an explanatory sentence under a metric. A locked value says «Sin permiso de importes» as
  the value itself; an unavailable one says «Cálculo no disponible».

## Breakdowns are drawn, not written (fase-1 C)

A card never writes «x · y» under its value. A split of the value is a **slim bar with a tiny
legend that carries the numbers**:

- Valor «Reservas creadas»: a two-part bar, bot (the small static mascot, `MaiMascot` without
  `animated`) and página (a page icon), «46 bot · 62 página» in the legend.
- Valor «Valor generado»: the value reads «$6.035.000 cobrados»; under it a mini progress bar
  «81 de 99 citas cobradas». Both numbers come from **the same universe as the value** (automation
  appointments dated in the period that already happened, docs/data/metrics.md §2.2), never from
  the reservations created (another date).
- No «Medido» tags and no data-quality chip in the header: what a number is lives in its ⓘ. A
  real estimate keeps its dashed card; the «Estimación» tag stays only where nothing else says it.

## The Pipeline summary (fase-1 D)

- The rate is the number: «22 % llegaron a pago» and its «▲ 4 pts vs oct» (`comparePoints`). The
  counts behind it («94 de 421…», the previous period, «33 abiertas · 94 ganadas · 294 perdidas»)
  and the «hasta hoy» explanation live in its ⓘ.
- Only Pagó shows money (Cobrado). No list-price lines that read $0, no caption under the bars.
- Reservó says «N sin cerrar» as a compact amber chip beside the step (never inside its button), the
  amount in its ⓘ.
- A sale card carries **one tag** (`saleTagOf`, `web/lib/pipelineBoard.ts`): amber «Sin cerrar»
  (the appointment passed and nobody closed it), neutral «Próxima · vie 5 dic, 4:00 p. m.» (ahead;
  the line under the name then says the service and whether it is confirmed), and in Perdidas red
  «No asistió». Tones from tokens (`--warn`, `--danger`, `--chip`).

## The professional's dashboard (fase-4)

«Mi rendimiento» and «Rendimiento por profesional» use the same `PeriodFilter` with two props:

- `options={professionalPeriodMenuOptions()}`: the menu is **Hoy, Esta semana, Este mes, Mes pasado**
  and Personalizado. A barber thinks in today, this week, this month.
- `stepBy="window"` (`stepPeriodByWindow`, `web/lib/filterBar.ts`): ‹ › step by the period's own
  length — a day steps a day («Día anterior»), a week a week, a month a calendar month. The step
  lands on the canonical key when it names one (today → `today`, this Monday–Sunday →
  `this_week`), otherwise on a custom range. › never selects a window that starts after today.
- The owner's view adds one `FilterSelect` («Profesional»). A professional has no selector.

## Quality floor

- Light and dark from tokens only (`test/unit/themeParity`).
- Works at 390 px: the bar wraps to a second line rather than overflowing.
- Keyboard: every arrow, trigger and menu item is a button with a visible focus ring (`u-focus`);
  Escape closes the menu and returns the focus to its trigger. On a phone the menu is a bottom sheet.
- `motion-reduce` on every transition.
