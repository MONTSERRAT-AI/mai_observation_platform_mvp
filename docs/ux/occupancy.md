# Ocupación (fase-5)

The owner opens Ocupación and sees at a glance how full the business and each professional were,
which days were full or empty, and where the free hours are this week. The numbers come from
docs/data/metrics.md §2.7 (`ocupacion`, `horas_libres`); the bar is docs/ux/filters.md.

| What | Where |
| --- | --- |
| Route | `/clients/:id/scheduling/ocupacion` (`?period`, `from`, `to`, `pro`, `site`, `tab=avanzada`) |
| Loader (all enforcement) | `web/lib/occupancyScreen.ts` (`loadOccupancyScreen`, `loadOccupancyDay`) |
| Day detail action | `web/lib/occupancyActions.ts` |
| Pure model (cards, calendar, scale) | `web/lib/occupancyModel.ts` |
| Screen | `web/components/scheduling/OccupancyScreen.tsx` (routed by `OccupancyPanel.tsx`) |
| Scale tokens | `web/app/globals.css` (`.occ-scale`, `.occ-step-N`, `.occ-closed`) |

## Who sees what

- `agenda.view` under the scheduling module: Dueño, agencia, recepción, profesional. Anyone else: 404.
- A **professional login** sees only itself: its own card (no site card), its own calendar, its own
  «Avanzada». It has no «Profesional» filter, and the URL cannot change that. Other professionals'
  rows are never sent.
- Money (Cobrado en servicios por quien cobró, Cobrado por hora de horario) only with
  `analytics.view`, only in «Avanzada».

## The header

Title, the muted «Actualizado …» line, and the shared bar:

- **Period** (`PeriodFilter`, `occupancyPeriodMenuOptions()`): Este mes (default), Mes pasado, Esta
  semana, Últimos 30 días, Personalizado. ‹ › step by the period's own length (`stepBy="window"`).
- **Profesional** (`FilterSelect`, not for a professional login): applies to the whole screen.
- **Sede**, only when there is more than one.

Then two tabs, **General** (default) and **Avanzada** (`?tab=avanzada`), on the same bar.

## General: how occupied each professional is

1. **Ocupación del equipo.** A first card for the whole site («Toda la sede»), then one card per
   professional, fullest first. Each card has the photo or initials (`StaffAvatar`), the name, the
   occupancy % large, one bar painted with the scale's step, and the comparison only («▲ 6 pts vs
   oct», `comparePoints`; a period in progress shows the previous % as a reference). Hours live in
   the card's ⓘ. Tapping a card applies that professional as the filter; the site card clears it.
   The selected card has an ink border, the others dim. Two cards per row on a phone.
2. **Calendario de ocupación.** A standard month (Lun … Dom, one row per week, the real dates). Each
   day is painted by its occupancy on the 5-step scale and shows the date and the % (a phone: the %
   only). Today is outlined. A closed day (0 minutes of schedule) is hatched. A day that could not be
   computed is a neutral cell with «—», never 0 % and never a banner. One compact legend line.
   - A period longer than a month: one calendar per month, stacked. A week: only its own row.
     Days of a calendar outside the period show their date only.
   - With a professional filtered, only that professional's minutes.
   - **Clicking a day** opens its detail in the shared `FichaDock` (docked beside the content from
     768 px, full screen on a phone): the day's occupancy, each professional's %, «3 h de 9 h», and
     a timeline of the day by hour (booked, free, no schedule), with «Abrir en la agenda».

Nothing else on General.

## Avanzada: analysis, no paragraphs

Each block has a clear title and its ⓘ:

- **Horas con citas**: hours booked vs hours of schedule, the site and per professional («173 h de
  422 h»), a bar each.
- **Horas libres próximos 7 días** (`horas_libres`): the total and per professional, with «Abrir
  agenda» as a quiet link.
- **Ocupación por día y hora**: the weekday × hour map for the period, rows Lun … Dom, columns
  written «9 a. m.» … «6 p. m.» (only the hours with schedule), each cell its % on the same scale,
  hatched without schedule. Σ cells = the period's totals.
- **Detalle por profesional**: Horario, Con citas, Atendido, No llegó, Fuera de horario (and the two
  money columns with `analytics.view`), with the site total.

## Removed (fase-5)

The weekly bars by date range, «Días con más citas» / «Horas con más citas», the «Toda la sede»
double donut and its sub-bars («ya atendido», «horario sin citas»), the separate «Próximos 7 días»
card (now in Avanzada), the «Datos incompletos» banner and «Sin dato», the año/mes/semana/día
stepper, and every explanatory paragraph and footnote.

## The scale

One sequential hue, five steps (0–19, 20–39, 40–59, 60–79, 80 % or more), light to dark; dark mode
has its own steps. The same steps paint the cards' bars, the calendar and the heatmap. Every coloured
cell prints its %, so colour never carries the meaning alone.

## Quality floor and tests

- `test/unit/occupancyScreen.test.ts`: the cards, the calendar and every «Avanzada» figure equal the
  payload's sums; the filter narrows everything; a day click asks for that day and opens it docked;
  a professional login has no site card and no filter.
- `test/unit/occupancyLayout.test.ts` (Chrome): 390 px and 1280 px, light and dark, no sideways
  scroll, two cards per row on a phone, the calendar fits with the % only, the day detail fits.
- `test/integration/occupancyScreen.test.ts`: the loader against a real database — every figure =
  PR A's read, heatmap Σ = totals, free hours from now, the permission matrix, the day detail.
