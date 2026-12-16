# 4. El cambio de Gallery a MAI

**Qué es:** que el asistente de MAI conteste por Gallery. Se hace en dos movimientos separados y reversibles (diseño `saas-1-diseno.md` §5.3):

1. **Quién contesta:** el interruptor de Gallery pasa a «mai». n8n sigue recibiendo los mensajes, los registra en MAI y calla, porque el puente le responde `human`. El motor contesta por la conexión de MAI.
2. **Por dónde entran los mensajes:** el número de Gallery se desvía en Meta a la entrada directa de MAI, y MAI lo registra en la base (`webhook_route = 'phone_override'`).

**Cuándo:**
- con los procedimientos 1, 2 y 3 hechos y la conexión de Gallery «lista para enviar»;
- con la sombra cerrada sin problemas graves;
- en una hora tranquila: los datos dicen que de 2 a 5 a. m. (Colombia) casi no hay mensajes;
- con Juan Pablo y Claude disponibles la hora siguiente y localizables el resto del día.

**Quién:**
- **Juan Pablo:** interruptor, botones de entrada y decisión de volver.
- **Santiago:** el mensaje de prueba desde un teléfono y, si hace falta, mirar el panel de Meta.
- **Claude:** comprobaciones y vigilancia de solo lectura; nunca toca el interruptor ni Meta.

**Cuánto tarda:** 20 minutos de trabajo, una hora de vigilancia cercana y un día de vigilancia.

**Volver a n8n tarda minutos:** ver «Cómo se revierte».

## Lo que falta construir antes (cada pieza con el OK de Juan Pablo)

Hoy el cambio **no se puede hacer en producción**, a propósito:

1. **Permitir «mai» en producción solo para los clientes listados.** Hoy `engineAvailability` responde `engine_not_built` en producción, para todo cliente. Hace falta una variable con la lista de clientes (nombre por definir en la pieza) en Web service, Worker y Engine, con la misma forma que `MAI_ENGINE_SHADOW_CLIENT_IDS`. Sin la variable, todo sigue como hoy.
2. **Botones «Mover entrada a MAI» y «Devolver entrada a n8n»** en la vista del equipo de la conexión, como `scripts/saas/test-number-override.sh` pero desde la página:
   - leen la configuración del número antes de cambiar nada;
   - ponen o quitan el desvío del número (nunca el de la cuenta ni el de la app);
   - leen de vuelta hasta confirmarlo;
   - solo entonces guardan `webhook_route` y `webhook_override_set_at`.

   Sin ese registro, el vigía ve un desvío que MAI no registró y abre «cambió la entrada».
