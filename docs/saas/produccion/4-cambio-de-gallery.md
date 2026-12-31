# 4. El cambio de Gallery a MAI

**Qué es:** que el asistente de MAI conteste por Gallery. Se hace en dos movimientos separados y reversibles (diseño `saas-1-diseno.md` §5.3):

1. **Quién contesta.** Al pasar el interruptor a «mai», si la conexión de los hilos compartidos está «Lista para enviar», n8n sigue respondiendo a lo que recibe. El primer mensaje directo válido verifica la entrada. Una vez «Conectada», MAI contesta y n8n solo registra los mensajes nuevos que aún le lleguen.
2. **Por dónde entran los mensajes:** el número de Gallery se desvía en Meta a la entrada directa de MAI, y MAI lo registra en la base (`webhook_route = 'phone_override'`).

**Cuándo:**
- con los procedimientos 1, 2 y 3 hechos y la conexión de Gallery «lista para enviar»;
- con la revisión de la sombra aprobada y la corrección del intervalo entre C1 y C2 probada en staging y publicada en producción;
- con n8n operativo para el tránsito y el regreso. Si ya no está disponible, detenerse y revisar la contingencia antes de mover la entrada;
- en una hora tranquila: los datos dicen que de 2 a 5 a. m. (Colombia) casi no hay mensajes;
- con Juan Pablo y Claude disponibles la hora siguiente y localizables el resto del día.

**Quién:**
- **Juan Pablo:** interruptor, botones de entrada y decisión de volver.
- **Santiago:** el mensaje de prueba desde un teléfono y, si hace falta, mirar el panel de Meta.
- **Claude:** comprobaciones y vigilancia de solo lectura; nunca toca el interruptor ni Meta.

**Cuánto tarda:** 20 minutos de trabajo, una hora de vigilancia cercana y un día de vigilancia.

**Volver a n8n tarda minutos:** ver «Cómo se revierte».

## Piezas que necesita (aprobadas por Juan Pablo el 2026-12-16; cada PR se une con su OK)

Sin estas piezas en producción, el cambio **no se puede hacer**, a propósito:

1. **«MAI responde» está disponible para todos los negocios en producción**. Cada negocio necesita su propia conexión «Lista para enviar» o «Conectada» y el cambio explícito de su interruptor. El motor detecta los cambios sin reinicio.
   - Web, Worker y Engine deben estar en el entorno de producción de Railway, sin una configuración de MAI que indique otro entorno. No se agrega ninguna variable por negocio.
   - Staging conserva `MAI_ENGINE_TEST_CLIENT_IDS`. La lista de sombra sigue siendo independiente.
   - Antes de volver a una versión que requiera la lista de la #242, completar la vuelta atrás de los negocios activos que dependan de este cambio.
