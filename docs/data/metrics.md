# Diccionario de métricas (data-2)

Una sola forma de calcular y de nombrar cada número, en todas las pantallas de resultados: Valor de la
automatización, Ventas, Ocupación, el resumen del Pipeline y Campañas.

- Sale de la auditoría de noviembre de 2026 (data-1, §4) con las tres decisiones del operador aplicadas
  (D1–D3, abajo).
- El código es la fuente: `src/metrics/` (periodo, regla de prueba, universos, dinero, «sin cerrar»,
  diccionario) y `src/db/repositories/metrics.ts` (las lecturas). Este documento es su prosa. Un test
  (`test/unit/metricsDocContract.test.ts`) falla si una métrica del código no aparece aquí con su nombre.
- **Regla:** dos cosas distintas nunca comparten nombre. La misma métrica tiene el mismo nombre en todas
  las pantallas.

## 0. Decisiones del operador (definitivas)

| | Decisión | Dónde queda |
|---|---|---|
| **D1** | «Valor de la automatización» mide lo **cobrado**, por **fecha de la cita**, igual que Ventas, solo en las citas que creó el bot o la página. «Reservas creadas por automatización» sigue siendo un conteo por fecha de creación, dicho así. El valor de citas futuras es una cifra aparte («Reservado para después»), nunca mezclada con lo cobrado. | `valor_automatizacion`, `reservas_automatizacion`, `reservado_despues` |
| **D2** | Todas las pantallas abren en el **mes calendario** (zona de la sede), comparado con el mes calendario anterior. «Últimos N días» significa lo mismo en todas: N días locales completos terminando hoy, comparados con los N días anteriores. Un solo componente de periodo y un solo resolutor. | `src/metrics/period.ts`, `web/components/ui/FilterBar.tsx` (docs/ux/filters.md) |
| **D3** | Las citas pasadas que nadie cerró (siguen agendadas o confirmadas después de terminar) son **«Sin cerrar»**: salen de «valor reservado» y de todo lo «próximo», se cuentan aparte, y la Agenda lo recuerda. Nunca se cierran solas. | `sin_cerrar`, `ventas_cita_sin_cerrar`, `appointmentStateSql` |

## 1. Reglas comunes

1. **Zona horaria.** La de la sede principal del negocio (la primera creada; America/Bogota para
   Gallery). Todos los cortes son a medianoche local, nunca en UTC.
2. **Periodo (D2).** Un solo resolutor (`resolveMetricsPeriod`) para todas las pantallas:
   - **Mes** (por defecto: el mes en curso, completo, del 1 al último día). «Este mes», «Mes pasado»
     y cada mes con datos (las flechas ‹ › de la barra de filtros pasan de un mes al otro).
   - **Semana**: lunes a domingo («Esta semana»).
   - **Hoy** (fase-4, solo en Rendimiento): el día local de hoy, comparado con ayer.
   - **Últimos 7 / 30 / 90 días**: N días locales completos que terminan **hoy** y lo incluyen. Nunca
     «ahora − N × 24 h».
   - **Personalizado**: dos fechas locales, ambas incluidas.
   - **Todo**: solo en el Pipeline (el tablero de trabajo), sin comparación.

   El menú de la barra (docs/ux/filters.md) ofrece Este mes, Mes pasado, Últimos 7 y 30 días y
   Personalizado (y Todo en el Pipeline); la semana y los 90 días siguen siendo válidos en un enlace.
3. **Comparación.** Un mes se compara con el **mes calendario anterior** («Nov 2026 vs Oct 2026»);
   N días con los N días anteriores; una semana con la anterior; un personalizado con el mismo número
   de días justo antes. Lo que se compara se escribe en cada tarjeta («▲ 12 % vs oct», con la cifra
   anterior al pasar el puntero), nunca como una línea junto al periodo. Si el periodo está **en curso**
   (el mes de hoy), no se muestra un porcentaje contra un mes cerrado: se muestra la cifra del
   periodo anterior como referencia («Dic 2026 (en curso) vs Nov 2026»).
