# Agenda: colores de servicio, estados y automatización (fase-2 A)

**Regla única:** el color de un bloque es el de su SERVICIO; el estado es una etiqueta dentro del
bloque; el origen automático es la mascota estática en la esquina superior derecha.

## Color del servicio

- `services.color` (migración `1851200000000_service-colors`): una de las 12 claves de
  `src/scheduling/serviceColors.ts` (`SERVICE_COLORS`), o NULL. No hay selector libre.
- Resolución (`web/lib/serviceColor.ts` → `serviceColorOf`): color guardado → color de su familia
  (`category`, o la que sugiere el nombre: corte azul, barba naranja, color violeta, tratamiento
  verde). La migración fijó ese mismo color de familia a los servicios con categoría, así que nada
  cambió de color al desplegar.
- Un servicio nuevo recibe el primer color que no usa ningún servicio ACTIVO del cliente
  (`nextServiceColor`; si están todos, el menos usado).
- Pintura: tokens `--svc-<clave>-fill|edge|dot|ink` en `globals.css` (claro y oscuro), aplicados con
  la clase `.u-svc-<clave>`. La tinta de cada color es la de mayor contraste (≥ 7:1, test).
- Donde aparece: bloques Día / Semana (escritorio y teléfono), leyenda «Colores» del filtro,
  vista previa, ficha de la cita, «Nueva cita», catálogo de servicios, equipo.

## Estado = etiqueta

`STATE_TAG` (`web/components/scheduling/agenda/status.ts`), componente `StateTag`:

| Estado | Etiqueta | Tono |
| --- | --- | --- |
| scheduled | Sin confirmar | neutral |
| confirmed | Confirmada | neutral |
| completed | Completada | éxito sutil |
| cancelled | Cancelada | rojo (y el bloque se ve desvanecido, borde punteado) |
| no_show | No asistió | rojo |
| vencida sin cerrar (D3) | Sin cerrar | ámbar |

En un bloque de una línea (< 40 min) o un carril angosto la etiqueta pasa a punto (neutrales sin
punto); la palabra sigue en el tooltip y en la etiqueta accesible.

## Automatización

`isAutomationOrigin` (`src/metrics/state.ts`) = `AUTOMATION_ORIGINS` (`n8n`, `public`): bot de
WhatsApp y página de reservas. Solo ahí se dibuja `AutomationMark` (mascota estática sobre disco
claro, tooltip «Agendada por MAI»), legible en los 12 colores.

## Tests

`serviceColors.test.ts` (paleta ↔ migración ↔ tokens, contraste en ambos temas),
`agendaBlocksUi.test.ts` (etiqueta por estado, mascota, selector, punto en la ficha),
`agendaBlocksLayout.test.ts` (Chrome real: nombre, etiqueta y mascota dentro de cada bloque, en
los 12 colores × 6 estados × 3 alturas × 2 anchos, claro y oscuro),
`test/integration/serviceColors.test.ts` (siguiente color libre, CHECK, backfill).
