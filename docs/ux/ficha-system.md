# The ficha system

One design for every ficha (the docked panel or phone sheet that shows a person or an appointment).
Built in ux-2 behind the review page `/dev/fichas`. ux-3 rolls it out to the contact fichas (Contactos, Inbox, Pipeline, the full contact page) and ux-4 to the appointment and «Nueva cita».

**Rollout (ux-3).** Contactos (PR A), the Inbox «Ficha del cliente» (PR B), the Pipeline sale ficha (PR C) and the full contact page (PR D) use it. Each surface hosts the shared `PersonFicha`; none draws a section of its own (`test/unit/fichaSystemContract.test.ts` keeps the list of production users).
Period and filter controls are not part of a ficha: they follow [the filter bar](filters.md).
This page is the rulebook. `test/unit/fichaSystemContract.test.ts` enforces the parts a test can check.

## Where things live

| What | Where |
| --- | --- |
| View models (what a ficha draws) | `web/lib/ficha/model.ts` |
| Rules: identity, quick actions, section order, sale progress, links | `web/lib/ficha/rules.ts` |
| Permissions: raw data + viewer → view (**the only place a rule is applied**) | `web/lib/ficha/build.ts` |
| Server loaders (existing repository reads only); `loadPersonFicha` = load + build for one viewer | `web/lib/ficha/load.ts` |
| The login's scope → the ficha viewer | `web/lib/ficha/viewer.ts` |
| Date and time labels | `web/lib/ficha/format.ts` |
| Shell, rows, footer, overflow, confirmation | `web/components/ficha/FichaShell.tsx` |
| The docked panel every ficha opens in | `web/components/ficha/FichaDock.tsx` |
| Identity header and quick actions | `web/components/ficha/PersonHeader.tsx` |
| Shared sections | `web/components/ficha/sections.tsx` |
| `PersonAvatar`, `StaffAvatar` | `web/components/ficha/Avatars.tsx` |
| Chips (client type, appointment state; origin = `components/ui/OriginChip`) | `web/components/ficha/Chips.tsx` |
| The three fichas | `PersonFicha.tsx`, `AppointmentFicha.tsx`, `NewAppointmentFicha.tsx` |
| The full contact page (the person's ficha laid out for a page) | `PersonRecord.tsx` |

Components never fetch data and never decide permissions: a field the viewer may not see arrives as `null` from `build.ts`, so it is not drawn.

## The shell

### How a ficha opens (ux-4)

**Every ficha opens as a docked inset card beside its content, never as an overlay with a darkened background, except on phones.**

- **Docked** (`FichaDock`, from 768 px of window width up, at every desktop and tablet width). The ficha is a card beside the list, board, agenda or thread it belongs to:
  - the panel width (`--contact-panel-w`, the same as «Nuevo contacto»: 384 px, 448 px from 1800 px);
  - the same height as the page content, rounded (`rounded-xl`), hairline and `--shadow-card`, with the page gutter between it and the edges and 12 px between it and the content;
  - the content shrinks to make room and keeps scrolling inside its own area (the Pipeline board scrolls horizontally); the selected card or row stays marked;
  - no scrim, no darkened background, no focus trap: the rest of the screen stays usable. Opening it from a control moves the focus into it and closing hands it back; Escape closes it while the focus is inside;
  - closing gives the content its full width back. Opening another sale, person or appointment swaps what is inside the same dock, so the panel never moves or re-animates.
- **Phones** (below 768 px): a full-screen sheet. There it is a dialog: it traps focus, Escape closes it, and it slides in.
- **Placement.** A host puts `FichaDock` as a flex sibling of its content (`min-w-0 flex-1`). `inset="page"` when the host already pads its content (Contactos); `inset="surface"` on a full-bleed surface (Pipeline, Inbox, Agenda), where the dock brings the gutter itself on the canvas colour, so the card reads the same everywhere. A `FichaShell` with `presentation="docked"` fills a host's dock, or brings its own when it has none.
- `presentation="embedded"` draws the same frame inside a container (the review page, tests). There is no overlay presentation.
- **Three zones.**
  - Header: never scrolls.
  - Body: scrolls. Sections are stacked and separated by hairlines (`divide-line-soft`).
  - Footer: sticky. At most **two buttons, one primary (ink)**, plus «Más acciones» for everything else. The `FichaFooter` type allows nothing more.
- **Sections.**
  - Title: 12 px semibold, muted, **sentence case**, with at most one action on the right («Abrir venta», «Agregar nota»).
  - No cards inside cards, no empty bands.
  - An empty section is one faint line («Sin notas.»).
- **Rows.**
  - Label on the left, value on the right, about 32 px tall.
  - The label column is 100 px in a phone-width ficha and 120 px from 416 px up. This is a container query, so it follows the ficha's width, not the window's.
  - The value truncates on one line with the full text in `title`, except dates, which may wrap.
  - In-place edit is «Cambiar» on the right of the row; the editor opens under the row.
- **Destructive actions** («Cancelar cita», «Marcar inasistencia») are never loose red links. They live in «Más acciones» and always ask first, in the in-ficha confirmation. «Volver» is focused first.
- **Quality floor.**
  - Light and dark from tokens only: no hex, no structural `dark:`, no reading the theme (`test/unit/themeParity`).
  - Works at 390 px.
  - Visible focus (`u-focus`).
  - `motion-reduce` on every transition.

## Identity: a person looks the same everywhere

The rule lives in ONE place: `lib/ficha/rules` (`personTitle`, `identityLine`) with the raw-id check in `lib/contactName` (`isRawChannelId`). `lib/contactShared` `contactDisplayName` and the lists' `displayContactName` use the same rule, so no screen can show a BSUID as a name.

- **Avatar.** `PersonAvatar` is a two-tone disc seeded by the contact id, so the same person is the same colour on every screen. It shows «#» when the person is known only by a number and «?» when nothing is known; both are drawn neutral.
- **Name.** The real name, else «@usuario», else «Sin nombre». A phone or a channel id is never the name.
- **One identity line.**
  - The phone formatted for reading on the server (`formatInternational`), else «@usuario» (never repeated under an @ name), else the email.
  - **Never a raw channel id** (BSUID «CO.…»). Ids live under the collapsed «Detalles técnicos», which only agency users get.
- **Chips.**
  - Client type: `ClientTypeChip`, with the derived «Sin visitas / Cliente / Recurrente / Inactivo».
  - Origin: **`components/ui/OriginChip`**, the platform's single origin chip, with `originColumnChip` words and colours. A long ad name truncates inside it; the full text is in the tooltip.
    - It is a link: to the campaign when the origin has one, else to the contacts who came the same way (`contacts?origin=…`).
    - A person whose origin was never classified gets **no chip** (never an invented «Desconocido»).
  - All chips are 20 px pills, 11 px text, sentence case.
- **Quick actions.** Always in this order:

  | Label | Full name (accessible name) | Link |
  | --- | --- | --- |
  | Conversación | Abrir conversación | `/clients/{c}/inbox?c={conversación}` |
  | Agendar | Agendar cita | `/clients/{c}/scheduling/agenda?book={contacto}` |
  | Abrir ficha completa | Abrir ficha completa | `/clients/{c}/contacts/{contacto}` |

  - **MAI does not call.** There is no «Llamar» quick action, no `tel:` link and no phone icon anywhere in the ficha system. This includes the appointment ficha: when ux-4 replaces the Agenda drawer, it does not bring over that drawer's call icon. The phone stays as information on the identity line only.
  - **«Conversación» is always first** for a viewer who may open the Inbox. When the person has a conversation, it opens it in the Inbox. When they have none (for example a contact who booked on the booking page and never wrote), it is shown **disabled** with the tooltip «Esta persona aún no ha escrito por WhatsApp». A viewer without the Inbox (module off, no `inbox.view`, or a professional login) doesn't get the tile at all: a disabled tile would give them a false reason.
  - **Agendar** and **Abrir ficha completa** appear only when possible for the viewer.
  - The tile shows the short label. Its accessible name is the action's full name, which contains the label (label in name). A disabled tile adds its reason to the accessible name and stays focusable, so keyboard and screen-reader users also learn why.
- **Professionals.** `StaffAvatar` shows the photo (`staff.public_photo_url`) or the initials, at four sizes only: `xs` 20, `sm` 24, `md` 32, `lg` 40. It is neutral, so it is never mistaken for a customer.

## Shared sections

| Section | Shows | Opens |
| --- | --- | --- |
| Próxima cita | Day, time, service, professional with photo, state | the appointment itself (`agenda?date=…&appt=…`; the Agenda resolves the appointment's own site and day from `appt`) |
| Visitas | Times attended, no-shows, last visit | — |
| Venta | The five stages as one horizontal progress; time in stage; reason if lost; amount paid if allowed | the sale (`pipeline?opp=…`) |
| Últimos mensajes | The last two messages | «Abrir conversación» |
| Citas | Other upcoming and the last three (Contactos only) | each appointment; «Ver todas» |
| Notas | The last three; «Agregar nota» (a refused save keeps the text and says why) | — |
| Etiquetas | Tags, each with «×» to take it off; «Agregar etiqueta» opens the business's other tags under the section, one tap adds one. New tags are created in the contact editor (`contacts.tags`). | — |
| Datos del negocio | The business's own fields, with its labels (formerly «Custom fields») | — |
| Mensajería | One row with the consent sentence; «Registrar» when nobody asked | — |

The Venta progress marks each stage as one of:
- **done**: reached;
- **current**: bold;
- **skipped**: dashed, the sale jumped over it;
- **lost**: amber, the stage where it was lost;
- **pending**.

## Context decides the order, never the design

The order is set in `PERSON_SECTION_ORDER`:

- **Contactos:** Próxima cita, Visitas, Venta, Últimos mensajes, Citas, Notas, Etiquetas, Datos del negocio, Mensajería, Detalles técnicos. Citas and Notas are sections, not tabs.
  - Footer: «Editar contacto» (it swaps the ficha for the one contact editor, in the same lane; so does «Registrar» on Mensajería).
  - «Más acciones» (`contacts.delete` only): «Fusionar con …» and «No es la misma persona que …» for each open duplicate, then «Eliminar contacto». Merging and deleting ask first.
- **Inbox:** Próxima cita, Venta, Notas, Etiquetas, and «Detalles técnicos» for agency users only. No footer.
  - It opens in the dock beside the thread (full screen on a phone). Below 1280 px the conversation list steps aside while it is open, so the thread keeps a readable width.
  - The person comes from the CONTACT (stored name, @usuario, stored phone), never from the conversation reference. The raw channel id is only in «Detalles técnicos».
  - A conversation with no contact yet shows `UnlinkedPersonFicha`: the same header (a phone reference formatted for reading, never an opaque id), «Vincular contacto» for a viewer with `inbox.reply`.
- **Pipeline:** Venta, Últimos mensajes, Próxima cita.
  - Footer primary: «Calificar».
  - Footer secondary: «Marcar perdida».
  - «Más acciones»: «Quitar calificación», «Reabrir venta».
  - The ficha is about THAT sale (`loadPersonFicha(…, { opportunityId })`), not the person's latest; its Venta has no «Abrir venta» (we are in it). Messages come from the sale's conversation.
  - Every sale action needs `pipeline.edit`: without it there is no footer, and the board's cards open the sale instead of offering «Calificar». The server actions refuse without it regardless (`requirePipelineActor`).
  - «Reabrir venta» only inside the business's reopen window; outside it the Venta section says why.
  - The ficha is docked beside the board (`inset="surface"`); the board's columns keep a 184 px minimum and scroll horizontally, and the open sale's card stays marked.
  - The board's «Calificar» / «Marcar perdida» modals sit over the ficha; the phone sheet pauses its focus trap while one is open (`trapPaused`).
  - The board cards carry the WhatsApp username: a person with no name is «@usuario», and a BSUID is never masked into a fake phone.
- **Full contact page** (`PersonRecord`, context `record`): not a third design — the same header, chips, sections and footer actions, laid out for a page.
  - Desktop (from 1024 px): two columns. Main: Próxima cita, Venta, Últimos mensajes, Actividad. Side: Visitas, Citas, Notas, Etiquetas, Datos del negocio, Mensajería, Origen, Detalles técnicos (`PERSON_RECORD_COLUMNS`).
  - Phone: one column in `PERSON_SECTION_ORDER.record` (the Contactos order + Actividad), from the same DOM.
  - The header carries «Editar contacto» + «Más acciones»; there is no «Abrir ficha completa» (we are on it).
  - «Actividad» is the contact's timeline, in the section frame (no card, no composer of its own — Notas has «Agregar nota»). It reads only the sources the viewer may see: conversations need the Inbox, appointments the agenda (`timelineSourcesFor`, used by the page and by «Cargar más»).
  - Visitas adds «Ha gastado» (with the average per visit, `payments.view` — a sum of cobros), «Profesional habitual», «Servicio habitual» and «Viene» (every N days).
  - «Origen» appears only to assign an origin that was never captured (`campaigns.manage`); a captured origin is the header's chip.
  - Citas lists every upcoming and the last ten.
- **Agenda:** the appointment comes first, then the person (header and quick actions), then Visitas, Venta, Notas.

## The appointment ficha

The Agenda hosts it (ux-4 B: `components/scheduling/agenda/AgendaAppointmentFicha.tsx`), built on the server for the login (`loadAppointmentFichaAction`) and docked beside the agenda in the shared `FichaDock`; the agenda shrinks to make room. The charge step and a deep-linked «Reagendar» open inside the same dock.

- **Header:** the service, a read-only state chip, and who the appointment is for.
- **The state control** is the first thing in the body: «Sin confirmar», «Confirmada», «Completada». «Completada» waits for the start time and says so in words under the control («Completada se habilita cuando empiece la cita.»).
- **The «time has passed» notice** is one short line with the two outcomes inline:
  - «Ya pasó la hora y sigue sin confirmar. Marca qué pasó.» Completada · Inasistencia
  - «Ya pasó la hora. Marca si asistió.» Completada · Inasistencia
  Inasistencia asks first, like the overflow item.
- **Cita rows:** Fecha y hora · Servicio (list price) · Profesional (photo) · Origen (the person's origin chip) · Agendada por (Reserva en línea, Agente de reservas, Mostrador, Atención sin cita). Each row opens the Agenda's own editor under it, with the Agenda's rules: a future time reschedules with availability, a past or completed one is a correction; a recorded payment locks Servicio and Profesional (said once) — the owner gets «Anular cobro y cambiar» (void → change → re-charge), anyone else is told to ask; a professional login never edits money-related fields.
- **Cobro:** compact, one state line plus total and detail; «Anular cobro» (payments.void) asks for the reason; voided records stay listed.
- **Reseña** (a completed appointment) and **Actividad** stay, as sections.
- **The person:** the shared identity header and quick actions, so the WhatsApp conversation is one click away for every booking — manual, booking page or agent (an agent booking's own conversation wins, otherwise the person's latest). Then Visitas, Venta (it opens the sale in the Pipeline ficha), Notas.
- **Footer:** one primary that fits the state (operator decision, 2026-11-28):
  - Sin confirmar (still ahead) → «Confirmar cita».
  - Confirmada, or its time has passed → «Completar y cobrar»: the payments phase's single operation — the charge step completes the appointment and records the cobro in one transaction, not two steps. Before the start it is shown disabled, like «Completada» in the state control. A login without `payments.record` cannot charge, so for it the same button reads «Marcar completada» and only completes (the appointment then reads «Cobro pendiente»).
  - Completada with no payment → «Registrar cobro» (`payments.record`).
  - Completada and paid → «Reservar de nuevo» (also after a cancellation or a no-show, `agenda.book`).

  The service price stays at `agenda.view` and the late notice keeps its wording. «Cancelar cita» and «Marcar inasistencia» are in «Más acciones» and always confirm first, saying what happens:
  - Cancelar: the time is freed, it stays in the history as cancelled, and nobody is told unless a business automation does it; optional reasons (Cliente canceló, Reprogramará, Profesional no disponible, Otro).
  - Inasistencia: the person is marked as not attending; an open sale on the appointment is marked lost with the reason «No asistió».

### The charge step («Completar cita» / «Registrar cobro»)

`components/scheduling/agenda/ChargePanel.tsx`, inside the same dock.

- **One name per action:** its primary is «Completar y cobrar» in complete mode, the same name as the ficha's footer, and «Guardar cobro» in record mode.
- **The footer's two buttons** share two equal columns, and a label is never clipped or overflowing: each column is at least its label's width. When the footer is under 380 px (the 24rem dock, a 390 px phone), they stack full width with the primary on top, and a label may wrap rather than be cut (`.c5-actions`).
- **Section titles** are sentence case («Productos · opcional», «Método de pago», «Resumen»), never ALL-CAPS (`.c5-cap`).
- **The service amount** groups thousands as it is typed, es-CO («150.000», «,» for at most two decimals), and keeps the cursor after the same digit (`groupAmountTyping`). The saved value is the plain number (`parseAmount`).
- **Under the total**, one short line: «Completar sin cobro» deja el cobro pendiente.

## «Nueva cita»

The Agenda opens it in the same `FichaDock` beside the agenda (ux-4 C; the phone keeps its full-screen three-step flow). `NewAppointmentFicha` is **controlled**: the Agenda owns the state, the searches, the availability and the booking; the review page drives it with fixtures (`review/NewAppointmentDemo`). The same three steps, with a thin three-part progress and «Paso N de 3»:

1. **Cliente y servicio.**
   - Recent clients and search results are 44 px rows with the shared identity line — avatar, name (or «@usuario»), the phone formatted on the server, else «@usuario» — never a raw channel id (`ContactSearchHit.title / identityLine / initials`).
   - «Nuevo cliente» and «¿Llegó sin cita? Registrar ahora» are quiet links.
   - Services are a compact searchable list, one line each: colour dot, name, duration, price (agenda.view); a service with no price shows «A consultar».
2. **Profesional y hora.** Professionals appear as pills with `StaffAvatar` (photo). The times are only the valid ones from the real availability engine (the internal availability route — the engine the bot and the booking page use). A day with none says why, from the engine's own codes (`explain=1`, `newAppointmentEmptyReason`): the site is closed, the minimum notice, beyond the booking horizon, the professional is absent / does not work, or no professional is free; plus the next day with free times.
3. **Confirmar.** The summary in the appointment ficha's row style, and «Nada se guarda hasta que confirmes»; the primary is «Agendar». Booking is the existing chokepoint (`createManualAppointmentAction`): events, outbound triggers and reminders are unchanged.

Closing with choices made asks «¿Descartar la cita?» (in-ficha confirmation); links elsewhere ask too.

## Permissions (unchanged; applied in `build.ts`)

| Shown | Requires |
| --- | --- |
| Contact data, notes, tags, business data, consent | `contacts.view` and the CRM module. Writing needs `contacts.edit`. In the Inbox this is the key for contact details too (ux-3 B): `inbox.view` alone gives the name and the phone the conversation already shows, nothing more. |
| Origin chip | `campaigns.view`, the same rule as the contacts list. Assigning an unclassified origin (full page): `campaigns.manage`. |
| Customer value («Ha gastado», full page) | `payments.view` |
| Venta | `pipeline.view` and CRM. The amount paid needs **`payments.view`**. The sale's actions need `pipeline.edit`. |
| Appointments, visits | `agenda.view` and the scheduling module |
| «Agendar» | `agenda.book` |
| Service list price | `agenda.view`, as in the Agenda today |
| Cobro | **`payments.view`**. Recording a payment needs `payments.record`; voiding needs `payments.void`. |
| Messages, «Conversación» | `inbox.view` and the inbox module |
| A professional login | No phone, no Inbox or CRM doors, cannot change the professional, as in the Agenda |
| «Detalles técnicos» | Agency users only |

The loaders skip what the viewer could never see, so a ficha never fetches more than its screen may already show. On a product screen the view is **built on the server** for the login's real scope (`loadPersonFicha(…, fichaViewerFor(scope, clientId), context)`), so a field the viewer may not see is `null` before it leaves the server. `test/integration/fichaPermissions.test.ts` checks what comes back per role.

Recepción and «Setter» are the same system role (`setter`).

## Dates and money

- **Dates** use the site's timezone:
  - «Jue 26 nov», with the year only when it is not the current year;
  - «10:00 – 10:45»;
  - «45 min» / «1 h 30 min»;
  - ages like «hace 3 d»;
  - «3 d en Reservó» for time in stage.

  Never an English stamp, never the viewer's timezone for an appointment.
- **Money** always goes through `priceLabelCOP`: «$45.000».

## The review page

`/dev/fichas`:
- Exists only on staging (`isStagingEnv`) or a local dev server, and only for agency users. Everyone else gets a 404.
- Reads the chosen business's real data (read-only) and draws one ficha per context, plus the layout-breaking cases.
- When the data has no example of a case, the page shows a variant labelled «Caso forzado», changed in memory only.
- Has a light/dark switch and a docked-panel width / 390 px switch.
- Links open the current screens. Buttons only say what they would do.