4. **Datos de prueba.** Una sola regla (`notTestSql`), en todas las pantallas, Ocupación y Valor
   incluidas: es de prueba lo que viene de un **anuncio de prueba** (`ads.is_test`, por el toque de
   origen resuelto de la venta, o el primer toque del contacto si la cita no tiene venta) **o** de un
   contacto llamado exactamente **«TEST»** (sin importar mayúsculas ni espacios). Un walk-in sin
   contacto no es prueba.
5. **Dinero.** «Cobrado» = pagos **registrados** (`payments.status = 'recorded'`); un pago anulado no
   suma en ninguna pantalla. «Precio de lista» (`price_snapshot`, el precio guardado al reservar) nunca
   se llama «cobrado» ni «valor generado»; donde aparece, la línea lo dice. Si una cifra no incluye
   productos, lo dice; si los incluye, también.
6. **Dos universos, dos nombres.** Las métricas por **fecha de la cita** (qué pasó en el periodo) y
   las de **cohorte** (qué hicieron, hasta hoy, las ventas que entraron en el periodo) nunca comparten
   nombre. Las de **fecha de creación** (actividad de la automatización) lo dicen en su línea.
7. **Estados de una cita (D3).** Cada cita está en uno de cinco estados, y solo uno:
   atendida · no llegó · **sin cerrar** (agendada o confirmada cuya hora de fin ya pasó) · próxima
   (agendada o confirmada que aún no termina) · cancelada. «Citas» = las cuatro primeras.
8. **Antes del registro de cobros.** Una cita atendida antes de `payments_tracking_started_at` (o de
   la creación del cliente) no pudo cobrarse en MAI: donde una pantalla necesita una cifra para ella
   usa su precio de lista y la marca **«estimado»**.

## 2. El diccionario

Cada métrica: nombre tal como lo muestra la pantalla, su línea (va dentro del ⓘ de la tarjeta: bajo el valor solo queda la comparación, fase-1), universo, fecha,
dinero, exclusiones (además de la regla de prueba, que aplica a todas) y pantallas. «{mes}» se
sustituye por el periodo («de noviembre», «en los últimos 30 días»…).

### 2.1 Citas, por fecha de la cita

| Métrica (id) | Línea (en el ⓘ) | Universo | Fecha | Dinero | Excluye | Pantallas |
|---|---|---|---|---|---|---|
| **Citas** (`citas`) | Citas {de mes} · todas las fuentes, sin canceladas | citas no canceladas de bot, página, agenda y sin cita previa = atendidas + no llegaron + sin cerrar + próximas | `start_at` | — | canceladas | Ventas |
| **Atendidas** (`atendidas`) | Citas {de mes} marcadas como atendidas | `status = 'completed'` | `start_at` | — | — | Ventas, Valor, Ocupación (minutos), Rendimiento, Mi día |
| **No llegaron** (`no_llegaron`) | Citas {de mes} marcadas como inasistencia | `status = 'no_show'` | `start_at` | — | — | Ventas, Valor, Ocupación (minutos) |
| **Sin cerrar** (`sin_cerrar`) | Citas {de mes} que ya pasaron y nadie cerró | agendadas o confirmadas con `service_end_at ≤ ahora` | `start_at` | precio de lista, solo como referencia | canceladas | Ventas, Valor, Agenda, Pipeline |
| **Próximas** (`proximas`) | Citas {de mes} que todavía no ocurren | agendadas o confirmadas con `service_end_at > ahora` | `start_at` | — | sin cerrar | Ventas, Valor, Mi día |
| **Canceladas** (`canceladas`) | Citas {de mes} canceladas | `status = 'cancelled'`, siempre aparte de «Citas» | `start_at` | — | — | Ventas, Valor |
| **Cobrado en servicios** (`cobrado_servicios`) | Citas {de mes} · cobrado registrado, sin productos | líneas de servicio de los pagos registrados de las citas del periodo, por el profesional de la cita | `start_at` | `payment_lines.line_total` (servicio) | anulados, productos | Ventas, Rendimiento, Mi día |
| **Cobrado en productos** (`cobrado_productos`) | Citas {de mes} · productos cobrados | líneas de producto de esos pagos, por producto y por vendedor | `start_at` | `payment_lines.line_total` (producto) | anulados | Ventas |
| **Ticket promedio** (`ticket_promedio`) | Cobrado en servicios ÷ citas cobradas {de mes} | cobrado en servicios ÷ citas con una línea de servicio cobrada | `start_at` | cobrado | productos, citas sin cobro | Ventas, Rendimiento |
| **Ocupación** (`ocupacion`) | Minutos con citas ÷ minutos de horario {de mes} | minutos de servicio de citas no canceladas (sin cerrar incluidas: el tiempo se reservó) dentro del horario ÷ minutos de horario de profesionales que reciben reservas | día local del turno | — | canceladas, preparación | Ocupación, Rendimiento |
| **Cobrado en servicios por quien cobró** (`cobrado_servicios_vendedor`) | Citas {de mes} · cobrado registrado, por quien vendió | lo mismo que «Cobrado en servicios», atribuido a quien vendió cada línea (`payment_lines.staff_id`); el total de la sede es igual | `start_at` | `payment_lines.line_total` (servicio) | anulados, productos | Ocupación |
| **Cobrado por hora de horario** (`ventas_por_hora`) | Cobrado en servicios ÷ horas de horario {de mes} | cobrado en servicios por quien cobró ÷ horas de horario | día local | cobrado | productos | Ocupación |
| **Horas libres próximos 7 días** (`horas_libres`) | Horario sin citas desde ahora hasta el final del séptimo día | horario de profesionales que reciben reservas desde ahora hasta el final de hoy + 6 días − minutos de servicio de citas no canceladas (unión, recortada al horario) | ahora → fin del día local hoy + 6 | — | canceladas, lo ya pasado de hoy, preparación | Ocupación (Avanzada) |

