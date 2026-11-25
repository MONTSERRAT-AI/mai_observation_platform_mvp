# Ficha audit (ux-2, 2026-11-24)

This audit covers every ficha, drawer and side panel as of `origin/staging` at `e9df520`. The design that answers it is in [ficha-system.md](ficha-system.md).

## Inventory

| # | Surface | Component | Width | Shows | Actions | Links present | Links missing |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | Contactos → side panel | `contacts/ContactSidePanel.tsx` (+ `shared/ContactPanelShell`, `ContactHeaderBlock`, `form/ContactSections`, `shared/AppointmentsSection`, `shared/NotesSection`) | 384 px (448 px ≥1800 px); a sheet below 1280 px | Tabs Resumen / Citas / Notas. Contacto, Tipo de cliente, Mensajería, «CONFIGURADO POR EL NEGOCIO» + «custom fields», Conversación (last activity), next appointment, notes | «Agendar cita» (red), pencil «Editar», «Ficha ↗», «Reagendar», «Cancelar», «Completar» consent | full record, Inbox `?c=`, agenda `?book=` / `?reschedule=` / `?date=` | sale, origin, a specific appointment (day only), staff |
| 2 | Pipeline → sale drawer | `pipeline/OpportunityDrawer.tsx` | 416 px; full screen on phone | Stage + «Perdida» + origin chips. Progreso (vertical list), Calificación, Pérdida, Cita/Citas, Pago, Últimos mensajes (6), Historial | Calificar, Quitar calificación, Marcar perdida, Reabrir, Ver ficha | Inbox `?c=`, contact page | appointment → agenda, payment; no avatar or phone |
| 3 | Agenda → appointment drawer | `scheduling/agenda/AppointmentPanel.tsx` + `AppointmentCard.tsx` (phone: `MobileAppointmentSheet`) | 520 px; a bottom sheet on phone | State segment, red links «Cancelar cita» / «Marcar inasistencia», notices, «CITA» rows, «COBRO», «RESEÑA», «ACTIVIDAD» | Confirmar / Marcar completada / Registrar cobro / Reservar de nuevo, in-place edits, Llamar / WhatsApp icons | contact page, Inbox (agent bookings only), book again | Inbox for manual/public bookings, sale, staff profile |
| 4 | Inbox → «Ficha del cliente» | `CustomerDetailsPanel.tsx` (in `ClientInboxWorkspace`) | 340/360 px column ≥1280 px; 380 px drawer; full screen < md | Avatar, name, channel · flow, Teléfono or «ID de canal» (raw), Próxima cita card, Notas (5), Etiquetas | Agendar cita, Abrir contacto, Gestionar citas, + Nota, + Etiqueta | agenda `?book=`, contact page | the sale, the appointment, origin and client-type chips |
| 5 | Agenda → «Nueva cita» | `AgendaView.tsx` `AppointmentModal` (phone: `MScreen`) | 520 px; full screen on phone | 3 steps: Cliente y servicio (two-column service cards), Profesional y hora, Confirmar | Continuar / Volver / Crear cita | — | the picked contact's record; staff photos |
| 6 | Full contact page | `contacts/ContactRecord.tsx` | 300 / fluid / 340 px | Header + left facts + timeline + right rail («VALOR DEL CLIENTE», Preferencias, «ORIGEN», Oportunidad, Citas, Etiquetas twice) | Editar contacto, Ver conversación, Agendar cita, Merge / Dismiss | Inbox, agenda, pipeline `?opp=` | origin campaign, staff, opportunity appointments |
| 7 | Others | ChargePanel, PendingChargesPanel, WalkInPanel, Block / Series panels, Staff «Editar perfil» (SidePanel 520 px); outbound Delivery/Destination drawers (480 px) | | | | | |

## Inconsistencies

| Item | Variants in use |
| --- | --- |
| Origin chip | `originColumnChip` pill (table, pipeline drawer); the same tone with the `originKindLabel` text («WhatsApp orgánico») in ContactOriginCard; plain text «Origen {canal}» from `contact.channel` in the record header; ads only in the Inbox header; none in the side panel, Inbox ficha or Agenda. The Agenda's «Origen» row means the booking channel (Reserva en línea / Agente / Mostrador). Pipeline drawer prints «WhatsApp · WhatsApp». |
| Client type | `StageChip` (Nuevo / Activo, uppercase mono) in the side panel; `CustomerTypeChip` (uppercase mono) in the record and table; an extra lowercase «cliente» chip; none in Inbox or Pipeline. |
| Staff avatar | Photo in agenda columns, filters, walk-in and staff pages. **Initials only, though the photo is loaded**, in the appointment drawer «Profesional», Nueva cita step 2, preview, reschedule and mobile cards. 5 initials functions; 3 tint systems. |
| Contact avatar | `Avatar` 38 px and `ContactAvatar` 26–40 px; `pc-avatar`; `InboxAvatar`. A nameless contact shows «+» (first character of an E.164). |
| Identity | Raw E.164 everywhere (`formatInternational` is unused); masked «+57 312 ••• 0220» in Pipeline; Inbox shows the raw ref in mono as «ID de canal»; `contactDisplayName` falls back to the raw `channel_user_id` (BSUID «CO.…») as the **title**; DuplicateBanner shows raw refs; Pipeline cards drop the @username. |
| Money | `priceLabelCOP` everywhere (consistent). Gaps: the record's «VALOR DEL CLIENTE» is not gated; list prices are visible to anyone with `agenda.view`. |
| Dates | `formatStampShort` (en-US «Jul 29, 2026, 02:32 PM») in the side panel; `formatStampFull` (en-GB) for the pipeline drawer's appointment rows and tooltips; `formatLocalDateTime`; `apptWhen`; `apptWhenLine`; `dayLabel`; `relativeAgeShort`. Four appointment formats across two surfaces. |
| Section titles | Sentence case (`SectionHeading`, `.u-th`); CSS uppercase (`.c5-cap` in the appointment drawer; the Pipeline drawer `Section`); literal caps («ORIGEN», «VALOR DEL CLIENTE», «CONFIGURADO POR EL NEGOCIO»). |
| English | «custom fields», «Merge», «Dismiss», «Customer / Agent / Automation / System / Bot», «{n} messages», «Open conversation →», «Cambio de stage», «Lead», «unqualified» (Historial), aria «Customer details», en-US / en-GB dates, tenant labels such as «Preferred Barber». |
| ALL-CAPS | `.c5-cap`, Pipeline drawer sections, «También próximas» / «Recientes», `StageChip`, `CustomerTypeChip`, the «custom fields» pill, SalesPanel «SERVICIO / PRODUCTO / PROFESIONAL», StaffTab «VENCIDA». |
| Permission gaps found | Record value card (money) without `analytics.view`; record origin without `campaigns.view`; record opportunity without `pipeline.view`; Inbox ficha shows contact data on `inbox.view` alone; Pipeline drawer buttons not hidden without `pipeline.edit`; «Agendar cita» shown without `agenda.book`. |