3. **«Restaurar entrada»** (diseño §5.4): vuelve a poner el desvío si alguien lo quitó. Puede ser el mismo botón de mover.
4. **Comprobado en staging antes de producción:** el ciclo entero con el cliente de prueba (interruptor, mover, mensaje, devolver, interruptor) y un toque de «Confirmar» de un recordatorio que llega por la entrada directa (#220).

Mientras no estén las piezas 2 y 3, la alternativa es generalizar el script de staging para producción. **Esa alternativa no se recomienda.** Claude no puede correr scripts contra producción sin un pedido explícito de Juan Pablo en la misma sesión.

## Antes (todo debe estar en verde)

| Qué se comprueba | Quién | Tarda |
|---|---|---|
| Conexión de Gallery «lista para enviar», salud sin problemas, espacio de nombres `QgFYQ30VWaup56zH` | Claude | 5 min |
| Vigía: número `ok` sin desvío, cuenta `ok`, suscripción de la app `ok`; 0 alertas `entry_changed` | Claude | 2 min |
| Turnos de la sombra de las últimas 48 h: sin fallos nuevos ni lentos fuera de lo normal; costo del día por debajo del tope (2 USD por día) | Claude | 10 min |
| Cola del motor vacía; Engine en SUCCESS, health 200 y con la configuración de Meta (procedimiento 2) | Claude | 2 min |
| Destinatarios de las alertas de la plataforma en producción: Juan Pablo y Santiago | Juan Pablo | 2 min |
| Hora tranquila: mensajes de Gallery de los últimos 15 minutos y citas en la hora siguiente | Claude | 2 min |

## Pasos

| # | Qué se hace | Quién | Se comprueba después | Tarda |
|---|---|---|---|---|
| C0 | Repasar la tabla de «Antes» y decir «sigo» | Juan Pablo | — | 5 min |
| C1 | **Interruptor de Gallery → «mai»** (Ajustes del asistente, vista de agencia) | Juan Pablo | `assistant-mode`: Gallery en «mai». El siguiente mensaje de cliente: n8n lo registra y calla (su ejecución termina en la comprobación ①); aparece un turno **real** en «Turnos del asistente»; la respuesta sale por la conexión (envío de Meta con 2xx); **una sola** respuesta en la conversación | Inmediato |
| C2 | **«Mover entrada a MAI»** en la conexión de Gallery | Juan Pablo | El botón confirma el desvío leído de vuelta; la base dice `webhook_route = phone_override` con su fecha; en el log de Web, un GET de verificación de Meta respondido 200; el vigía, en su siguiente vuelta, dice número `ok` con desvío propio | 1 min + propagación (en staging, menos de 10 min) |
| C3 | Escribir «hola» al número de Gallery desde el teléfono de Santiago | Santiago | El mensaje llega firmado a la entrada directa (no a n8n); la conexión pasa a «conectada»; el motor responde; el hilo es el mismo de siempre (espacio `QgFYQ30VWaup56zH`, sin hilo nuevo) | 2 min |
| C4 | Vigilancia de la primera hora (abajo) | Claude, con Juan Pablo | — | 60 min |

Durante la propagación de C2, algunos mensajes llegan todavía a n8n (puente) y otros ya a MAI. Ninguno queda sin respuesta y ninguno se responde dos veces: el mismo `wamid` se descarta en el registro, venga por donde venga. Un «Confirmar» que llega por n8n tampoco se duplica: `/confirm` responde 202 y n8n no envía (opción C).

## Qué vigilar la primera hora

Cada 10 minutos, solo lectura:

- **Una sola respuesta por mensaje:** 0 conversaciones con respuesta de n8n y del motor al mismo mensaje. Si aparece una, **se vuelve a n8n** (abajo) y se investiga.
- **Ningún mensaje sin respuesta:** cada mensaje de cliente en modo bot tiene turno, y el turno terminó en respuesta o en escalamiento.
- «Turnos del asistente», filtro «Reales»: fallos, «Lento» (más de 40 s) y «Escaló». Más de un fallo seguido, o lentos repetidos, se mira con Juan Pablo.
- Envíos a Meta: 0 rechazos. Un error de envío levanta alerta real (4A-2).
- Entrada directa: los mensajes de Gallery llegan por aquí. Después de la propagación, 0 llegan por n8n (las ejecuciones del bot en n8n bajan a 0).
- Vigía: 0 alertas `entry_changed`.
- Las respuestas humanas del Inbox salen por la conexión; las de prueba, a teléfonos del equipo.
- Costo del motor en «Costos de IA», muy lejos del tope diario.

## Qué vigilar el primer día

- **Recordatorios:** con Gallery en «mai», salen directo a Meta (4A-4). El primer lote:
  - cada recordatorio enviado una vez;
  - los toques de «Confirmar» y «Reprogramar» que llegan por la entrada directa confirman la cita y el motor responde (#220);
  - 0 recordatorios por n8n.
- **Citas** creadas, movidas o canceladas por el motor: revisar cada una contra la conversación (Juan Pablo o el equipo de Gallery). Origen «por el asistente».
- **Escalamientos:** el equipo de Gallery recibe el aviso y «Devolver al bot» funciona.
- **El retorno automático al bot** después de la inactividad sigue funcionando con conversaciones del motor.
- **Clientes que escriben solo con BSUID:** reciben respuesta (#219).
- **Reportes:** el tablero de valor, las ventas y la ocupación de Gallery siguen sumando, ahora con turnos del motor.
- **Costo del día** por debajo de 2 USD; resumen diario sin sorpresas.
- **Al cierre del día:** Juan Pablo decide si sigue. Si sigue, empieza la semana estable que exige el procedimiento 5.

## Cómo se revierte (volver a n8n en minutos)

**El orden importa: primero la entrada, después el interruptor.** Así ningún mensaje queda sin respuesta.

| # | Qué se hace | Quién | Qué pasa con los mensajes | Tarda |
|---|---|---|---|---|
| V1 | **«Devolver entrada a n8n»**: MAI quita el desvío, lo confirma leyendo y guarda `webhook_route = app` | Juan Pablo | Vuelven a llegar a n8n. n8n los registra y, como el interruptor sigue en «mai», el motor sigue respondiendo (puente) | 1 min + propagación |
| V2 | **Interruptor de Gallery → «n8n»** | Juan Pablo | n8n vuelve a contestar. Los turnos del motor en curso comprueban el interruptor justo antes de enviar y se cancelan | Inmediato |
| V3 | Comprobar: el siguiente mensaje lo contesta n8n, una sola respuesta, y el vigía dice número `ok` sin desvío | Claude | — | 10 min |

**Si no hay tiempo para nada, basta V2**: n8n vuelve a contestar los mensajes que le llegan. Los que todavía entren por el desvío quedan en el Inbox, sin respuesta del bot, hasta hacer V1. El equipo de Gallery los ve y puede contestarlos a mano.

**n8n no se toca en todo el proceso:** su workflow sigue activo y sin cambios. Por eso volver atrás está siempre a mano, hasta el procedimiento 5.

**Regla hasta el procedimiento 5:** nadie activa, desactiva ni edita en n8n un workflow con disparador de WhatsApp. Al desactivarlo, n8n borra la suscripción de la app y puede cortar la entrada de Gallery.