### 2.2 La automatización (bot de WhatsApp + página de reservas)

| Métrica (id) | Línea (en el ⓘ) | Universo | Fecha | Dinero | Excluye | Pantallas |
|---|---|---|---|---|---|---|
| **Reservas creadas por automatización** (`reservas_automatizacion`) | Reservas creadas por el bot o la página {en mes} | citas con `origin` n8n (bot) o public (página), cualquier estado; las canceladas se cuentan e indican aparte; bot y página como barra de dos partes | `created_at` | — | creadas por el equipo, reprogramaciones | Valor |
| **Valor generado por la automatización** (`valor_automatizacion`) — D1 | Citas {de mes} del bot y la página · cobrado registrado | pagos registrados de las citas del bot o la página con fecha en el periodo (servicios + productos) | `start_at` | `payments.total`; antes del registro de cobros, precio de lista marcado «estimado» | anulados, equipo, citas futuras | Valor — bajo el valor, «N de M citas cobradas» (fase-1 C): M = citas del bot y la página con fecha en el periodo que ya pasaron (atendidas, no llegaron, sin cerrar; ni canceladas ni próximas), N = las de M con un pago registrado (`charges`, `charged_visits`). Nunca mezclado con las reservas creadas (fecha de creación) |
| **Reservado para después** (`reservado_despues`) — D1 | Reservas creadas {en mes} con fecha futura · precio de lista | de las reservas creadas por automatización en el periodo, las que aún no ocurren | `created_at` | precio de lista | canceladas, sin cerrar, atendidas | Valor (cifra secundaria, nunca sumada al valor) |
| **Tiempo liberado estimado** (`tiempo_liberado`) | Estimado con supuestos del negocio {de mes} | reservas de la página × minutos confirmados; las conversaciones del bot todavía no suman (pendiente de supuestos confirmados para ellas) | `created_at` | minutos × costo por hora (estimado) | conversaciones del bot, gestiones del bot | Valor |

### 2.4 Conversaciones del bot (data-4)

Salen de los **mensajes que MAI guarda** de cada conversación (`handoff_messages`), nunca de las
ejecuciones de n8n. El negocio de una conversación lo decide `src/conversations/owner.ts`; una
conversación de un flujo asignado a **más de un negocio** no se cuenta (nunca se adivina). La regla de
prueba aplica al contacto de la conversación (una conversación sin contacto cuenta). Se muestran
siempre: no hay ninguna puerta de evidencia ni revisión manual (se quitaron en diciembre de 2026).

- **Turno:** empieza con un mensaje del cliente cuyo mensaje anterior en la conversación (en toda su
  historia) no es del cliente; termina donde empieza el siguiente. Su **respuesta** es el primer mensaje
  del bot o del equipo dentro del turno. **Ventana: 30 minutos.** Estado de cada turno, uno solo:
  respondido por el bot · respondido por una persona (ambos dentro de la ventana) · tardío · sin
  respuesta (ventana vencida) · en curso (ventana abierta ahora).
