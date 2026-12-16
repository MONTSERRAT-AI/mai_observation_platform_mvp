# 3. Crear la conexión de Gallery en MAI

**Qué es:** crear en producción la conexión de WhatsApp del número de Gallery, con el token del usuario del sistema «MAI Motor», y enlazarla a los hilos que ya escribe n8n. **No mueve la entrada**: Meta sigue entregando a n8n y n8n sigue respondiendo.

**Cuándo:** **solo con la 4A-2 (#225) en producción** (procedimiento 1) y con Meta encendido (procedimiento 2), **el mismo día que el 2, justo después** (decisión de Juan Pablo, 2026-12-16). Antes de la 4A-2, el Inbox enviaba directo a toda conversación enlazada a una conexión aunque el cliente estuviera en n8n. Con la conexión creada, las respuestas humanas de Gallery habrían dejado de pasar por n8n sin que nadie lo decidiera.

**Quién:**
- **Santiago:** pasos en Meta.
- **Juan Pablo:** pasos en la página de MAI (es el equipo de MAI en producción).
- **Claude:** prepara y hace las comprobaciones de solo lectura; nunca ve ni recibe el token.

**Cuánto tarda:** una hora, más un día de observación.

## Datos

| Dato | Valor |
|---|---|
| Cliente | Gallery, `6790e355-9048-47d0-99c2-7822419aa526` |
| Número (id de Meta) | `1329841990217604`, el que usa hoy el workflow. El otro id de la lista de Gallery (`1307564932444168`) **no** se conecta sin confirmar antes qué es |
| App | «MontserratAI Demos», `1308753707747423` |
| Espacio de nombres de los hilos | `QgFYQ30VWaup56zH`, el id del workflow del bot de Gallery en n8n |
| Permisos del token | `whatsapp_business_management` y `whatsapp_business_messaging` |

## Piezas que necesita (aprobadas por Juan Pablo el 2026-12-16; cada PR se une con su OK)

1. **«Hilos de n8n»: el espacio de nombres desde la página** (PR #239, migración `1852700000000`). Una sección de la vista del equipo de la página de conexión, que solo ve el equipo de MAI:
   - muestra el workflow, su nombre y cuántas conversaciones tiene;
   - solo acepta un workflow de **este** cliente, que no use otra conexión suya;
   - solo se cambia con la entrada en n8n (ruta `app`);
   - cada cambio queda en el historial de la conexión. Se puede vaciar.
2. **«Desactivar conexión» sin borrarla** (PR #240), para revertir:
   - pide un motivo y deja la conexión en «desconectada», que todo MAI trata como apagada;
   - el token, los ids, el espacio de nombres y el historial se quedan;
   - **«Reactivar»** vuelve a pasar las seis comprobaciones;
   - no deja desactivar con el interruptor en «mai» ni con la entrada movida a MAI;
   - el dueño ve «El equipo de MAI pausó la conexión de tu WhatsApp».

Mientras no estén en producción, la vuelta atrás es quitarle a «MAI Motor» la cuenta de Gallery en Meta (ver «Cómo se revierte»).

## Qué cambia al crearla (y qué no)

- **No cambia:**
  - quién responde: n8n, porque Gallery sigue en «sombra»;
  - por dónde salen las respuestas humanas: por n8n, por la 4A-2;
  - los recordatorios: por n8n; el envío directo es solo para «mai»;
  - el catálogo de plantillas: sigue leyéndose con el token de Integraciones (WA-1), porque pasar a la conexión exige el registro integrado encendido, y en producción está apagado.
- **Cambia:**
  - la salud de las conexiones empieza a leer el número de Gallery (solo lectura) cada pocos minutos;
  - el vigía de entrada empieza a vigilar el número de Gallery (que no tenga desvío, porque su ruta es `app`) y la suscripción de la app en su cuenta;
  - el dueño de Gallery ve en «Conexión de WhatsApp» que su número se está terminando de conectar.

## Pasos

| # | Qué se hace | Quién | Se comprueba antes | Se comprueba después | Tarda |
|---|---|---|---|---|---|
| 0 | Línea base, solo lectura, sobre la base de producción | Claude | Procedimientos 1 y 2 hechos | (a) Gallery **no** tiene fila de conexión para ese número; si hay una (por ejemplo, una de antes), se muestra su tipo y estado y **se para** hasta decidir. (b) Las conversaciones de Gallery del último mes están en el espacio `QgFYQ30VWaup56zH`. (c) 0 alertas `entry_changed` abiertas | 15 min |
| 1 | En el Business Manager de MontserratAI: Usuarios del sistema › «MAI Motor» › Asignar activos › Cuentas de WhatsApp › la de Gallery, con control total | Santiago | La cuenta de Gallery aparece compartida con MontserratAI | «MAI Motor» la tiene asignada | 5 min |
| 2 | Si el token actual de «MAI Motor» no la cubre (lo dirá la comprobación 2 del paso 4), generar uno nuevo con los dos permisos y sin vencimiento. Los tokens anteriores siguen válidos | Santiago | — | El token pasa a Juan Pablo por un canal seguro, **nunca por el chat** | 5 min |
| 3 | Confirmar que las piezas 1 y 2 (#239, #240) ya están en producción. Lo mejor es que salgan en la publicación del procedimiento 1, porque el 2 y el 3 van seguidos el mismo día | Claude | — | En producción: la sección «Hilos de n8n» y el botón «Desactivar conexión» aparecen en la vista del equipo | 2 min |
| 4 | En `/clients/<Gallery>/whatsapp`, en la vista del equipo: id del número, id de la cuenta y token, y «Comprobar» | Juan Pablo | — | Comprobaciones 1 a 5 en verde. La 3 rechaza un número de coexistencia (WhatsApp Business app): si sale eso, **se para**. La 4 debería encontrar la app ya suscrita, porque n8n usa la misma; si ofrece «Suscribir», se puede: no toca URL de entrega | 10 min |
| 5 | Comprobación 6, prueba de envío: **con plantilla** (la del recordatorio de Gallery) al teléfono de Juan Pablo, y responder «¿Te llegó?». No con texto: exigiría escribirle antes a Gallery, y el bot de n8n contestaría y crearía un contacto | Juan Pablo | Plantilla aprobada | «Lista para enviar». El mensaje no aparece en el Inbox de Gallery | 5 min |
| 6 | Poner el espacio de nombres `QgFYQ30VWaup56zH` con la pieza 1 | Juan Pablo | — | Claude lo lee de vuelta (solo lectura): coincide carácter por carácter | 2 min |
| 7 | Comprobaciones después (abajo) | Claude | — | Todas bien | 20 min |
| 8 | Observar un día | Claude | — | Ver abajo | 1 día |

**Ojo:** la conexión queda en «verificación pendiente» y no pasa a «conectada» hasta que llega por la entrada directa un mensaje real firmado. Es decir, recién en el procedimiento 4, al mover la entrada. Es lo esperado. El enlace con los hilos de n8n (`findThreadNamespaceChannel`) exige «conectada», así que **hasta el procedimiento 4 nada de MAI usa esta conexión para enviar**.

## Comprobaciones después

- `assistant-mode`: Gallery en «sombra». La conexión aparece con `webhook_route = app` y sin desvío.
- Vigía, después de dos vueltas: el número de Gallery `ok` (sin desvío), la cuenta `ok` (app suscrita, sin desvío ajeno), la suscripción de la app `ok`.
- Salud de la conexión: sin problemas (calidad, número activo).
- n8n sigue respondiendo cada mensaje de cliente.
- La siguiente respuesta humana desde el Inbox de Gallery sale por n8n, como antes (la 4A-2).
- El siguiente recordatorio sale por n8n.
- «Plantillas» de Gallery en Automatizaciones: misma lista y mismo estado que antes. La fuente sigue siendo Integraciones.

## Cómo se revierte

| Situación | Qué se hace | Quién | Tarda |
|---|---|---|---|
| Algo raro con la conexión | Desactivarla con la pieza 2. Si todavía no existe: en Meta, quitarle a «MAI Motor» la cuenta de Gallery. El token deja de servir para Gallery, la salud la pasa a «atención» y nada de MAI puede usarla | Juan Pablo / Santiago | 5 min |
| El espacio de nombres quedó mal | Vaciarlo o corregirlo con la pieza 1. No tiene efecto mientras la conexión no esté «conectada» | Juan Pablo | 2 min |
| El vigía alerta un cambio en el número | Mirar en Meta quién lo cambió. La conexión no escribe nada en Meta, salvo «Suscribir» si se pulsó, que no toca URL | Claude con Santiago | 15 min |

Ninguno de estos pasos toca a n8n ni la entrega de mensajes de Gallery.
