# 1. Publicación a producción después de la sombra

**Cuándo:** después de que termine la sombra (viernes 18 de diciembre de 2026, 11:59 p. m., hora de Colombia) y de que Juan Pablo dé por buena la semana. Fuera de las horas pico de Gallery, con Juan Pablo disponible.

**Qué cambia para Gallery: nada.** Todo lo que sale queda detrás de una de estas tres puertas, y las tres siguen cerradas en producción:

- el interruptor del cliente en «mai». En producción solo se puede para los clientes listados en `MAI_ENGINE_LIVE_CLIENT_IDS` (pieza 3, PR #242), y esa variable no existe hasta el procedimiento 4: `engineAvailability` responde `not_live_client` para todos;
- la entrada directa de Meta, por la que hoy no llega ningún número;
- la configuración base de Meta en producción, que no existe hasta el procedimiento 2. Tampoco se encienden `META_CHANNELS_ENABLED` ni `META_SIGNUP_CONFIG_ID`: «Conectar WhatsApp» y la coexistencia siguen apagados.

Gallery sigue en «sombra»: n8n responde, el motor solo redacta.

**Quién:** **Juan Pablo** (operador) aprueba y vigila; **Claude** (sesión de IA) prepara, une con su OK y comprueba. **Santiago** no tiene pasos.

## Qué sale

Todo lo que está en `staging` y no en `main`. Al 2026-12-21 son las PR #218 a #257 (más #217, la sincronización de `main` después de la #216) y **10 migraciones**, de `1852300000000` a `1853200000000`. La lista definitiva se saca el mismo día con `git log --oneline --first-parent origin/main..origin/staging`.

| Bloque | PR | Qué hace | Por qué no cambia nada hoy |
|---|---|---|---|
| **Bloqueantes del cambio (saas-B)** | #219 | Responder a clientes que escriben solo con BSUID; enlazar a la conexión los hilos del espacio de n8n | Solo actúa cuando el motor envía (cliente en «mai») |
| | #220 (migración `1852300000000`) | Botones del recordatorio que llegan por la entrada directa | No llega nada por la entrada directa |
| | #221, #222 | Entregas simultáneas sin 503 al enlazar; «Devolver al bot» acepta conversaciones del motor | Idem |
| **4A: respuestas humanas y recordatorios sin n8n** | #223 | Pruebas de contrato de lo que MAI le manda a n8n | Solo pruebas |
| | #225 | Las respuestas humanas siguen al interruptor; alerta real de envío fallido | Con Gallery en «sombra» siguen saliendo por n8n |
| | #226 (migración `1852400000000`), #232 | Las automatizaciones leen las plantillas por la conexión | Gallery no tiene conexión en producción: sigue el camino de Integraciones (WA-1) |
| | #228 (migración `1852500000000`), #230 | Recordatorios directos a Meta para clientes en «mai» | Ningún cliente en «mai» |
| | #229 | La respuesta del Inbox sale por la puerta de la conexión | Idem |
| **C1** | #231 | Crear un negocio sin n8n | Se usa solo al dar de alta un negocio nuevo |
| **Pantalla de turnos** | #234, #235 | «Turnos del asistente», costos del motor en «Costos de IA», enlaces desde alertas e Inbox | Solo la ve el equipo de MAI; el costo de la sombra solo aparece en la vista de agencia |
| **Herramientas del cambio (procedimientos 3 y 4)** | #239 (migración `1852700000000`), #240, #241, #245 | «Hilos de n8n», «Desactivar / Reactivar conexión», «Mover / Devolver / Restaurar entrada» | Solo el equipo de MAI; Gallery no tiene conexión en producción |
| | #242 | «mai» en producción solo para `MAI_ENGINE_LIVE_CLIENT_IDS` | La variable no existe hasta el procedimiento 4 |
| **«Conectar WhatsApp» (Embedded Signup)** | #237 (migración `1852600000000`), #238 | Capacidad de envío leída de Meta y avisos del método de pago | Sin variables de Meta en producción, no hace nada |
| | #244 | Staging anota los ids cuando frena un alta | Solo en staging |
| | #246 (migración `1852800000000`) | La cuenta oficial de Meta no es un cliente; «Conectada» exige la prueba de envío; textos del dueño según quién responde | Solo en la entrada directa y en conexiones «en verificación»: hoy ninguna |
| | #247, #256 | «Hola» antes de una prueba de envío que no puede llegar; textos del alta | El botón está apagado (`META_CHANNELS_ENABLED`) |
| **Coexistencia** | #248 (migración `1852900000000`), #250 (migración `1853100000000`), #251 | Recibir historial, ecos y contactos; el alta en coexistencia y su salud; la página del dueño | No hay ninguna conexión en coexistencia y el botón está apagado |
| | #249 (migración `1853000000000`) | Como mucho 15 envíos por segundo por número | Solo agrega una escritura mínima por cada envío que MAI hace directo a Meta (por ejemplo, una plantilla desde el Inbox). Si la base falla, envía igual |
| | #252 | Script de limpieza de una línea de prueba | Se niega a correr fuera de staging |
| | #253 | El Worker procesa los eventos de coexistencia con la configuración base de Meta | Sin configuración base de Meta en producción; y sin conexiones en coexistencia, no hay eventos |
| | #254 (migración `1853200000000`) | Ediciones y borrados de WhatsApp visibles en el Inbox | Solo cambia la vista de mensajes con una edición o un borrado guardado |
| | #255 | El asistente lee el texto editado y nunca ve lo borrado, también en el `/context` de n8n | Según la PR, hoy solo importa para números en coexistencia: Gallery no lo es |
| **Vigía** | #257 | La alerta `app_subscription_changed` guarda las huellas de antes y después | El vigía sigue inerte sin configuración base de Meta |
| **Documentación** | #218, #224, #227, #233, #236, #243, #258 | Planes, decisiones y estos procedimientos | — |

Las 10 migraciones solo amplían restricciones (CHECK), agregan tablas (una de ellas UNLOGGED, para el ritmo de envíos) y agregan columnas vacías o con valor por defecto. Sus pasos destructivos están solo en el `down`, que no se corre. El código anterior funciona con ellas, así que **volver atrás no exige deshacer migraciones**.

## Pasos

| # | Qué se hace | Quién | Se comprueba antes | Se comprueba después | Tarda |
|---|---|---|---|---|---|
| 0 | Cerrar la sombra: revisar `/sombra` de la semana, empezando por las marcas | Juan Pablo | — | Ningún problema grave (reserva que habría salido mal, dato inventado, respuesta a quien no debía). Si hay uno, **no se publica**: se arregla y la sombra empieza de nuevo | 30–60 min |
| 1 | Preparar la lista: cada PR de `staging` que no está en `main`, migraciones incluidas, y que `main` no tenga nada que `staging` no tenga | Claude | CI verde en `staging`; staging sano (Web, Worker y Engine en SUCCESS, health 200) | La lista, entregada en el chat | 10 min |
| 2 | Medir la línea base en producción, solo lectura (ver «Comprobaciones») | Claude | Que corran con `default_transaction_read_only = on` | Resultados guardados para comparar en el paso 6 | 15 min |
| 3 | Aprobar la lista en el chat: «pásalo a producción» | Juan Pablo | La lista del paso 1 | — | — |
| 4 | Abrir la PR `staging` → `main` y unirla con `--match-head-commit` (el SHA completo) | Claude | CI verde en la PR (unit, build, integración); numeración de migraciones por encima de la última de `main` (`1852200000000`) | La PR unida; el commit de `main` anotado | 15 min (CI) |
| 5 | Vigilar el despliegue | Claude | — | Web service, Worker y Engine en SUCCESS sobre el commit de `main`; en el pre-despliegue del Worker, las 10 migraciones y «Migrations complete!»; sin errores en los logs de Web desde el despliegue | 5–10 min |
| 6 | Comprobaciones después (ver abajo) | Claude | — | Todas iguales a la línea base, o con la diferencia esperada | 20 min |
| 7 | Sincronizar `main` → `staging` (`sync/main-into-staging`), unir en CI verde | Claude | — | Árboles de `main` y `staging` idénticos | 15 min |
| 8 | Vigilar las primeras horas: el siguiente recordatorio, la siguiente confirmación por botón y el resumen diario de la sombra | Claude con Juan Pablo | — | Ver abajo | Hasta el día siguiente |

**Total:** unos 90 minutos de trabajo, más la vigilancia del día.

## Comprobaciones

Todas de solo lectura, con `scripts/saas/run-check.sh production …` o con un script que abre la sesión en solo lectura. Nunca imprimen texto de clientes ni secretos.

**Antes (línea base) y después, deben coincidir:**

- `assistant-mode`: Gallery en «sombra», el resto en n8n, 0 en «mai».
- `owner-equality` y `owner-columns`: 0 diferencias.
- `c1-dashboard-parity`: `identicas = t` en todas las filas.
- Instantánea de reportes de Gallery (tablero de valor, ventas, ocupación, recuento) con las funciones del repo y un «ahora» fijo: 0 diferencias entre código viejo y nuevo.
- Health `200`; las rutas nuevas responden `307 → /login` sin sesión.

**Después, además:**

- Gallery sigue igual: en los minutos siguientes, cada mensaje de cliente tiene su respuesta de n8n; las rutas `/api/handoff/v1/*` responden 200/201.
- La sombra sigue: aparecen turnos nuevos de Gallery en «Turnos del asistente», todos «Borrador (sombra)», 0 envíos del motor, 0 alertas nuevas.
- «Costos de IA», vista de agencia: aparece «Asistente de MAI · sombra» para Gallery; en la vista del dueño, no.
- La entrada directa no recibe nada (0 peticiones a `/api/inbox-channels/meta`; sigue respondiendo 503 porque Meta no está configurado en producción).
- El vigía de entrada sigue inerte (sin configuración base de Meta no llama a nadie).
- **Recordatorios:** el siguiente recordatorio de Gallery sale por n8n como siempre (envío a su destino con 2xx). La siguiente confirmación por botón queda registrada con actor n8n.

## Cómo se revierte

| Situación | Qué se hace | Quién | Tarda |
|---|---|---|---|
| Algo falla en el despliegue o en las comprobaciones | En Railway, **volver a desplegar el despliegue anterior** de Web service, Worker y Engine. Las migraciones se quedan: el código anterior funciona con ellas | Juan Pablo (o Claude con su OK) | 5 min |
| Hay que sacar el cambio de `main` | PR que revierte la unión (`git revert -m 1 <commit>`), unida en CI verde con el OK de Juan Pablo, y sincronizar `staging` | Claude | 20 min |
| La sombra muestra algo raro después | Gallery a n8n con el interruptor (como en la sombra). No depende de esta publicación | Juan Pablo | 1 min |

**Nunca** se corre el `down` de una migración en producción.