- **Conversación del periodo:** tiene un turno que empieza en el periodo o una cita del bot creada en
  el periodo y ligada a ella. Su día es el de su primer turno en el periodo (o el de la reserva).
- **Intervención humana:** un mensaje del equipo en el periodo, un paso a persona (pending/human) en el
  periodo, o la conversación ya estaba fuera del bot al empezar. Reserva e intervención **se cruzan**:
  una conversación puede tener las dos.

| Métrica (id) | Línea (en el ⓘ) | Universo | Fecha | Dinero | Excluye | Pantallas |
|---|---|---|---|---|---|---|
| **Conversaciones** (`conversaciones`) | Conversaciones con mensajes del cliente o reserva del bot {en mes} | conversaciones del periodo, cada una una vez | primer turno / reserva | — | flujo de varios negocios, prueba | Valor |
| **Sin intervención humana** (`conv_sin_intervencion`) | Conversaciones {de mes} sin mensajes ni paso al equipo | conversaciones del periodo sin intervención humana, con o sin reserva | primer turno / reserva | — | las que ya estaban con el equipo | Valor |
| **Con intervención del equipo** (`conv_con_intervencion`) | Conversaciones {de mes} con mensaje o paso al equipo | conversaciones del periodo con intervención humana | primer turno / reserva | — | — | Valor |
| **Con reserva del bot** (`conv_reserva_bot`) | Conversaciones {de mes} con una cita creada por el bot | conversaciones ligadas a una cita `origin = 'n8n'` creada en el periodo (cualquier estado) | primer turno / reserva | — | citas de la página o del equipo, citas de prueba | Valor |
| **Respondidas por el bot** (`conv_respondidas_bot`) | Conversaciones {de mes} sin reserva ni equipo, bot en cada turno | sin intervención ni reserva del bot, y el bot respondió primero, en 30 min, todos sus turnos del periodo. «Respondida» no es «resuelta» | primer turno | — | con turnos en curso, tardíos o sin respuesta | Valor |
| **Turnos del cliente** (`turnos_cliente`) | Mensajes del cliente que abrieron un turno {en mes} | turnos que empiezan en el periodo | mensaje que abre el turno | — | mensajes seguidos del mismo cliente | Valor |
| **Primera respuesta del bot** (`primera_respuesta_bot`) | Mediana de los turnos {de mes} que el bot respondió primero | mediana (y p90) del tiempo hasta la primera respuesta en los turnos respondidos por el bot; sin ninguno, desconocida (nunca 0) | mensaje que abre el turno | — | turnos del equipo, tardíos, sin respuesta, en curso | Valor |
| **Respondidos por una persona** (`turnos_persona`) | Turnos {de mes} que el equipo respondió primero, en 30 min | primera respuesta del equipo dentro de la ventana | mensaje que abre el turno | — | — | Valor |
| **Respuestas tardías** (`respuestas_tardias`) | Turnos {de mes} respondidos después de 30 min | primera respuesta (bot o equipo) fuera de la ventana | mensaje que abre el turno | — | — | Valor |
| **Turnos sin respuesta** (`turnos_sin_respuesta`) | Turnos {de mes} sin ninguna respuesta guardada | sin mensaje del bot ni del equipo antes del siguiente turno, ventana vencida | mensaje que abre el turno | — | turnos en curso | Valor |
| **Turnos en curso** (`turnos_en_curso`) | Turnos {de mes} con la ventana de 30 min aún abierta | sin respuesta y la ventana termina después de ahora | mensaje que abre el turno | — | — | Valor |

Invariantes: conversaciones = sin intervención + con intervención; turnos del cliente = bot + persona
+ tardías + sin respuesta + en curso. `src/scripts/metricsCheck.ts` los recalcula de forma
independiente (en TypeScript, desde los mensajes) y compara.

### 2.3 Cohorte de ventas (ventas que entraron en el periodo, seguidas hasta hoy)

