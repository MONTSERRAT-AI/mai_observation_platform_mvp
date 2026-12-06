# Rendimiento del profesional (fase-4)

A barber opens MAI and knows in five seconds how he is doing. The owner sees the same thing for each
professional, plus the team. Numbers come from docs/data/metrics.md §2.5. The bar is described in
docs/ux/filters.md.

## Where

| Who | Screen | Route |
| --- | --- | --- |
| Profesional (`performance.own`, bound to its staff profile) | «Mi rendimiento», his month: one tap from his home «Mi día» («Ver mi mes», docs/ux/my-day.md); opens on Este mes | `/clients/:id/scheduling/rendimiento` |
| Dueño, agency (`analytics.view`) | Resultados → «Rendimiento por profesional» | same route, `?pro=<staff id>` |
| Recepción | no access (neither key) | 404 |

The rule lives in `web/lib/performanceAccess.ts`. A professional login always gets its own id; the URL
cannot change it. The loader is `web/lib/performanceData.ts`, the panel
`web/components/scheduling/PerformancePanel.tsx`.

## What, in order

1. **Four tiles**: Cobrado en servicios, Atendidas, Ocupación, Ticket promedio. Each shows its label
   and ⓘ, the value, and the comparison only. Everything else is in the ⓘ (`MetricInfo` + the period's
   own figures).
2. **Rendimiento**: one series at a time (Cobrado | Atendidas), by day (week, month) or by week
   (month). A readout above the bars shows the active bucket's day, money and count. Hover, tap, focus
   or ← → / Home / End move it. Bars are grey, the active one ink, and a brand dot marks today. The
   dashed line at the top is the maximum. A single day shows **Citas del día** instead: the split
   attended / upcoming / unclosed / no-show.
3. **Por servicio**: the service's Agenda colour (fase-2, `serviceColorOf`), attended count,
   cobrado, and a bar in the same colour. The top 6 show first, then «Ver los N».
4. **Equipo** (owner only): Profesional, Cobrado, Atendidas, Ocupación, Ticket (from `sm`), with a
   Total row. Pressing a name selects that professional. The total is Σ rows; its occupancy is
   Σ minutes ÷ Σ schedule.

No explanatory sentences anywhere. Empty states are a word or two («Sin servicios», «Sin horario»,
«Sin cobros»).

## Layout

- Phone: tiles 2 × 2 (labels take up to two lines; every tile reserves both, so the values align),
  then the chart, the services and the team. The bar wraps (period, then «Profesional»). Controls are
  44 px.
- Desktop (`lg`): four tiles in one row; the chart (2/3) beside the services (1/3), top-aligned; the
  team in full width.
- `test/unit/performanceLayout.test.ts` checks all of this in Chrome, at 390 px and 1280 px, in light
  and dark, and on the professional's own «Hoy».