2. **«Mover entrada a MAI», «Devolver entrada a n8n» y «Restaurar entrada»** (PR #241), en la sección «Entrada de mensajes» de la vista del equipo de la conexión:
   - leen la configuración del número en Meta antes de cambiar nada;
   - ponen o quitan solo el desvío **del número**, y solo hacia la entrada propia de MAI (nunca el de la cuenta ni el de la app);
   - leen de vuelta hasta confirmarlo. Solo entonces guardan `webhook_route` y `webhook_override_set_at`, y cada intento, también los fallidos, queda en el historial de la conexión.

   Sin ese registro, el vigía ve un desvío que MAI no registró y abre «cambió la entrada».

   «Mover» se niega si el interruptor no está en «mai», si faltan los «Hilos de n8n» o si el número tiene un desvío ajeno. «Devolver» es un clic (es la vuelta atrás). «Restaurar» aparece cuando el vigía avisa que el desvío cambió.
3. **Comprobado antes de producción** con el cliente de prueba en staging y el ciclo de mover y devolver en un entorno aislado. Incluir el interruptor, un mensaje y el botón «Confirmar» de un recordatorio por la entrada directa (#220). No devolver desde staging a la ruta de n8n de producción (#245).

No se usa un script contra producción para mover la entrada.

## Antes (todo debe estar en verde)

| Qué se comprueba | Quién | Tarda |
|---|---|---|
| Conexión de Gallery «lista para enviar», salud sin problemas, espacio de nombres `QgFYQ30VWaup56zH` | Claude | 5 min |
| Vigía: número `ok` sin desvío, cuenta `ok`, suscripción de la app `ok`; 0 alertas `entry_changed` | Claude | 2 min |
| Turnos de la sombra de las últimas 48 h: sin fallos nuevos ni lentos fuera de lo normal; costo del día por debajo del tope (2 USD por día) | Claude | 10 min |
| Cola del motor vacía; Engine en SUCCESS, health 200 y con la configuración de Meta (procedimiento 2) | Claude | 2 min |
| Piezas 3 y 4 (#242, #241) en producción; la sección «Entrada de mensajes» dice «Los mensajes llegan a n8n» | Claude | 2 min |
| Web, Worker y Engine en la misma versión de producción y con el entorno verificado. La conexión ofrece «MAI responde» para el negocio y el modo actual sigue intacto | Equipo de MAI | 2 min |
| Destinatarios de las alertas de la plataforma en producción: Juan Pablo y Santiago | Juan Pablo | 2 min |
| Hora tranquila: mensajes de Gallery de los últimos 15 minutos y citas en la hora siguiente | Claude | 2 min |

## Pasos

| # | Qué se hace | Quién | Se comprueba después | Tarda |
|---|---|---|---|---|
| C0 | Repasar la tabla de «Antes» y decir «sigo» | Juan Pablo | — | 5 min |
| C1 | **Interruptor de Gallery → «mai»** en Ajustes del asistente, vista de agencia | Juan Pablo | Con «Lista para enviar», escribir desde un teléfono de prueba y comprobar una respuesta de n8n y ningún turno real del motor. Si ya figura «Conectada», comprobar una sola respuesta del motor. Ante silencio o doble respuesta, detenerse y volver a n8n. | Inmediato |
| C2 | **«Mover entrada a MAI»** en la conexión de Gallery | Juan Pablo | El botón confirma el desvío leído de vuelta; la base dice `webhook_route = phone_override` con su fecha; en el log de Web, un GET de verificación de Meta respondido 200; el vigía, en su siguiente vuelta, dice número `ok` con desvío propio | 1 min + propagación (en staging, menos de 10 min) |
| C3 | Escribir «hola» al número de Gallery desde el teléfono de Santiago | Santiago | El mensaje llega firmado a la entrada directa (no a n8n); la conexión pasa a «conectada»; el motor responde; el hilo es el mismo de siempre (espacio `QgFYQ30VWaup56zH`, sin hilo nuevo) | 2 min |
| C4 | Vigilancia de la primera hora (abajo) | Claude, con Juan Pablo | — | 60 min |

Durante la propagación de C2 comprobar que cada mensaje se registre una sola vez, incluso cuando llegue por ambas entradas. Un mensaje aceptado por n8n durante la espera conserva su autorización en las comprobaciones posteriores. El primer mensaje directo válido debe dejar la conexión «Conectada» antes de abrir el turno. Si ese mensaje es una entrega repetida, probar también con un mensaje nuevo. Revisar los botones y el envío humano sin duplicados.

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
| V1 | **«Devolver entrada a n8n»** y comprobar que la ruta vuelve a la app | Juan Pablo | Si la conexión sigue pendiente, n8n ya responde. Si está conectada, MAI sigue respondiendo a través del puente hasta V2. | 1 min más propagación |
| V2 | **Interruptor de Gallery → «n8n»** | Juan Pablo | n8n vuelve a contestar. Los turnos del motor en curso comprueban el interruptor justo antes de enviar y se cancelan | Inmediato |
| V3 | Comprobar: el siguiente mensaje lo contesta n8n, una sola respuesta, y el vigía dice número `ok` sin desvío | Claude | — | 10 min |

**Si no hay tiempo para nada, basta V2**: n8n vuelve a contestar los mensajes que le llegan. Los que todavía entren por el desvío quedan en el Inbox, sin respuesta del bot, hasta hacer V1. El equipo de Gallery los ve y puede contestarlos a mano.

**n8n no se toca en todo el proceso:** su workflow sigue activo y sin cambios. Por eso volver atrás está siempre a mano, hasta el procedimiento 5.

**Regla hasta el procedimiento 5:** nadie activa, desactiva ni edita en n8n un workflow con disparador de WhatsApp. Al desactivarlo, n8n borra la suscripción de la app y puede cortar la entrada de Gallery.