| Métrica (id) | Línea (en el ⓘ) | Universo | Fecha | Dinero | Excluye | Pantallas |
|---|---|---|---|---|---|---|
| **Ventas que entraron** (`ventas_entraron`) | Ventas que entraron {en mes} · resultado hasta hoy | `opportunities` con `COALESCE(lead_at, created_at)` en el periodo; son ventas, no personas | inicio de la venta | — | — | Pipeline, Campañas |
| **Llegaron a pago** (`conversion_pago`) | De las ventas que entraron {en mes} · hasta hoy | de la cohorte, las que tienen `paid_at` ÷ ventas que entraron | inicio de la venta | — | — | Pipeline (solo la cifra y «▲ 4 pts vs oct»; las cuentas y «hasta hoy» en su ⓘ), Campañas |
| **Ganadas (asistieron)** (`ventas_ganadas`) | Ventas que entraron {en mes} y asistieron | cohorte con `status = 'won'` (ganada = asistió, no pagó) | inicio de la venta | — | — | Pipeline |
| **Valor reservado** (`valor_reservado`) | Ventas que entraron {en mes} con cita próxima · precio de lista | ventas en Reservó cuya última cita no cancelada **todavía no termina** | inicio de la venta | precio de lista | **sin cerrar** (D3), canceladas | — (fase-1 D: salió del resumen del Pipeline; casi siempre $0) |
| **Con cita sin cerrar** (`ventas_cita_sin_cerrar`) — D3 | Ventas que entraron {en mes} en Reservó con la cita ya pasada | ventas en Reservó cuya última cita no cancelada está sin cerrar; siguen en Reservó con la etiqueta ámbar «Sin cerrar» | inicio de la venta | precio de lista, aparte (en su ⓘ) | — | Pipeline (chip ámbar «N sin cerrar») |
| **Asistieron sin cobro** (`asistieron_sin_cobro`) | Ventas que entraron {en mes} en Asistió · precio de lista | ventas en Asistió cuya cita, dentro del registro de cobros, no tiene pago | inicio de la venta | precio de lista | citas anteriores al registro de cobros | — (fase-1 D: salió del resumen del Pipeline; casi siempre $0) |
| **Cobrado de las ventas que entraron** (`cobrado_cohorte`) | Ventas que entraron {en mes} · cobrado hasta hoy, con productos | pagos registrados de todas las citas de la cohorte, de cualquier fecha y etapa | inicio de la venta | `payments.total` (incluye productos) | anulados | Pipeline (encabezado de Pagó), Campañas (antes «Ventas») |

### 2.5 Rendimiento por profesional (fase-4)

Pantallas «Mi rendimiento» (el profesional, solo lo suyo) y «Rendimiento por profesional» (Dueño y
agencia, con selector y la comparación del equipo). **No hay métricas nuevas:** son las mismas del
§2.1, con el mismo nombre, restringidas a un profesional, y su ⓘ es el mismo.

- **De quién es una cita:** del profesional de la cita (`appointments.staff_id`). El cobrado sigue a
  la cita, no a quien registró el cobro (eso es «Cobrado en servicios por quien cobró», de Ocupación).
- **Productos:** no entran. El diccionario atribuye los productos a quien los vendió
  (`cobrado_productos`, por vendedor), no al profesional de la cita.
- **Las cuatro cifras:** Cobrado en servicios (`cobrado_servicios`), Atendidas (`atendidas`), Ocupación
  (`ocupacion`: Σ sus minutos con citas ÷ Σ sus minutos de horario, en todas las sedes) y Ticket
  promedio (`ticket_promedio`). Cada una con su comparación contra el periodo anterior equivalente.
- **Periodo:** el mismo resolutor (`resolveMetricsPeriod`). Además de los del §1, **Hoy** (`today`): el
  día local de hoy, comparado con **ayer**. El menú de esta pantalla es Hoy, Esta semana, Este mes,
  Mes pasado y Personalizado; sus flechas avanzan un día, una semana o un mes (docs/ux/filters.md).
  Hoy y esta semana están en curso: muestran la cifra anterior como referencia, nunca un %.
- **Por tipo de servicio:** atendidas y cobrado en servicios de cada servicio, con su color (fase-2).
- **Rendimiento (gráfico):** cobrado en servicios o atendidas por día (semana o mes) o por semana
  lunes–domingo recortada al periodo (mes). Un día no tiene gráfico: muestra el reparto de sus citas
  (atendidas, próximas, sin cerrar, no llegaron).
