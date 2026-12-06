# Mi día (fase-4b)

A professional's home: a tool for the working day, used mostly on the phone. It always shows
**today**, in the site's timezone. The month report («Mi rendimiento», `docs/ux/performance.md`) is
one tap away: «Ver mi mes».

## Where

- Route `/clients/{c}/scheduling/mi-dia`. It is the landing of a professional login with
  `performance.own` (`web/lib/landing.ts`); the rail item is «Mi día», and it stays marked on «Mi
  rendimiento» too.
- Only a login bound to a staff record, with `performance.own` and `agenda.view`
  (`web/lib/myDayData.ts`). Anyone else gets a 404. The owner's «Rendimiento por profesional» is
  unchanged.
- Server-enforced own-only: every read is filtered to his own staff id in SQL. The tiles come from
  the metrics module, and today's appointments from the Agenda's own range read.

## What, top to bottom (phone)

1. **Three tiles:** Cobrado en servicios, Atendidas and Próximas (docs/data/metrics.md §2.6).
   - Value only; the same weekday last week is in ⓘ.
   - On a phone, Cobrado spans the row and the other two sit below it. From `sm` up they are three
     in a row.
2. **The next appointment** is the earliest live (Sin confirmar or Confirmada) appointment that has
   not ended. One already in progress is still the next one; its card says «Ahora» and «hasta HH:MM»,
   otherwise «Siguiente» and «en N min».
   - It shows the time (large), the client, and the service with its colour (a band on the card's
     edge and a dot) and its duration.
   - «Completar y cobrar» appears only once it started. Without `payments.record`, the same button
     reads «Marcar completada» and only completes (ficha-system.md, Footer). With
     `payments.record` it opens the charge step in the dock.
   - «Abrir cita» opens its ficha.
   - With none left: «No te quedan citas hoy.»
3. **Citas de hoy**, a compact list in time order with the state tag. Tapping a row opens the
   appointment's ficha: the Agenda's, through `?date=…&appt=…`, so every rule of the appointment ficha
   applies.
   - Today's **Sin cerrar** come first: amber, with **Completar y cobrar** (or «Marcar completada»)
     and **Inasistencia** inline.
   - Inasistencia asks first, inline, saying what happens; «Volver» has the focus.

## Not here, on purpose (docs/ux/ficha-system.md)

- **«Conversación».** The ficha rule gives a professional login no Inbox door («A viewer without the
  Inbox (…or a professional login) doesn't get the tile at all») and no contact points. So «Mi día»
  offers no «Conversación». Changing that is a ficha-system decision, not this screen's.
- **Calling.** MAI does not call: no phone, no `tel:`.

## Live

It refreshes itself while open, without reloading the page:

- a server action every minute;
- again when the tab or window comes back into view (one read, even when both events fire).

A 30-second clock moves the next appointment and «Sin cerrar» as time passes between reads.

## Layout

- **Phone (390 px):** one column, with 44 px targets.
- **Desktop:** the tiles in a row, then the next appointment (5/12) beside the day's list (7/12).
- The charge step docks beside the content (FichaDock); on a phone it is a full-screen sheet.
- Light and dark come from tokens only. `test/unit/myDayLayout.test.ts` checks both themes in real
  Chrome.
