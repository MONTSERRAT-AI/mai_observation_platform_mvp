# Procedimientos de producción

Los pasos para llevar a Gallery de n8n a MAI en producción, **en este orden**. Cada procedimiento empieza solo cuando el anterior terminó bien.

| # | Procedimiento | Cuándo | Cambia algo para Gallery |
|---|---|---|---|
| 1 | [Publicación después de la sombra](1-publicacion-despues-de-la-sombra.md) | Después del viernes 18 de diciembre de 2026, 11:59 p. m. (Colombia), con la sombra cerrada | No |
| 2 | [Encender Meta en producción](2-encender-meta.md) | Después del 1; **el mismo día que el 3, uno detrás del otro** | No (su dueño ve la página «Conexión de WhatsApp», nunca el botón «Conectar WhatsApp» que funciona: `META_CHANNELS_ENABLED` sigue apagado hasta lanzar la ES) |
| 3 | [Crear la conexión de Gallery](3-conexion-de-gallery.md) | Justo después del 2, con la 4A-2 en producción (el 1) | No |
| 4 | [El cambio de Gallery](4-cambio-de-gallery.md) | Con el 3 «lista para enviar» y las piezas que faltan construidas | **Sí**: contesta MAI. La recuperación tras cancelar el proveedor se hace en MAI |
| 5 | [Retiro de n8n en MAI](5-apagado-de-n8n.md) | Después de probar la entrada y los envíos directos, con autorización del operador | Detiene las consultas y las salidas antiguas. Conserva el historial |

## Quién es quién

- **Juan Pablo:** el operador. Aprueba todo cambio de código y toda publicación, toca el interruptor y los botones de MAI, y decide volver atrás.
- **Santiago:** el panel de Meta (Business Manager, App Dashboard, usuarios del sistema) y los mensajes de prueba desde un teléfono.
- **Claude** (la sesión de IA):
  - prepara las PR y las une con el OK de Juan Pablo;
  - hace las comprobaciones, siempre de solo lectura;
  - vigila.

  Nunca escribe en Meta, en n8n ni en variables de Railway, y nunca ve tokens ni secretos.

## Reglas para todos los procedimientos

- Las consultas a la base de producción son **solo de lectura**, con `default_transaction_read_only = on`. Nunca imprimen texto de clientes ni secretos.
- Los tokens y secretos pasan por un canal seguro, **nunca por el chat ni por el repositorio** (es público).
- **Hasta el procedimiento 5, nadie activa, desactiva ni edita en n8n un workflow con disparador de WhatsApp.** Al desactivarlo, n8n borra la suscripción completa de la app en Meta.
- Toda pieza de código que falte (las de los procedimientos 3 y 4) va en su PR, con el OK de Juan Pablo, probada en staging antes de producción.

## Piezas que faltan antes del cambio

Las cuatro primeras las aprobó Juan Pablo el 2026-12-16: una PR por pieza, construida en staging y unida solo con su OK.

| Pieza | Para | Procedimiento | PR |
|---|---|---|---|
| «Hilos de n8n»: poner el espacio de nombres (`thread_namespace`) desde la página, solo el equipo de MAI | Que la entrada directa escriba en los hilos de n8n | 3 | #239 (migración `1852700000000`) |
| «Desactivar conexión» sin borrarla, y «Reactivar» | Volver atrás del 3 | 3 | #240 (sobre #239) |
| «MAI responde» disponible para todos los negocios en producción con WhatsApp listo y activación individual | El interruptor de cada negocio | 4 | Decisión del 2026-12-30 que sustituye la lista de la #242 |
| «Mover entrada a MAI», «Devolver entrada a n8n» y «Restaurar entrada», que registran `webhook_route` y cada cambio en el historial | Los movimientos C2 y V1, y la reparación | 4 | #241 (sobre #240) |
| Que la entrada responda 200 a avisos de plantillas y de cuenta (comprobar; arreglar si hace falta) | Pasar la URL general a MAI | 5 | — |

`META_CHANNELS_ENABLED` y `META_SIGNUP_CONFIG_ID` **no se encienden en producción hasta lanzar la ES** (Juan Pablo, 2026-12-16): el dueño de Gallery nunca ve el botón «Conectar WhatsApp» que funciona.