- **Comisiones:** nunca. Ningún rol las ve en esta pantalla.
- **Quién ve qué** (`web/lib/performanceAccess.ts`): una cuenta de profesional ve solo su perfil, con
  `performance.own`, diga lo que diga la URL; el servidor ni siquiera lee las cifras de otros. Ver a
  cualquier profesional y al equipo pide `analytics.view` (Dueño, agencia). Recepción no tiene acceso.

Invariantes (`test/integration/performance.test.ts`, `src/scripts/performanceCheck.ts`):

1. Σ por servicio = Σ por día = Σ por semana = total del profesional (cobrado en servicios y atendidas).
2. Σ por profesional = total del negocio (cobrado en servicios, atendidas, citas cobradas).
3. Ocupación del equipo = Σ minutos con citas ÷ Σ minutos de horario de todos (nunca el promedio
   de los %).
4. Cada cifra = un conteo independiente en SQL directo sobre citas, pagos y líneas (y la tabla de
   ocupación), para dos profesionales y un mes.

### 2.6 Mi día (fase-4b)

El inicio del profesional (docs/ux/my-day.md): **hoy**, siempre, en la zona horaria de su sede.
**No hay métricas nuevas:** tres del §2.1 con su nombre de siempre, restringidas a sus citas de hoy.

- **Las tres cifras:** Cobrado en servicios (`cobrado_servicios`), Atendidas (`atendidas`) y Próximas
  (`proximas`: sus citas de hoy agendadas o confirmadas que aún no terminan, la que está en curso
  incluida). Solo el valor; la referencia va en el ⓘ.
- **Referencia:** el **mismo día de la semana pasada** (un viernes con el viernes anterior), no ayer:
  los días de una barbería no se parecen entre sí. Hoy está en curso, así que es una cifra de
  referencia, nunca un % (§1.3). `myDayPeriod` en `src/metrics/period.ts`.
- **La lista del día** no es una métrica: es la Agenda de hoy (su columna), con las mismas citas que
  ve en ella, de prueba incluidas. «Sin cerrar» (D3) va primero.
- **Quién la ve:** solo una cuenta de profesional con `performance.own` (y `agenda.view`); el
  servidor lee únicamente su propio perfil. El Dueño sigue en «Rendimiento por profesional».

Invariantes (`test/integration/myDay.test.ts`): cada cifra de hoy = un conteo independiente en SQL
directo; atendidas + no llegaron + sin cerrar + próximas = citas; nada de otro profesional entra.

### 2.7 Ocupación: completa y una sola (fase-5)

`ocupacion` (§2.1) es la misma cifra en Ocupación y en Rendimiento: las dos pantallas leen
`occupancyDays` (`src/db/repositories/scheduling/occupancyReads.ts`), un día por profesional, y todo
lo demás (el total del profesional, la sede, el calendario, la serie) es una suma de esos días.

- **Completa.** La tabla diaria guardada (`staff_day_occupancy`) es el camino rápido, pero no guarda
  fila para un día sin nada (un día cerrado) y solo mantiene fresca la ventana −35 / +30 días. Cada
  día del periodo que la tabla no tiene, para un profesional que recibe reservas, se calcula en el
  momento desde la fuente, con el mismo código que escribe la tabla (`computeStaffDays`); no se
  escribe nada. Por eso un periodo normal no tiene «Sin dato»: **un día cerrado es un día con 0
  minutos de horario**. Un día es «no disponible» solo si ese cálculo falla; se muestra vacío, neutro,
  nunca como 0 % ni con un aviso.
- **Quién cuenta.** Cada profesional con días guardados en el periodo (quien ya se fue conserva su
  historia), más cada profesional activo que recibe reservas en una sede activa, desde el día en que se
  creó su perfil (los días anteriores no se inventan). Un día ya guardado para un profesional en
  cualquier sede no se vuelve a calcular (quien cambió de sede nunca cuenta dos veces).
