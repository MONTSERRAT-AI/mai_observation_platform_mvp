# Agenda: vista Mes y vista recordada (fase-2 B)

## Vistas

«Día · Semana · Mes» (D / S / M en escritorio, segmentado en el teléfono). La navegación es
‹ «Hoy» › y la etiqueta del periodo es el título («Diciembre 2026» en Mes). En Mes las flechas
avanzan un mes calendario (`stepMonth`, al día 1).

## La vista recordada

- `?view=` manda. Sin él, la última vista que usó **esta persona** (cookie
  `agenda-view-<hash del usuario>`, el mismo mecanismo que las preferencias de la barra lateral; la
  lee el servidor, así que no hay parpadeo). Un enlace que abre una cita, reserva o reprograma
  (`?appt=`, `?book=`, `?reschedule=`) abre Día si no nombra vista.
- Cada navegación escribe `?view=` explícito; solo el selector de vista guarda la elección.
- Lógica pura: `web/lib/agendaMonth.ts` (`resolveAgendaView`, `agendaViewCookieName`).

## Mes

- **Una lectura** (`listAgendaRange`, tope 5000 filas; la lista general sigue en 500/1000) sobre el
  mes en hora de la sede (`monthWindow`). Los conteos por día salen de `summariseMonth`, la misma
  función en escritorio, teléfono y tests.
- Conteo = citas no canceladas del día de la sede (igual que la tira de la semana). Respeta los
  filtros de profesional, estado y búsqueda.
- **Escritorio** (`agenda/MonthGrid.tsx`): por día, el número, el conteo y hasta 3 citas (punto del
  color del servicio · hora · cliente), luego «+N». Clic en el día → Día; clic en una cita → su ficha.
  Hoy en tinta; día cerrado (la sede no abre o un cierre cubre su horario) o libre del profesional
  en vista → rayado, como el tiempo no disponible en Día.
- **Teléfono** (`mobile/MobileMonth.tsx`): calendario compacto con hasta 3 puntos de color;
  deslizar izquierda / derecha cambia de mes; tocar un día lista sus citas debajo, tocarlo otra vez
  abre Día («Ver día» también). Objetivos ≥ 44 px, sin scroll horizontal a 390 px.

## Quién ve qué

- **Profesional** (login con `schedulingStaffId`): solo sus citas en **todas** las vistas. Se filtra
  en la consulta (`staffId`), así que las citas de otros nunca llegan a su navegador; ve solo su
  carril y no tiene filtro de profesional.
- **Dueño, Recepción y agencia**: toda la sede, con el filtro «Profesional» de la barra compartida
  (`FilterSelect`).

## Tests

`agendaMonth.test.ts` (reglas, conteos = Día, días grises, contrato del servidor, MonthGrid y
MobileMonth en happy-dom), `agendaMonthLayout.test.ts` (Chrome real: 390 px y escritorio, claro y
oscuro), `test/integration/agendaMonth.test.ts` (PostgreSQL: conteos del mes = lectura de cada día,
bordes en hora de la sede, lectura propia del profesional).