- **Sin backfill.** Como los huecos se calculan al leer, no hace falta escribir en producción.
- **La pantalla (fase-5 B, docs/ux/occupancy.md).** Las tarjetas, el calendario y «Avanzada» son
  sumas de esos mismos días (`web/lib/occupancyScreen.ts`). El mapa día × hora cubre exactamente los
  (profesional, día) que cuentan los totales (Σ celdas = el periodo). El detalle de un día muestra
  los minutos del calendario y la línea del día (`src/occupancy/timeline.ts`). «Horas libres
  próximos 7 días» (`horas_libres`) se calcula desde ahora con los mismos insumos.

Invariantes (`test/integration/occupancyComplete.test.ts`, `src/scripts/occupancyCheck.ts`):

1. Cada profesional que recibe reservas tiene cada día del periodo; ningún día dos veces.
2. Un día calculado = el mismo día guardado después de recalcularlo.
3. Σ días = el periodo (por profesional y para la sede); sede = Σ minutos de los profesionales.
4. Minutos con citas + fuera de horario = los minutos de servicio de sus citas no canceladas ni de
   prueba, contados aparte en SQL.
5. Rendimiento (`performanceReads`) = Ocupación, por profesional y para el equipo.

```
DATABASE_URL=… npx tsx src/scripts/occupancyCheck.ts --tenant <uuid> --client <uuid> --period 2026-11
```

**Cuándo un universo distinto es legítimo.** El Pipeline y Campañas miden **cohortes** a propósito:
sirven para ver la conversión de lo que entró. Por eso dicen siempre «ventas que entraron en
noviembre» y «cobrado de esas ventas», nunca solo «cobrado». Valor de la automatización mide la
**actividad** del bot y la página por fecha de creación en sus reservas, y lo cobrado por fecha de la
cita en su valor; cada tarjeta lo dice en su línea.

## 3. Invariantes (tests automáticos y comprobación de solo lectura)

En `test/integration/metricsInvariants.test.ts` (datos de prueba con los valores esperados escritos) y
en `src/scripts/metricsCheck.ts` (contra la copia de staging o producción, sesión de solo lectura):

1. **Cobrado** de cualquier pantalla = Σ de los pagos no anulados de su universo.
2. **Citas** = atendidas + no llegaron + sin cerrar + próximas (por fecha de la cita, sin canceladas),
   en total y en cada fila.
3. Σ por servicio = Σ por profesional = Σ por fuente = Σ por día = total, en cada campo.
4. **Puente Ventas → Pipeline** (dinero), exacto, cada pago clasificado una vez:
   cobrado de las citas del periodo − citas sin venta − citas de ventas de otro periodo + cobros de
   ventas del periodo en citas de otro periodo = cobrado de las ventas que entraron (todas las
   etapas: es la cifra «Cobrado de las ventas que entraron en {mes}» del Pipeline).
5. **Puente Ventas → Valor** (dinero): cobrado de las citas del periodo − citas del equipo
   = valor generado por la automatización.
6. **Puente citas → reservas creadas** (conteo): citas − del equipo − del bot o la página creadas en
   otro periodo + creadas en el periodo con fecha fuera de él + creadas en el periodo y canceladas
   = reservas creadas por automatización.
7. La misma clave de periodo da exactamente el mismo [desde, hasta) en todas las pantallas
   (`test/unit/metricsPeriod.test.ts`).
8. Dos métricas nunca comparten nombre ni línea (`test/unit/metricsDictionary.test.ts`).
9. La regla de prueba y el filtro de dinero cobrado se importan de un solo módulo: ninguna consulta de
   métricas escribe su propio `'TEST'` ni su propio `status = 'recorded'`
   (`test/unit/metricsContract.test.ts`).
10. **Conversaciones** (§2.4): las cifras de la pantalla (SQL) = un recálculo independiente en
    TypeScript desde los mensajes, transiciones y citas del bot; conversaciones = sin intervención +
    con intervención; turnos = la suma de sus cinco estados.
11. **Rendimiento por profesional** (§2.5): Σ por servicio = Σ por día = total del profesional;
    Σ por profesional = total del negocio; ocupación del equipo = Σ minutos ÷ Σ horario.

Ejecutar la comprobación (solo lectura; se niega a correr si el servidor no confirma la sesión de
solo lectura; imprime solo agregados):

```
DATABASE_URL=… npx tsx src/scripts/metricsCheck.ts --tenant <uuid> --client <uuid> --period 2026-11
```
